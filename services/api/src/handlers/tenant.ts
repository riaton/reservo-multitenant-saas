import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { Schema } from "@reservo/api-types";
import type { TenantContext, TenantHandler } from "@reservo/tenant-context";
import { etag, json } from "../http.js";
import { conditionFailedItem, nowIso, stripKeys } from "../lib/dynamo.js";
import { notFound, versionMismatch } from "../lib/errors.js";
import { jsonBody, requireIfMatch } from "../lib/request.js";
import { versionedUpdate } from "../lib/update.js";
import { TenantUpdate } from "../schemas.js";

type Tenant = Schema<"Tenant">;

/** テナントの設定アイテム（AP1）。PK = {tenantId}#TENANT, SK = PROFILE */
const profileKey = (tenantId: string) => ({ PK: `${tenantId}#TENANT`, SK: "PROFILE" });

/** プランの正はテナント台帳（基本設計書 第6章）。オーソライザーが台帳から渡した値で上書きする */
function toTenant(tenant: TenantContext, item: Record<string, unknown>): Tenant {
  return { ...stripKeys(item), tenantId: tenant.tenantId, plan: tenant.plan } as Tenant;
}

/** GET /v1/tenant（getTenant） */
export const getTenant: TenantHandler = async (_event, { tenant, db, table }) => {
  const { Item } = await db.send(new GetCommand({ TableName: table, Key: profileKey(tenant.tenantId) }));
  if (!Item) throw notFound();
  const body = toTenant(tenant, Item);
  return json(200, body, { etag: etag(body.version) });
};

/** PATCH /v1/tenant（updateTenant） */
export const updateTenant: TenantHandler = async (event, { tenant, db, table }) => {
  const version = requireIfMatch(event);
  const changes = jsonBody(event, TenantUpdate);

  try {
    const { Attributes } = await db.send(
      new UpdateCommand({
        TableName: table,
        Key: profileKey(tenant.tenantId),
        ...versionedUpdate(changes, version, nowIso()),
        ReturnValues: "ALL_NEW",
        ReturnValuesOnConditionCheckFailure: "ALL_OLD",
      }),
    );
    const body = toTenant(tenant, Attributes ?? {});
    return json(200, body, { etag: etag(body.version) });
  } catch (error) {
    const old = conditionFailedItem(error);
    if (old === false) throw error;
    throw old ? versionMismatch() : notFound();
  }
};
