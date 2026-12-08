import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mail, Mailer } from "../src/lib/mailer.js";
import { clearTenantSettingsCache } from "../src/lib/tenant-settings.js";
import { hashBody, hashToken } from "../src/lib/tokens.js";
import { guardUnknownShop } from "../src/public/guard.js";
import { createPublicHandlers } from "../src/public/handlers.js";
import { context, ddb, event, parse, problemOf, RES_ID, scope, SLOT_ID, TENANT_A, TIMEZONE_ITEM } from "./helpers.js";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const TOKEN = "t".repeat(43);
const IDEM = "3f1c9a7e-2b4d-4c8e-9f10-6a2b7c3d4e5f";
const SLUG = "salon-a";

const sent: Mail[] = [];
const mailer: Mailer = { send: async (mail) => void sent.push(mail) };
const h = createPublicHandlers({ mailer, webBaseUrl: "https://reservo.app", now: () => NOW });

const slotItem = {
  PK: `${TENANT_A}#SLOT#${SLOT_ID}`,
  SK: "META",
  slotId: SLOT_ID,
  menuId: "01JDQAAAAAAAAAAAAAAAAAAAAA",
  menuName: "カット",
  startAt: "2026-12-05T05:00:00.000Z",
  endAt: "2026-12-05T06:00:00.000Z",
  capacity: 2,
  bookedCount: 1,
  status: "open",
};
const resKey = { PK: `${TENANT_A}#RES#${RES_ID}`, SK: "META" };
const pending = {
  ...resKey,
  reservationId: RES_ID,
  slotId: SLOT_ID,
  menuId: slotItem.menuId,
  menuName: "カット",
  startAt: slotItem.startAt,
  endAt: slotItem.endAt,
  status: "pending",
  customer: { name: "佐藤 健", email: "ken@example.com" },
  confirmTokenHash: hashToken(TOKEN),
  confirmDeadline: "2026-12-01T00:30:00.000Z",
  version: 1,
};
const body = { slotId: SLOT_ID, customer: { name: "佐藤 健", email: "ken@example.com" } };

beforeEach(() => {
  ddb.reset();
  sent.length = 0;
  clearTenantSettingsCache();
  ddb.on(GetCommand, { ProjectionExpression: "#name, timezone, description" }).resolves(TIMEZONE_ITEM);
});

const anyone = () => scope("anyone");

describe("店舗情報と空き枠", () => {
  it("店舗の名前とタイムゾーンを返す", async () => {
    const result = await h.getPublicShop(event({ path: { slug: SLUG } }), anyone(), context);
    expect(parse(result)).toEqual({ slug: SLUG, name: "ヘアサロンA", timezone: "Asia/Tokyo" });
  });

  it("受付中で空きのある枠だけを、受付中のメニューの情報を付けて返す。開始は現在時刻より後に限る", async () => {
    ddb
      .on(QueryCommand, { IndexName: "GSI1" })
      .resolves({ Items: [slotItem, { ...slotItem, slotId: "X", menuId: "01JDQZZZZZZZZZZZZZZZZZZZZZ" }] });
    ddb.on(QueryCommand, { KeyConditionExpression: "PK = :pk" }).resolves({
      Items: [{ menuId: slotItem.menuId, name: "カット", durationMinutes: 60, priceJpy: 5500, active: true }],
    });

    const result = await h.listPublicSlots(
      event({ query: { from: "2026-11-20T00:00:00+09:00", to: "2026-12-08T00:00:00+09:00" } }),
      anyone(),
      context,
    );

    const input = ddb.commandCalls(QueryCommand, { IndexName: "GSI1" })[0]?.args[0].input;
    expect(input?.FilterExpression).toBe("#status = :open AND bookedCount < capacity");
    expect(input?.ExpressionAttributeValues?.[":from"]).toBe(new Date(NOW).toISOString());
    // 受付を停止した（一覧に無い）メニューの枠は出さない
    expect(parse(result)).toEqual({
      items: [
        {
          slotId: SLOT_ID,
          startAt: "2026-12-05T14:00:00+09:00",
          endAt: "2026-12-05T15:00:00+09:00",
          remaining: 1,
          menu: { menuId: slotItem.menuId, name: "カット", durationMinutes: 60, priceJpy: 5500 },
        },
      ],
    });
  });
});

