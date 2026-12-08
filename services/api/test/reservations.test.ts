import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it } from "vitest";
import {
  cancelReservation,
  getReservation,
  listReservations,
  updateReservation,
} from "../src/handlers/reservations.js";
import { clearTenantSettingsCache } from "../src/lib/tenant-settings.js";
import { context, ddb, event, parse, problemOf, RES_ID, scope, SLOT_ID, SLOT_ID_2, TENANT_A, TIMEZONE_ITEM } from "./helpers.js";

const resKey = { PK: `${TENANT_A}#RES#${RES_ID}`, SK: "META" };
const confirmed = {
  ...resKey,
  reservationId: RES_ID,
  slotId: SLOT_ID,
  menuId: "01JDQAAAAAAAAAAAAAAAAAAAAA",
  menuName: "カット",
  startAt: "2026-12-05T05:00:00.000Z",
  endAt: "2026-12-05T06:00:00.000Z",
  status: "confirmed",
  customer: { name: "佐藤 健", email: "ken@example.com" },
  version: 2,
  createdAt: "2026-11-28T01:00:00.000Z",
  updatedAt: "2026-11-28T01:00:00.000Z",
};

beforeEach(() => {
  ddb.reset();
  clearTenantSettingsCache();
  ddb.on(GetCommand, { ProjectionExpression: "#name, timezone, description" }).resolves(TIMEZONE_ITEM);
});

describe("予約の取得", () => {
  it("自テナントのキー {tenantId}#RES#{id} で読み、店舗の時刻で返す", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: confirmed });
    const result = await getReservation(event({ path: { reservationId: RES_ID } }), scope("staff"), context);

    expect(parse(result)).toMatchObject({ reservationId: RES_ID, startAt: "2026-12-05T14:00:00+09:00" });
    expect(parse(result)).not.toHaveProperty("PK");
    expect(result.headers?.etag).toBe('"v2"');
  });

  it("他テナントの予約IDを指定しても、自テナントのキーで探すので見つからず 404", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({});
    const error = await problemOf(getReservation(event({ path: { reservationId: RES_ID } }), scope(), context));
    expect(error).toMatchObject({ status: 404, type: "not-found" });
  });
});

describe("予約の一覧", () => {
  it("既定では確定済みと取り消し済みだけ（仮予約を含めない）", async () => {
    ddb.on(QueryCommand).resolves({ Items: [confirmed] });
    await listReservations(event({ query: { date: "2026-12-05" } }), scope("staff"), context);

    const input = ddb.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(input?.ExpressionAttributeValues).toEqual({
      ":pk": `${TENANT_A}#RESDATE#2026-12-05`,
      ":s0": "confirmed",
      ":s1": "cancelled",
    });
  });

  it("状態を指定して絞り込める", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await listReservations(event({ query: { date: "2026-12-05", status: "pending" } }), scope(), context);
    expect(ddb.commandCalls(QueryCommand)[0]?.args[0].input.ExpressionAttributeValues).toMatchObject({ ":s0": "pending" });
  });
});

describe("予約の取り消し", () => {
  const request = event({ path: { reservationId: RES_ID }, headers: { "If-Match": '"v2"' }, body: { reason: "体調不良" } });

  it("確定済みなら、予約の取り消しと枠の解放を1つのトランザクションで行う", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolvesOnce({ Item: confirmed }).resolves({ Item: { ...confirmed, status: "cancelled", version: 3 } });
    ddb.on(TransactWriteCommand).resolves({});

    const result = await cancelReservation(request, scope("staff"), context);

    const items = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(items).toHaveLength(2);
    expect(items[0]?.Update?.Key).toEqual(resKey);
    expect(items[0]?.Update?.ExpressionAttributeValues).toMatchObject({ ":staff": "staff", ":reason": "体調不良" });
    expect(items[1]?.Update).toMatchObject({
      Key: { PK: `${TENANT_A}#SLOT#${SLOT_ID}`, SK: "META" },
      ConditionExpression: "bookedCount > :zero",
    });
    expect(parse(result)).toMatchObject({ status: "cancelled" });
  });

  it("取り消し済みなら何も書かずに現在の予約を返す", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: { ...confirmed, status: "cancelled" } });
    const result = await cancelReservation(request, scope(), context);

    expect(result.statusCode).toBe(200);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("仮予約は枠を確保していないので、予約だけを取り消す", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: { ...confirmed, status: "pending" } });
    ddb.on(UpdateCommand).resolves({});
    await cancelReservation(request, scope(), context);

    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it("バージョンが違えば 412", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: { ...confirmed, version: 9 } });
    const error = await problemOf(cancelReservation(request, scope(), context));
    expect(error).toMatchObject({ status: 412 });
  });
});

describe("予約の変更（枠の移動）", () => {
  const move = event({ path: { reservationId: RES_ID }, headers: { "If-Match": '"v2"' }, body: { slotId: SLOT_ID_2 } });
  const target = {
    PK: `${TENANT_A}#SLOT#${SLOT_ID_2}`,
    SK: "META",
    slotId: SLOT_ID_2,
    menuId: "01JDQAAAAAAAAAAAAAAAAAAAAA",
    menuName: "カット",
    startAt: "2026-12-06T01:00:00.000Z",
    endAt: "2026-12-06T02:00:00.000Z",
    capacity: 1,
    bookedCount: 0,
    status: "open",
  };

  it("元の枠の解放、新しい枠の確保、予約の付け替えを1つのトランザクションで行う", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: confirmed });
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#SLOT#${SLOT_ID_2}`, SK: "META" } }).resolves({ Item: target });
    ddb.on(TransactWriteCommand).resolves({});

    await updateReservation(move, scope("staff"), context);

    const items = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(items.map((i) => String(i.Update?.Key?.PK))).toEqual([
      `${TENANT_A}#SLOT#${SLOT_ID}`,
      `${TENANT_A}#SLOT#${SLOT_ID_2}`,
      `${TENANT_A}#RES#${RES_ID}`,
    ]);
    expect(items[1]?.Update?.ConditionExpression).toBe("#status = :open AND bookedCount < capacity");
    // 日付別の一覧の索引も、新しい枠の日付（店舗の時刻）に付け替える
    expect(items[2]?.Update?.ExpressionAttributeValues).toMatchObject({
      ":g1pk": `${TENANT_A}#RESDATE#2026-12-06`,
      ":g1sk": `10:00#${RES_ID}`,
    });
  });

  it("新しい枠が満席なら 409 slot-full（元の予約はそのまま）", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: confirmed });
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#SLOT#${SLOT_ID_2}`, SK: "META" } }).resolves({ Item: target });
    ddb.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({
        message: "cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }, { Code: "None" }],
      }),
    );

    const error = await problemOf(updateReservation(move, scope(), context));
    expect(error).toMatchObject({ status: 409, type: "slot-full" });
  });

  it("取り消し済みの予約は変更できない（409 invalid-state）", async () => {
    ddb.on(GetCommand, { Key: resKey }).resolves({ Item: { ...confirmed, status: "cancelled" } });
    const error = await problemOf(updateReservation(move, scope(), context));
    expect(error).toMatchObject({ status: 409, type: "invalid-state" });
  });
});
