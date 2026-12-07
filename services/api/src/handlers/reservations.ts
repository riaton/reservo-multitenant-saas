import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { Schema } from "@reservo/api-types";
import type { TenantHandler, TenantScope } from "@reservo/tenant-context";
import { etag, json } from "../http.js";
import { cancelledIndexes, conditionFailedItem, nowIso } from "../lib/dynamo.js";
import { conflict, notFound, versionMismatch } from "../lib/errors.js";
import { decodeCursor, encodeCursor } from "../lib/pagination.js";
import { jsonBody, pathParam, query, requireIfMatch, validate } from "../lib/request.js";
import { tenantTimezone } from "../lib/tenant-settings.js";
import { toZonedIso, zonedParts } from "../lib/time.js";
import { CancelRequest, ReservationListQuery, ReservationUpdate, ulid as ulidSchema } from "../schemas.js";
import { findSlot, slotKey } from "./slots.js";

type Reservation = Schema<"Reservation">;
type ReservationStatus = Schema<"ReservationStatus">;

/**
 * 予約（AP5、AP6）。
 * - 本体：PK = {tenantId}#RES#{reservationId}, SK = META
 * - 日付別の一覧：GSI1PK = {tenantId}#RESDATE#{店舗の日付}, GSI1SK = {店舗の時刻}#{reservationId}
 */
