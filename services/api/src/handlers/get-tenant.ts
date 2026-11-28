import { GetCommand } from "@aws-sdk/lib-dynamodb";
import type { Schema } from "@reservo/api-types";
import type { TenantHandler } from "@reservo/tenant-context";
import { etag, json, problem } from "../http.js";

type Tenant = Schema<"Tenant">;

/** テナントの設定アイテム（AP1）。PK = {tenantId}#TENANT, SK = PROFILE */
interface TenantProfileItem extends Omit<Tenant, "tenantId"> {
  readonly PK: string;
  readonly SK: "PROFILE";
}

/** GET /v1/tenant（getTenant） */
export const getTenant: TenantHandler = async (_event, { tenant, db, table }) => {
  const { Item } = await db.send(
    new GetCommand({ TableName: table, Key: { PK: `${tenant.tenantId}#TENANT`, SK: "PROFILE" } }),
  );
  if (!Item) {
    return problem(404, "not-found", "見つかりません");
  }

  const { PK: _pk, SK: _sk, ...profile } = Item as TenantProfileItem;
  const body: Tenant = { tenantId: tenant.tenantId, ...profile };
  return json(200, body, { etag: etag(profile.version) });
};
