import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { Schema } from "@reservo/api-types";
import type { TenantHandler, TenantScope } from "@reservo/tenant-context";
import { etag, json } from "../http.js";
import { conditionFailedItem, nowIso } from "../lib/dynamo.js";
import { conflict, notFound, validationError, versionMismatch } from "../lib/errors.js";
import { decodeCursor, encodeCursor } from "../lib/pagination.js";
import { jsonBody, pathParam, query, requireIfMatch, validate } from "../lib/request.js";
import { tenantTimezone } from "../lib/tenant-settings.js";
import { isOnFiveMinuteGrid, MAX_RANGE_DAYS, toZonedIso } from "../lib/time.js";
import { ulid } from "../lib/ulid.js";
import { ulid as ulidSchema, SlotCreate, SlotListQuery, SlotUpdate } from "../schemas.js";
import { findMenu } from "./menus.js";

type Slot = Schema<"Slot">;

/**
 * 予約枠（AP4）。
 * - 本体：PK = {tenantId}#SLOT#{slotId}, SK = META（IDで取得、予約のトランザクションで更新）
 * - 期間の一覧：GSI1PK = {tenantId}#SLOTS, GSI1SK = {開始日時(UTC)}#{slotId}
 * 日時はUTCで保存し、APIでは店舗のタイムゾーンで返す。
 */