interface ReservationItem {
  readonly PK: string;
  readonly SK: "META";
  readonly reservationId: string;
  readonly slotId: string;
  readonly menuId: string;
  readonly menuName?: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly status: ReservationStatus;
  readonly customer: Schema<"Customer">;
  readonly note?: string;
  readonly confirmedAt?: string;
  readonly cancelledAt?: string;
  readonly cancelledBy?: "customer" | "staff";
  readonly cancelReason?: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const reservationKey = (tenantId: string, reservationId: string) => ({
  PK: `${tenantId}#RES#${reservationId}`,
  SK: "META",
});

function dateIndexKeys(tenantId: string, reservationId: string, startAtUtc: string, timezone: string) {
  const local = zonedParts(new Date(startAtUtc), timezone);
  return { GSI1PK: `${tenantId}#RESDATE#${local.date}`, GSI1SK: `${local.time}#${reservationId}` };
}

function toReservation(item: ReservationItem, timezone: string): Reservation {
  return {
    reservationId: item.reservationId,
    slotId: item.slotId,
    menuId: item.menuId,
    ...(item.menuName ? { menuName: item.menuName } : {}),
    startAt: toZonedIso(item.startAt, timezone),
    endAt: toZonedIso(item.endAt, timezone),
    status: item.status,
    customer: item.customer,
    ...(item.note ? { note: item.note } : {}),
    ...(item.confirmedAt ? { confirmedAt: item.confirmedAt } : {}),
    ...(item.cancelledAt ? { cancelledAt: item.cancelledAt } : {}),
    ...(item.cancelledBy ? { cancelledBy: item.cancelledBy } : {}),
    ...(item.cancelReason ? { cancelReason: item.cancelReason } : {}),
    version: item.version,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

async function findReservation({ tenant, db, table }: TenantScope, reservationId: string) {
  const { Item } = await db.send(
    new GetCommand({ TableName: table, Key: reservationKey(tenant.tenantId, reservationId), ConsistentRead: true }),
  );
  return Item as ReservationItem | undefined;
}

async function mustFindReservation(scope: TenantScope, reservationId: string) {
  const item = await findReservation(scope, reservationId);
  if (!item) throw notFound();
  return item;
}

async function respond(scope: TenantScope, item: ReservationItem, status = 200) {
  const body = toReservation(item, await tenantTimezone(scope));
  return json(status, body, { etag: etag(body.version) });
}

/** GET /v1/reservations（listReservations）。既定では仮予約を含めない */
export const listReservations: TenantHandler = async (event, scope) => {
  const q = query(event, ReservationListQuery);
  const statuses = q.status ?? ["confirmed", "cancelled"];
  const { tenant, db, table } = scope;
  const partition = `${tenant.tenantId}#RESDATE#${q.date}`;

  const names: Record<string, string> = { "#status": "status" };
  const values: Record<string, unknown> = { ":pk": partition };
  statuses.forEach((s, i) => (values[`:s${i}`] = s));

  const { Items, LastEvaluatedKey } = await db.send(
    new QueryCommand({
      TableName: table,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      FilterExpression: `#status IN (${statuses.map((_, i) => `:s${i}`).join(", ")})`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      Limit: q.limit ?? 50,
      ExclusiveStartKey: decodeCursor(q.cursor, { attribute: "GSI1PK", value: partition }),
    }),
  );

  const timezone = await tenantTimezone(scope);
  const nextCursor = encodeCursor(LastEvaluatedKey);
  return json(200, {
    items: ((Items ?? []) as ReservationItem[]).map((item) => toReservation(item, timezone)),
    ...(nextCursor ? { nextCursor } : {}),
  });
};

/** GET /v1/reservations/{reservationId}（getReservation）。他テナントの予約は存在しないのと同じ 404 */
export const getReservation: TenantHandler = async (event, scope) => {
  const reservationId = validate(ulidSchema, pathParam(event, "reservationId"));
  const item = await findReservation(scope, reservationId);
  if (!item) throw notFound();
  return respond(scope, item);
};

/**
 * PATCH /v1/reservations/{reservationId}（updateReservation）。確定済みの予約だけを変更できる。
 * 枠の移動は、元の枠の解放・新しい枠の確保・予約の更新を1つのトランザクションで行う。
 * 確定件数は増えないので、使用量イベントは出さない。
 */
export const updateReservation: TenantHandler = async (event, scope) => {
  const reservationId = validate(ulidSchema, pathParam(event, "reservationId"));
  const version = requireIfMatch(event);
  const changes = jsonBody(event, ReservationUpdate);
  const { tenant, db, table } = scope;

  const current = await findReservation(scope, reservationId);
  if (!current) throw notFound();
  if (current.version !== version) throw versionMismatch();
  if (current.status !== "confirmed") throw conflict("invalid-state", "確定済みの予約だけを変更できます");

  const now = nowIso();
  const key = reservationKey(tenant.tenantId, reservationId);
  const targetSlotId = changes.slotId;

  // 枠を変えない（メモだけの変更）
  if (!targetSlotId || targetSlotId === current.slotId) {
    try {
      const { Attributes } = await db.send(
        new UpdateCommand({
          TableName: table,
          Key: key,
          UpdateExpression: "SET #version = #version + :one, updatedAt = :now, note = :note",
          ConditionExpression: "#version = :expected AND #status = :confirmed",
          ExpressionAttributeNames: { "#version": "version", "#status": "status" },
          ExpressionAttributeValues: {
            ":one": 1,
            ":now": now,
            ":note": changes.note ?? current.note ?? "",
            ":expected": version,
            ":confirmed": "confirmed",
          },
          ReturnValues: "ALL_NEW",
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        }),
      );
      return respond(scope, Attributes as ReservationItem);
    } catch (error) {
      if (conditionFailedItem(error) === false) throw error;
      throw versionMismatch();
    }
  }

  const target = await findSlot(scope, targetSlotId);
  if (!target) throw notFound();
  if (target.status !== "open") throw conflict("slot-closed", "この枠は受付を停止しています");

  const timezone = await tenantTimezone(scope);
  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            // 0: 元の枠を1つ解放する
            Update: {
              TableName: table,
              Key: slotKey(tenant.tenantId, current.slotId),
              UpdateExpression: "SET bookedCount = bookedCount - :one, updatedAt = :now",
              ConditionExpression: "bookedCount > :zero",
              ExpressionAttributeValues: { ":one": 1, ":zero": 0, ":now": now },
            },
          },
          {
            // 1: 新しい枠を1つ確保する（受付中で、空きがあるときだけ）
            Update: {
              TableName: table,
              Key: slotKey(tenant.tenantId, target.slotId),
              UpdateExpression: "SET bookedCount = bookedCount + :one, updatedAt = :now",
              ConditionExpression: "#status = :open AND bookedCount < capacity",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: { ":one": 1, ":open": "open", ":now": now },
            },
          },
          {
            // 2: 予約を新しい枠に付け替える
            Update: {
              TableName: table,
              Key: key,
              UpdateExpression:
                "SET slotId = :slotId, menuId = :menuId, menuName = :menuName, startAt = :startAt, endAt = :endAt, " +
                "GSI1PK = :g1pk, GSI1SK = :g1sk, note = :note, #version = #version + :one, updatedAt = :now",
              ConditionExpression: "#version = :expected AND #status = :confirmed",
              ExpressionAttributeNames: { "#version": "version", "#status": "status" },
              ExpressionAttributeValues: {
                ":slotId": target.slotId,
                ":menuId": target.menuId,
                ":menuName": target.menuName,
                ":startAt": target.startAt,
                ":endAt": target.endAt,
                ...prefixKeys(dateIndexKeys(tenant.tenantId, reservationId, target.startAt, timezone)),
                ":note": changes.note ?? current.note ?? "",
                ":one": 1,
                ":now": now,
                ":expected": version,
                ":confirmed": "confirmed",
              },
            },
          },
        ],
      }),
    );
  } catch (error) {
    const failed = cancelledIndexes(error);
    if (!failed) throw error;
    if (failed.some((f) => f.index === 2)) throw versionMismatch();
    if (failed.some((f) => f.index === 1)) throw conflict("slot-full", "この枠は満席になりました");
    throw error;
  }

  return respond(scope, await mustFindReservation(scope, reservationId));
};

