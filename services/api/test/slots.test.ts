import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSlot, listSlots, updateSlot } from "../src/handlers/slots.js";
import { clearTenantSettingsCache } from "../src/lib/tenant-settings.js";
import { context, ddb, event, MENU_ID, parse, problemOf, scope, SLOT_ID, TENANT_A, TIMEZONE_ITEM } from "./helpers.js";

const NOW = new Date("2026-12-01T00:00:00Z");

beforeEach(() => {
  ddb.reset();
  clearTenantSettingsCache();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  ddb.on(GetCommand, { ProjectionExpression: "#name, timezone, description" }).resolves(TIMEZONE_ITEM);
});
afterEach(() => vi.useRealTimers());

const menu = { PK: `${TENANT_A}#MENU`, SK: MENU_ID, menuId: MENU_ID, name: "カット", durationMinutes: 60, active: true };

describe("予約枠の作成", () => {
  it("終了日時をメニューの所要時間から計算し、UTCで保存して店舗の時刻で返す", async () => {
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#MENU`, SK: MENU_ID } }).resolves({ Item: menu });
    ddb.on(PutCommand).resolves({});

    const result = await createSlot(
      event({ body: { menuId: MENU_ID, startAt: "2026-12-05T14:00:00+09:00", capacity: 2 } }),
      scope(),
      context,
    );

    const item = ddb.commandCalls(PutCommand)[0]?.args[0].input.Item;
    expect(item).toMatchObject({
      SK: "META",
      GSI1PK: `${TENANT_A}#SLOTS`,
      startAt: "2026-12-05T05:00:00.000Z",
      endAt: "2026-12-05T06:00:00.000Z",
      bookedCount: 0,
      status: "open",
      menuName: "カット",
    });
    expect(String(item?.PK)).toMatch(new RegExp(`^${TENANT_A}#SLOT#`));
    expect(String(item?.GSI1SK)).toMatch(/^2026-12-05T05:00:00\.000Z#/);
    expect(result.statusCode).toBe(201);
    expect(parse(result)).toMatchObject({
      startAt: "2026-12-05T14:00:00+09:00",
      endAt: "2026-12-05T15:00:00+09:00",
      remaining: 2,
    });
  });

  it.each([
    ["5分単位でない", "2026-12-05T14:03:00+09:00"],
    ["過去の日時", "2026-11-30T10:00:00+09:00"],
    ["タイムゾーンが無い", "2026-12-05T14:00:00"],
  ])("開始日時が%sと 400", async (_, startAt) => {
    const error = await problemOf(createSlot(event({ body: { menuId: MENU_ID, startAt, capacity: 1 } }), scope(), context));
    expect(error).toMatchObject({ status: 400 });
  });

  it("受付を停止したメニューでは作れない（409）", async () => {
    ddb.on(GetCommand, { Key: { PK: `${TENANT_A}#MENU`, SK: MENU_ID } }).resolves({ Item: { ...menu, active: false } });
    const error = await problemOf(
      createSlot(event({ body: { menuId: MENU_ID, startAt: "2026-12-05T14:00:00+09:00", capacity: 1 } }), scope(), context),
    );
    expect(error).toMatchObject({ status: 409, type: "menu-inactive" });
  });
});

describe("予約枠の一覧", () => {
  it("GSI1 を開始日時の範囲で引く（to は含まない）", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await listSlots(
      event({ query: { from: "2026-12-01T00:00:00+09:00", to: "2026-12-08T00:00:00+09:00" } }),
      scope("staff"),
      context,
    );

    expect(ddb.commandCalls(QueryCommand)[0]?.args[0].input).toMatchObject({
      IndexName: "GSI1",
      ExpressionAttributeValues: {
        ":pk": `${TENANT_A}#SLOTS`,
        ":from": "2026-11-30T15:00:00.000Z",
        ":to": "2026-12-07T15:00:00.000Z",
      },
    });
  });

  it.each([
    ["31日を超える", "2026-12-01T00:00:00+09:00", "2027-01-02T00:00:00+09:00"],
    ["to が from 以前", "2026-12-08T00:00:00+09:00", "2026-12-01T00:00:00+09:00"],
  ])("期間が%sと 400", async (_, from, to) => {
    const error = await problemOf(listSlots(event({ query: { from, to } }), scope(), context));
    expect(error).toMatchObject({ status: 400 });
  });
});

describe("予約枠の更新", () => {
  const request = event({ path: { slotId: SLOT_ID }, headers: { "If-Match": '"v2"' }, body: { capacity: 1 } });

  it("定員を下げるときは、確定済みの数以上であることを条件にする", async () => {
    ddb.on(UpdateCommand).resolves({
      Attributes: { slotId: SLOT_ID, startAt: "2026-12-05T05:00:00.000Z", endAt: "2026-12-05T06:00:00.000Z", capacity: 1, bookedCount: 1, version: 3 },
    });
    await updateSlot(request, scope(), context);
    expect(ddb.commandCalls(UpdateCommand)[0]?.args[0].input.ConditionExpression).toContain("bookedCount <= :capacity");
  });

  it("確定済みの数より小さくしようとすると 409 capacity-below-booked", async () => {
    ddb.on(UpdateCommand).rejects(
      new ConditionalCheckFailedException({ message: "x", $metadata: {}, Item: marshall({ version: 2, bookedCount: 2 }) }),
    );
    const error = await problemOf(updateSlot(request, scope(), context));
    expect(error).toMatchObject({ status: 409, type: "capacity-below-booked" });
  });

  it("バージョンが違えば 412", async () => {
    ddb.on(UpdateCommand).rejects(
      new ConditionalCheckFailedException({ message: "x", $metadata: {}, Item: marshall({ version: 5, bookedCount: 0 }) }),
    );
    const error = await problemOf(updateSlot(request, scope(), context));
    expect(error).toMatchObject({ status: 412 });
  });
});