describe("仮予約", () => {
  const request = (headers: Record<string, string> = { "Idempotency-Key": IDEM }, b: unknown = body) =>
    event({ path: { slug: SLUG }, headers, body: b });

  it("Idempotency-Key が無ければ 428", async () => {
    const error = await problemOf(h.createPendingReservation(request({}), anyone(), context));
    expect(error).toMatchObject({ status: 428 });
  });

  it("仮予約と冪等性の記録を1つのトランザクションで書き、トークンはハッシュだけを保存する", async () => {
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#IDEM#${IDEM}`, SK: "META" } }).resolves({});
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#SLOT#${SLOT_ID}`, SK: "META" } }).resolves({ Item: slotItem });
    ddb.on(TransactWriteCommand).resolves({});

    const result = await h.createPendingReservation(request(), anyone(), context);

    expect(result.statusCode).toBe(202);
    expect(parse(result)).toMatchObject({ status: "pending", expiresAt: "2026-12-01T09:30:00+09:00" });

    const [reservation, idem] = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(reservation?.Put?.Item).toMatchObject({
      status: "pending",
      GSI1PK: `${TENANT_A}#RESDATE#2026-12-05`,
      confirmDeadline: "2026-12-01T00:30:00.000Z",
    });
    expect(typeof reservation?.Put?.Item?.expiresAt).toBe("number");
    expect(idem?.Put?.Item).toMatchObject({ PK: `${TENANT_A}#IDEM#${IDEM}`, statusCode: 202, requestHash: hashBody(body) });

    // メールのリンクにはトークンをフラグメントで入れる。保存したハッシュとは別物
    expect(sent).toHaveLength(1);
    const token = /#token=([\w-]+)$/.exec(sent[0]?.text ?? "")?.[1] ?? "";
    expect(sent[0]?.text).toContain(`https://reservo.app/r/${SLUG}/`);
    expect(hashToken(token)).toBe(reservation?.Put?.Item?.confirmTokenHash);
    expect(JSON.stringify(reservation?.Put?.Item)).not.toContain(token);
  });

  it("同じキーと同じ本文の再送には、書き込まずに最初の応答を返す", async () => {
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#IDEM#${IDEM}`, SK: "META" } }).resolves({
      Item: { requestHash: hashBody(body), statusCode: 202, response: { reservationId: RES_ID, status: "pending" } },
    });
    const result = await h.createPendingReservation(request(), anyone(), context);

    expect(result.statusCode).toBe(202);
    expect(parse(result)).toMatchObject({ reservationId: RES_ID });
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("同じキーで本文が違えば 422", async () => {
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#IDEM#${IDEM}`, SK: "META" } }).resolves({
      Item: { requestHash: "other", statusCode: 202, response: {} },
    });
    const error = await problemOf(h.createPendingReservation(request(), anyone(), context));
    expect(error).toMatchObject({ status: 422, type: "idempotency-key-reused" });
  });

  it("満席の枠には仮予約もできない（409）", async () => {
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#IDEM#${IDEM}`, SK: "META" } }).resolves({});
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#SLOT#${SLOT_ID}`, SK: "META" } }).resolves({ Item: { ...slotItem, bookedCount: 2 } });
    const error = await problemOf(h.createPendingReservation(request(), anyone(), context));
    expect(error).toMatchObject({ status: 409, type: "slot-full" });
  });
});