function prefixKeys(keys: { GSI1PK: string; GSI1SK: string }) {
  return { ":g1pk": keys.GSI1PK, ":g1sk": keys.GSI1SK };
}

/**
 * POST /v1/reservations/{reservationId}/cancel（cancelReservation）。
 * 確定済みなら枠を1つ解放する。取り消し済みなら何もせず現在の予約を返す。課金は打ち消さない（暫定）。
 */
export const cancelReservation: TenantHandler = async (event, scope) => {
  const reservationId = validate(ulidSchema, pathParam(event, "reservationId"));
  const version = requireIfMatch(event);
  const { reason } = jsonBody(event, CancelRequest);
  const { tenant, db, table } = scope;

  const current = await findReservation(scope, reservationId);
  if (!current) throw notFound();
  if (current.status === "cancelled") return respond(scope, current);
  if (current.version !== version) throw versionMismatch();

  const now = nowIso();
  const cancelUpdate = {
    TableName: table,
    Key: reservationKey(tenant.tenantId, reservationId),
    UpdateExpression:
      "SET #status = :cancelled, cancelledAt = :now, cancelledBy = :staff, #version = #version + :one, updatedAt = :now" +
      (reason ? ", cancelReason = :reason" : ""),
    ConditionExpression: "#version = :expected AND #status = :current",
    ExpressionAttributeNames: { "#version": "version", "#status": "status" },
    ExpressionAttributeValues: {
      ":cancelled": "cancelled",
      ":staff": "staff",
      ":now": now,
      ":one": 1,
      ":expected": version,
      ":current": current.status,
      ...(reason ? { ":reason": reason } : {}),
    },
  };

  try {
    if (current.status === "confirmed") {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            { Update: cancelUpdate },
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
    } else {
      // 仮予約は枠を確保していないので、予約だけを取り消す
      await db.send(new UpdateCommand(cancelUpdate));
    }
  } catch (error) {
    if (cancelledIndexes(error) || conditionFailedItem(error) !== false) throw versionMismatch();
    throw error;
  }

  return respond(scope, await mustFindReservation(scope, reservationId));
};
