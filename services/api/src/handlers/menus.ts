import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { Schema } from "@reservo/api-types";
import type { TenantHandler, TenantScope } from "@reservo/tenant-context";
import { etag, json } from "../http.js";
import { conditionFailedItem, nowIso } from "../lib/dynamo.js";
import { notFound, versionMismatch } from "../lib/errors.js";
import { decodeCursor, encodeCursor } from "../lib/pagination.js";
import { jsonBody, pathParam, query, requireIfMatch, validate } from "../lib/request.js";
import { ulid } from "../lib/ulid.js";
import { versionedUpdate } from "../lib/update.js";
import { ulid as ulidSchema, MenuCreate, MenuListQuery, MenuUpdate } from "../schemas.js";

type Menu = Schema<"Menu">;

/** メニュー（AP2）。PK = {tenantId}#MENU, SK = {menuId} */
const menuPartition = (tenantId: string) => `${tenantId}#MENU`;

export function toMenu(item: Record<string, unknown>): Menu {
  const { PK: _pk, SK: _sk, ...menu } = item;
  return menu as Menu;
}

/** 予約枠の作成などからも使う */
export async function findMenu({ tenant, db, table }: TenantScope, menuId: string): Promise<Menu | undefined> {
  const { Item } = await db.send(
    new GetCommand({ TableName: table, Key: { PK: menuPartition(tenant.tenantId), SK: menuId } }),
  );
  return Item ? toMenu(Item) : undefined;
}

/** GET /v1/menus（listMenus） */
export const listMenus: TenantHandler = async (event, { tenant, db, table }) => {
  const q = query(event, MenuListQuery);
  const pk = menuPartition(tenant.tenantId);
  const includeInactive = q.includeInactive === "true";

  const { Items, LastEvaluatedKey } = await db.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: "PK = :pk",
      ...(includeInactive ? {} : { FilterExpression: "active = :true" }),
      ExpressionAttributeValues: { ":pk": pk, ...(includeInactive ? {} : { ":true": true }) },
      Limit: q.limit ?? 50,
      ExclusiveStartKey: decodeCursor(q.cursor, { attribute: "PK", value: pk }),
    }),
  );

  const nextCursor = encodeCursor(LastEvaluatedKey);
  return json(200, { items: (Items ?? []).map(toMenu), ...(nextCursor ? { nextCursor } : {}) });
};

/** POST /v1/menus（createMenu） */
export const createMenu: TenantHandler = async (event, { tenant, db, table }) => {
  const input = jsonBody(event, MenuCreate);
  const now = nowIso();
  const menu: Menu = {
    menuId: ulid(),
    ...input,
    active: true,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };

  await db.send(
    new PutCommand({
      TableName: table,
      Item: { PK: menuPartition(tenant.tenantId), SK: menu.menuId, ...menu },
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );
  return json(201, menu, { location: `/v1/menus/${menu.menuId}`, etag: etag(menu.version) });
};

/** GET /v1/menus/{menuId}（getMenu） */
export const getMenu: TenantHandler = async (event, scope) => {
  const menuId = validate(ulidSchema, pathParam(event, "menuId"));
  const menu = await findMenu(scope, menuId);
  if (!menu) throw notFound();
  return json(200, menu, { etag: etag(menu.version) });
};

/** PATCH /v1/menus/{menuId}（updateMenu）。所要時間を変えても、作成済みの予約枠には影響しない */
export const updateMenu: TenantHandler = async (event, { tenant, db, table }) => {
  const menuId = validate(ulidSchema, pathParam(event, "menuId"));
  const version = requireIfMatch(event);
  const changes = jsonBody(event, MenuUpdate);

  try {
    const { Attributes } = await db.send(
      new UpdateCommand({
        TableName: table,
        Key: { PK: menuPartition(tenant.tenantId), SK: menuId },
        ...versionedUpdate(changes, version, nowIso()),
        ReturnValues: "ALL_NEW",
        ReturnValuesOnConditionCheckFailure: "ALL_OLD",
      }),
    );
    const menu = toMenu(Attributes ?? {});
    return json(200, menu, { etag: etag(menu.version) });
  } catch (error) {
    const old = conditionFailedItem(error);
    if (old === false) throw error;
    throw old ? versionMismatch() : notFound();
  }
};