describe("確定", () => {
  const confirm = (token = TOKEN) => event({ path: { slug: SLUG, reservationId: RES_ID }, body: { token } });

  it("枠の消費・予約の確定・使用量の記録を1つのトランザクションで行う", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: pending });
    ddb.on(TransactWriteCommand).resolves({});

    const result = await h.confirmReservation(confirm(), anyone(), context);

    expect(result.statusCode).toBe(200);
    expect(parse(result)).toMatchObject({ status: "confirmed", shopName: "ヘアサロンA", startAt: "2026-12-05T14:00:00+09:00" });

    const [slot, reservation, ledger] = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(slot?.Update?.ConditionExpression).toBe("#status = :open AND bookedCount < capacity");
    expect(reservation?.Update?.UpdateExpression).toContain("REMOVE expiresAt");
    expect(reservation?.Update?.ConditionExpression).toBe("#status = :pending AND #version = :version");
    expect(ledger?.Put).toMatchObject({
      TableName: "ReservoUsageLedger",
      ConditionExpression: "attribute_not_exists(PK)",
      Item: { SK: `RES_CONFIRMED#${RES_ID}`, quantity: 1 },
    });
    expect(String(ledger?.Put?.Item?.PK)).toMatch(new RegExp(`^${TENANT_A}#\\d{4}-\\d{2}$`));
    // 台帳には個人情報を入れない（ADR-005）
    expect(JSON.stringify(ledger?.Put?.Item)).not.toMatch(/ken@example\.com|佐藤/);

    // 確定メールには、取り消し用の新しいトークンのリンクが入る
    expect(sent[0]?.text).toMatch(new RegExp(`/r/${SLUG}/${RES_ID}/cancel#token=`));
  });

  it("トークンが違えば 403 で、何も書かない", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: pending });
    const error = await problemOf(h.confirmReservation(confirm("x".repeat(43)), anyone(), context));
    expect(error).toMatchObject({ status: 403, type: "token-invalid" });
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("確定済みなら何も書かずに 200（二重計上しない）", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: { ...pending, status: "confirmed" } });
    const result = await h.confirmReservation(confirm(), anyone(), context);
    expect(result.statusCode).toBe(200);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("期限を過ぎた仮予約は確定できない（409 reservation-expired）", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: { ...pending, confirmDeadline: "2026-11-30T23:59:00.000Z" } });
    const error = await problemOf(h.confirmReservation(confirm(), anyone(), context));
    expect(error).toMatchObject({ status: 409, type: "reservation-expired" });
  });

  it("同時に確定されて予約の条件で失敗したら、確定済みとして 200 を返す", async () => {
    ddb
      .on(GetCommand, { Key: resKey })
      .resolvesOnce({ Item: pending })
      .resolves({ Item: { ...pending, status: "confirmed" } });
    ddb.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({
        message: "cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }, { Code: "ConditionalCheckFailed" }],
      }),
    );
    const result = await h.confirmReservation(confirm(), anyone(), context);
    expect(result.statusCode).toBe(200);
    expect(sent).toHaveLength(0);
  });

  it("確定の時点で満席なら 409 slot-full", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: pending });
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#SLOT#${SLOT_ID}`, SK: "META" } }).resolves({ Item: slotItem });
    ddb.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({
        message: "cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }, { Code: "None" }, { Code: "None" }],
      }),
    );
    const error = await problemOf(h.confirmReservation(confirm(), anyone(), context));
    expect(error).toMatchObject({ status: 409, type: "slot-full" });
  });
});

describe("予約客による取り消し", () => {
  const cancel = (token = TOKEN) => event({ path: { slug: SLUG, reservationId: RES_ID }, body: { token } });
  const confirmed = { ...pending, status: "confirmed", cancelTokenHash: hashToken(TOKEN), confirmTokenHash: "other" };

  it("取り消し用のトークンで、予約の取り消しと枠の解放を1つのトランザクションで行う", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: confirmed });
    ddb.on(TransactWriteCommand).resolves({});
    const result = await h.cancelReservationByCustomer(cancel(), anyone(), context);

    expect(parse(result)).toMatchObject({ status: "cancelled" });
    const [reservation, slot] = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(reservation?.Update?.ExpressionAttributeValues).toMatchObject({ ":customer": "customer" });
    expect(slot?.Update?.ConditionExpression).toBe("bookedCount > :zero");
  });

  it("確認用のトークンでは取り消せない（403）", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: { ...confirmed, cancelTokenHash: "other", confirmTokenHash: hashToken(TOKEN) } });
    const error = await problemOf(h.cancelReservationByCustomer(cancel(), anyone(), context));
    expect(error).toMatchObject({ status: 403 });
  });
});

describe("存在しない店舗", () => {
  it("オーソライザーが shopNotFound を付けたら、テナントの処理に入らずに 404", async () => {
    const inner = vi.fn();
    const handler = guardUnknownShop(inner);
    const result = await handler(
      { requestContext: { authorizer: { shopNotFound: "true" } } } as unknown as APIGatewayProxyEvent,
      context,
    );
    expect(result.statusCode).toBe(404);
    expect(inner).not.toHaveBeenCalled();
  });
});