export interface SlotItem {
  readonly PK: string;
  readonly SK: "META";
  readonly GSI1PK: string;
  readonly GSI1SK: string;
  readonly slotId: string;
  readonly menuId: string;
  readonly menuName: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly capacity: number;
  readonly bookedCount: number;
  readonly status: "open" | "closed";
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const slotKey = (tenantId: string, slotId: string) => ({ PK: `${tenantId}#SLOT#${slotId}`, SK: "META" });
const slotsIndexPartition = (tenantId: string) => `${tenantId}#SLOTS`;

export function toSlot(item: SlotItem, timezone: string): Slot {
  return {
    slotId: item.slotId,
    menuId: item.menuId,
    startAt: toZonedIso(item.startAt, timezone),
    endAt: toZonedIso(item.endAt, timezone),
    capacity: item.capacity,
    bookedCount: item.bookedCount,
    remaining: Math.max(item.capacity - item.bookedCount, 0),
    status: item.status,
    version: item.version,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export async function findSlot({ tenant, db, table }: TenantScope, slotId: string): Promise<SlotItem | undefined> {
  const { Item } = await db.send(
    new GetCommand({ TableName: table, Key: slotKey(tenant.tenantId, slotId), ConsistentRead: true }),
  );
  return Item as SlotItem | undefined;
}

/** GET /v1/slots（listSlots）。期間は最大31日、開始日時の昇順 */
export const listSlots: TenantHandler = async (event, scope) => {
  const q = query(event, SlotListQuery);
  const from = new Date(q.from);
  const to = new Date(q.to);
  if (to <= from) {
    throw validationError([{ pointer: "/to", detail: "from より後の日時を指定してください" }]);
  }
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
    throw validationError([{ pointer: "/to", detail: `期間は最大${MAX_RANGE_DAYS}日です` }]);
  }

  const { tenant, db, table } = scope;
  const partition = slotsIndexPartition(tenant.tenantId);
  const { Items, LastEvaluatedKey } = await db.send(
    new QueryCommand({
      TableName: table,
      IndexName: "GSI1",
      // GSI1SK は「開始日時#ID」。to は含まない（"to#..." は "to" より後に並ぶ）
      KeyConditionExpression: "GSI1PK = :pk AND GSI1SK BETWEEN :from AND :to",
      ...(q.menuId ? { FilterExpression: "menuId = :menuId" } : {}),
      ExpressionAttributeValues: {
        ":pk": partition,
        ":from": from.toISOString(),
        ":to": to.toISOString(),
        ...(q.menuId ? { ":menuId": q.menuId } : {}),
      },
      Limit: q.limit ?? 50,
      ExclusiveStartKey: decodeCursor(q.cursor, { attribute: "GSI1PK", value: partition }),
    }),
  );

  const timezone = await tenantTimezone(scope);
  const nextCursor = encodeCursor(LastEvaluatedKey);
  return json(200, {
    items: ((Items ?? []) as SlotItem[]).map((item) => toSlot(item, timezone)),
    ...(nextCursor ? { nextCursor } : {}),
  });
};

/** POST /v1/slots（createSlot）。終了日時はメニューの所要時間から計算する */
export const createSlot: TenantHandler = async (event, scope) => {
  const input = jsonBody(event, SlotCreate);
  const start = new Date(input.startAt);
  if (!isOnFiveMinuteGrid(start)) {
    throw validationError([{ pointer: "/startAt", detail: "5分単位の時刻を指定してください" }]);
  }
  if (start.getTime() <= Date.now()) {
    throw validationError([{ pointer: "/startAt", detail: "未来の日時を指定してください" }]);
  }

  const menu = await findMenu(scope, input.menuId);
  if (!menu) throw notFound();
  if (!menu.active) throw conflict("menu-inactive", "受付を停止したメニューです");

  const { tenant, db, table } = scope;
  const now = nowIso();
  const slotId = ulid();
  const startAt = start.toISOString();
  const item: SlotItem = {
    ...slotKey(tenant.tenantId, slotId),
    SK: "META",
    GSI1PK: slotsIndexPartition(tenant.tenantId),
    GSI1SK: `${startAt}#${slotId}`,
    slotId,
    menuId: menu.menuId,
    menuName: menu.name,
    startAt,
    endAt: new Date(start.getTime() + menu.durationMinutes * 60_000).toISOString(),
    capacity: input.capacity,
    bookedCount: 0,
    status: "open",
    version: 1,
    createdAt: now,
    updatedAt: now,
  };

  await db.send(new PutCommand({ TableName: table, Item: item, ConditionExpression: "attribute_not_exists(PK)" }));
  const slot = toSlot(item, await tenantTimezone(scope));
  return json(201, slot, { location: `/v1/slots/${slotId}`, etag: etag(slot.version) });
};

/** GET /v1/slots/{slotId}（getSlot） */
export const getSlot: TenantHandler = async (event, scope) => {
  const slotId = validate(ulidSchema, pathParam(event, "slotId"));
  const item = await findSlot(scope, slotId);
  if (!item) throw notFound();
  const slot = toSlot(item, await tenantTimezone(scope));
  return json(200, slot, { etag: etag(slot.version) });
};

/** PATCH /v1/slots/{slotId}（updateSlot）。定員は確定済みの数より小さくできない */
export const updateSlot: TenantHandler = async (event, scope) => {
  const slotId = validate(ulidSchema, pathParam(event, "slotId"));
  const version = requireIfMatch(event);
  const changes = jsonBody(event, SlotUpdate);
  const { tenant, db, table } = scope;

  const names: Record<string, string> = { "#version": "version" };
  const values: Record<string, unknown> = { ":expected": version, ":one": 1, ":now": nowIso() };
  const sets = ["#version = #version + :one", "updatedAt = :now"];
  let condition = "attribute_exists(PK) AND #version = :expected";
  if (changes.capacity !== undefined) {
    sets.push("capacity = :capacity");
    values[":capacity"] = changes.capacity;
    condition += " AND bookedCount <= :capacity";
  }
  if (changes.status !== undefined) {
    names["#status"] = "status";
    sets.push("#status = :status");
    values[":status"] = changes.status;
  }

  try {
    const { Attributes } = await db.send(
      new UpdateCommand({
        TableName: table,
        Key: slotKey(tenant.tenantId, slotId),
        UpdateExpression: `SET ${sets.join(", ")}`,
        ConditionExpression: condition,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
        ReturnValuesOnConditionCheckFailure: "ALL_OLD",
      }),
    );
    const slot = toSlot(Attributes as SlotItem, await tenantTimezone(scope));
    return json(200, slot, { etag: etag(slot.version) });
  } catch (error) {
    const old = conditionFailedItem(error);
    if (old === false) throw error;
    if (!old) throw notFound();
    if (old.version !== version) throw versionMismatch();
    throw conflict("capacity-below-booked", "定員を確定済みの予約数より小さくすることはできません");
  }
};
