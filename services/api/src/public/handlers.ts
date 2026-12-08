import { GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { Schema } from "@reservo/api-types";
import type { TenantHandler, TenantScope } from "@reservo/tenant-context";
import { slotKey, findSlot, type SlotItem } from "../handlers/slots.js";
import { json } from "../http.js";
import { cancelledIndexes, nowIso } from "../lib/dynamo.js";
import { conflict, HttpError, notFound, validationError } from "../lib/errors.js";
import type { Mailer } from "../lib/mailer.js";
import { decodeCursor, encodeCursor } from "../lib/pagination.js";
import { dateIndexKeys, reservationKey, type ReservationItem } from "../lib/reservation-model.js";
import { header, jsonBody, pathParam, query, validate } from "../lib/request.js";
import { tenantProfile } from "../lib/tenant-settings.js";
import { MAX_RANGE_DAYS, toZonedIso, zonedParts } from "../lib/time.js";
import { hashBody, newToken, tokenMatches } from "../lib/tokens.js";
import { ulid } from "../lib/ulid.js";
import { IdempotencyKey, PublicReservationCreate, PublicSlotListQuery, ReservationToken, ulid as ulidSchema } from "../schemas.js";

type PublicReservation = Schema<"PublicReservation">;
type PublicSlot = Schema<"PublicSlot">;

/** 仮予約の確定期限 */
export const CONFIRM_WINDOW_MS = 30 * 60 * 1000;
/** 冪等性の記録を残す期間 */
const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
/** 失効した仮予約を、TTLで消すまで残しておく期間（問い合わせ対応のため） */
const PENDING_RETENTION_SECONDS = 24 * 60 * 60;

const epochSeconds = (ms: number) => Math.floor(ms / 1000);
const invalidToken = () => new HttpError(403, "token-invalid", "リンクが無効か、有効期限が切れています");

export interface PublicHandlerDeps {
  readonly mailer: Mailer;
  /** 予約ページのURL（例：https://reservo.app）。メールのリンクに使う */
  readonly webBaseUrl: string;
  readonly now?: () => number;
}

export function createPublicHandlers({ mailer, webBaseUrl, now = Date.now }: PublicHandlerDeps) {
  async function findReservation({ tenant, db, table }: TenantScope, reservationId: string) {
    const { Item } = await db.send(
      new GetCommand({ TableName: table, Key: reservationKey(tenant.tenantId, reservationId), ConsistentRead: true }),
    );
    return Item as ReservationItem | undefined;
  }

  async function publicView(scope: TenantScope, item: ReservationItem): Promise<PublicReservation> {
    const profile = await tenantProfile(scope);
    return {
      reservationId: item.reservationId,
      status: item.status,
      startAt: toZonedIso(item.startAt, profile.timezone),
      endAt: toZonedIso(item.endAt, profile.timezone),
      menuName: item.menuName ?? "",
      shopName: profile.name,
    };
  }

  /** メールの送信に失敗しても予約の処理は取り消さない。個人情報を含めずに記録する */
  async function sendSafely(scope: TenantScope, kind: string, mail: Parameters<Mailer["send"]>[0]) {
    try {
      await mailer.send(mail);
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "ERROR",
          message: "メールの送信に失敗しました",
          kind,
          tenantId: scope.tenant.tenantId,
          error: error instanceof Error ? error.name : String(error),
        }),
      );
    }
  }

  const link = (slug: string, reservationId: string, action: "confirm" | "cancel", token: string) =>
    // トークンはフラグメント（#以降）に入れる。サーバーやCDNのログに残らない
    `${webBaseUrl}/r/${encodeURIComponent(slug)}/${reservationId}/${action}#token=${token}`;

  /** GET /public/{slug}（getPublicShop） */
  const getPublicShop: TenantHandler = async (event, scope) => {
    const profile = await tenantProfile(scope);
    return json(200, {
      slug: pathParam(event, "slug"),
      name: profile.name,
      timezone: profile.timezone,
      ...(profile.description ? { description: profile.description } : {}),
    });
  };

  /** GET /public/{slug}/slots（listPublicSlots）。受付中で、空きがあり、まだ始まっていない枠だけを返す */
  const listPublicSlots: TenantHandler = async (event, scope) => {
    const q = query(event, PublicSlotListQuery);
    const from = new Date(Math.max(new Date(q.from).getTime(), now()));
    const to = new Date(q.to);
    if (to.getTime() - new Date(q.from).getTime() > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
      throw validationError([{ pointer: "/to", detail: `期間は最大${MAX_RANGE_DAYS}日です` }]);
    }
    if (to <= from) return json(200, { items: [] });

    const { tenant, db, table } = scope;
    const partition = `${tenant.tenantId}#SLOTS`;
    const [slots, menus, profile] = await Promise.all([
      db.send(
        new QueryCommand({
          TableName: table,
          IndexName: "GSI1",
          KeyConditionExpression: "GSI1PK = :pk AND GSI1SK BETWEEN :from AND :to",
          FilterExpression: `#status = :open AND bookedCount < capacity${q.menuId ? " AND menuId = :menuId" : ""}`,
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":pk": partition,
            ":from": from.toISOString(),
            ":to": to.toISOString(),
            ":open": "open",
            ...(q.menuId ? { ":menuId": q.menuId } : {}),
          },
          Limit: q.limit ?? 50,
          ExclusiveStartKey: decodeCursor(q.cursor, { attribute: "GSI1PK", value: partition }),
        }),
      ),
      db.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: "PK = :pk",
          ExpressionAttributeValues: { ":pk": `${tenant.tenantId}#MENU` },
        }),
      ),
      tenantProfile(scope),
    ]);

    const activeMenus = new Map(
      (menus.Items ?? []).filter((m) => m.active === true).map((m) => [String(m.menuId), m] as const),
    );
    const items: PublicSlot[] = ((slots.Items ?? []) as SlotItem[]).flatMap((slot) => {
      const menu = activeMenus.get(slot.menuId);
      if (!menu) return [];
      return [
        {
          slotId: slot.slotId,
          startAt: toZonedIso(slot.startAt, profile.timezone),
          endAt: toZonedIso(slot.endAt, profile.timezone),
          remaining: slot.capacity - slot.bookedCount,
          menu: {
            menuId: slot.menuId,
            name: String(menu.name),
            ...(typeof menu.description === "string" ? { description: menu.description } : {}),
            durationMinutes: Number(menu.durationMinutes),
            priceJpy: Number(menu.priceJpy),
          },
        },
      ];
    });

    const nextCursor = encodeCursor(slots.LastEvaluatedKey);
    return json(200, { items, ...(nextCursor ? { nextCursor } : {}) });
  };

  /**
   * POST /public/{slug}/reservations（createPendingReservation）。
   * 仮予約を作り、確認メールを送る。枠はまだ確保しない。同じ Idempotency-Key の再送には同じ応答を返す。
   */
  const createPendingReservation: TenantHandler = async (event, scope) => {
    const rawKey = header(event, "Idempotency-Key");
    if (!rawKey) throw new HttpError(428, "precondition-required", "Idempotency-Keyヘッダーが必要です");
    const idempotencyKey = validate(IdempotencyKey, rawKey);
    const input = jsonBody(event, PublicReservationCreate);
    const requestHash = hashBody(input);
    const { tenant, db, table } = scope;
    const idemKey = { PK: `${tenant.tenantId}#IDEM#${idempotencyKey}`, SK: "META" };

    const replay = async () => {
      const { Item } = await db.send(new GetCommand({ TableName: table, Key: idemKey, ConsistentRead: true }));
      if (!Item) return undefined;
      if (Item.requestHash !== requestHash) {
        throw new HttpError(422, "idempotency-key-reused", "同じキーが別のリクエストに使われています");
      }
      return json(Number(Item.statusCode), Item.response);
    };

    const previous = await replay();
    if (previous) return previous;

    const slot = await findSlot(scope, input.slotId);
    if (!slot) throw notFound();
    if (slot.status !== "open" || new Date(slot.startAt).getTime() <= now()) {
      throw conflict("slot-closed", "この枠は受付を終了しました");
    }
    if (slot.bookedCount >= slot.capacity) throw conflict("slot-full", "この枠は満席になりました");

    const profile = await tenantProfile(scope);
    const createdAt = nowIso();
    const reservationId = ulid();
    const { token, hash } = newToken();
    const deadlineMs = now() + CONFIRM_WINDOW_MS;
    const confirmDeadline = new Date(deadlineMs).toISOString();

    const reservation: ReservationItem & { GSI1PK: string; GSI1SK: string } = {
      ...reservationKey(tenant.tenantId, reservationId),
      SK: "META",
      ...dateIndexKeys(tenant.tenantId, reservationId, slot.startAt, profile.timezone),
      reservationId,
      slotId: slot.slotId,
      menuId: slot.menuId,
      menuName: slot.menuName,
      startAt: slot.startAt,
      endAt: slot.endAt,
      status: "pending",
      customer: input.customer,
      ...(input.note ? { note: input.note } : {}),
      confirmTokenHash: hash,
      confirmDeadline,
      expiresAt: epochSeconds(deadlineMs) + PENDING_RETENTION_SECONDS,
      version: 1,
      createdAt,
      updatedAt: createdAt,
    };
    const response: Schema<"PendingReservation"> = {
      reservationId,
      status: "pending",
      expiresAt: toZonedIso(confirmDeadline, profile.timezone),
    };

    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: table, Item: reservation, ConditionExpression: "attribute_not_exists(PK)" } },
            {
              // 冪等性の記録。仮予約と同じトランザクションで書くので、片方だけが残ることはない
              Put: {
                TableName: table,
                Item: {
                  ...idemKey,
                  requestHash,
                  statusCode: 202,
                  response,
                  expiresAt: epochSeconds(now()) + IDEMPOTENCY_TTL_SECONDS,
                },
                ConditionExpression: "attribute_not_exists(PK)",
              },
            },
          ],
        }),
      );
    } catch (error) {
      // 同じキーのリクエストが同時に来て、相手が先に書いた
      if (cancelledIndexes(error)?.some((f) => f.index === 1)) {
        const raced = await replay();
        if (raced) return raced;
      }
      throw error;
    }

    const slug = pathParam(event, "slug");
    await sendSafely(scope, "confirm-request", {
      to: input.customer.email,
      subject: `【${profile.name}】ご予約の確認をお願いします`,
      text: [
        `${input.customer.name} 様`,
        "",
        `${profile.name}へのご予約を受け付けました。まだ確定していません。`,
        "30分以内に次のリンクを開いて、ご予約を確定してください。",
        "",
        `日時：${toZonedIso(slot.startAt, profile.timezone).slice(0, 16).replace("T", " ")}`,
        `メニュー：${slot.menuName}`,
        "",
        link(slug, reservationId, "confirm", token),
      ].join("\n"),
    });

    return json(202, response);
  };

  /**
   * POST /public/{slug}/reservations/{reservationId}/confirm（confirmReservation）。
   * 枠の消費・予約の確定・使用量の記録を1つのトランザクションで行う（BL-03）。
   * 確定済みなら何もせず 200（二重計上しない）。
   */
  const confirmReservation: TenantHandler = async (event, scope) => {
    const reservationId = validate(ulidSchema, pathParam(event, "reservationId"));
    const { token } = jsonBody(event, ReservationToken);
    const { tenant, db, table, ledgerTable } = scope;

    const current = await findReservation(scope, reservationId);
    if (!current) throw notFound();
    if (!tokenMatches(token, current.confirmTokenHash)) throw invalidToken();
    if (current.status === "confirmed") return json(200, await publicView(scope, current));
    if (current.status !== "pending") throw conflict("invalid-state", "この予約は確定できません");
    if (!current.confirmDeadline || new Date(current.confirmDeadline).getTime() < now()) {
      throw conflict("reservation-expired", "確定の期限が切れました。もう一度ご予約ください");
    }

    const profile = await tenantProfile(scope);
    const confirmedAt = nowIso();
    const billingMonth = zonedParts(new Date(confirmedAt), profile.timezone).date.slice(0, 7);
    const eventId = `RES_CONFIRMED#${reservationId}`;
    const cancel = newToken();

    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              // 0: 枠を1つ消費する（受付中で、空きがあるときだけ）
              Update: {
                TableName: table,
                Key: slotKey(tenant.tenantId, current.slotId),
                UpdateExpression: "SET bookedCount = bookedCount + :one, updatedAt = :now",
                ConditionExpression: "#status = :open AND bookedCount < capacity",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: { ":one": 1, ":open": "open", ":now": confirmedAt },
              },
            },
            {
              // 1: 予約を確定する。TTLを外して、確定した予約が消えないようにする
              Update: {
                TableName: table,
                Key: reservationKey(tenant.tenantId, reservationId),
                UpdateExpression:
                  "SET #status = :confirmed, confirmedAt = :now, cancelTokenHash = :cancelHash, " +
                  "#version = #version + :one, updatedAt = :now REMOVE expiresAt",
                ConditionExpression: "#status = :pending AND #version = :version",
                ExpressionAttributeNames: { "#status": "status", "#version": "version" },
                ExpressionAttributeValues: {
                  ":confirmed": "confirmed",
                  ":pending": "pending",
                  ":now": confirmedAt,
                  ":cancelHash": cancel.hash,
                  ":one": 1,
                  ":version": current.version,
                },
              },
            },
            {
              // 2: 使用量台帳に追記する。eventId が決まっているので、二重には入らない（BL-01、BL-02）
              Put: {
                TableName: ledgerTable,
                Item: {
                  PK: `${tenant.tenantId}#${billingMonth}`,
                  SK: eventId,
                  tenantId: tenant.tenantId,
                  eventId,
                  type: "reservation_confirmed",
                  quantity: 1,
                  occurredAt: confirmedAt,
                  recordedAt: confirmedAt,
                  // 個人情報は入れない（ADR-005）
                  sourceRef: reservationId,
                  schemaVersion: 1,
                },
                ConditionExpression: "attribute_not_exists(PK)",
              },
            },
          ],
        }),
      );
    } catch (error) {
      const failed = cancelledIndexes(error);
      if (!failed) throw error;
      if (failed.some((f) => f.index === 1 || f.index === 2)) {
        // 同時に確定された。確定済みなら成功として返す
        const latest = await findReservation(scope, reservationId);
        if (latest?.status === "confirmed") return json(200, await publicView(scope, latest));
        throw conflict("invalid-state", "この予約は確定できません");
      }
      const slot = await findSlot(scope, current.slotId);
      if (slot?.status !== "open") throw conflict("slot-closed", "この枠は受付を終了しました");
      throw conflict("slot-full", "この枠は満席になりました");
    }

    const confirmed = { ...current, status: "confirmed" as const, confirmedAt };
    const view = await publicView(scope, confirmed);
    await sendSafely(scope, "confirmed", {
      to: current.customer.email,
      subject: `【${profile.name}】ご予約が確定しました`,
      text: [
        `${current.customer.name} 様`,
        "",
        `${profile.name}のご予約が確定しました。`,
        "",
        `日時：${view.startAt.slice(0, 16).replace("T", " ")}`,
        `メニュー：${view.menuName}`,
        "",
        "ご予約を取り消す場合は、次のリンクから手続きしてください。",
        link(pathParam(event, "slug"), reservationId, "cancel", cancel.token),
      ].join("\n"),
    });
    return json(200, view);
  };

  /** POST /public/{slug}/reservations/{reservationId}/cancel（cancelReservationByCustomer） */
  const cancelReservationByCustomer: TenantHandler = async (event, scope) => {
    const reservationId = validate(ulidSchema, pathParam(event, "reservationId"));
    const { token } = jsonBody(event, ReservationToken);
    const { tenant, db, table } = scope;

    const current = await findReservation(scope, reservationId);
    if (!current) throw notFound();
    if (!tokenMatches(token, current.cancelTokenHash)) throw invalidToken();
    if (current.status === "cancelled") return json(200, await publicView(scope, current));
    if (current.status !== "confirmed") throw conflict("invalid-state", "この予約は取り消せません");

    const now = nowIso();
    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: table,
                Key: reservationKey(tenant.tenantId, reservationId),
                UpdateExpression:
                  "SET #status = :cancelled, cancelledAt = :now, cancelledBy = :customer, #version = #version + :one, updatedAt = :now",
                ConditionExpression: "#status = :confirmed AND #version = :version",
                ExpressionAttributeNames: { "#status": "status", "#version": "version" },
                ExpressionAttributeValues: {
                  ":cancelled": "cancelled",
                  ":confirmed": "confirmed",
                  ":customer": "customer",
                  ":now": now,
                  ":one": 1,
                  ":version": current.version,
                },
              },
            },
            {
              Update: {
                TableName: table,
                Key: slotKey(tenant.tenantId, current.slotId),
                UpdateExpression: "SET bookedCount = bookedCount - :one, updatedAt = :now",
                ConditionExpression: "bookedCount > :zero",
                ExpressionAttributeValues: { ":one": 1, ":zero": 0, ":now": now },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (!cancelledIndexes(error)) throw error;
      const latest = await findReservation(scope, reservationId);
      if (latest?.status === "cancelled") return json(200, await publicView(scope, latest));
      throw conflict("invalid-state", "この予約は取り消せません");
    }

    return json(200, await publicView(scope, { ...current, status: "cancelled" }));
  };

  return { getPublicShop, listPublicSlots, createPendingReservation, confirmReservation, cancelReservationByCustomer };
}
