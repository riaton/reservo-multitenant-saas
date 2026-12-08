import { GetCommand } from "@aws-sdk/lib-dynamodb";
import type { TenantScope } from "@reservo/tenant-context";

const TTL_MS = 60_000;

export interface TenantProfile {
  readonly name: string;
  readonly timezone: string;
  readonly description?: string;
}

const cache = new Map<string, { profile: TenantProfile; expiresAt: number }>();

/** 店舗の名前とタイムゾーン。設定の読み込みを減らすため、Lambdaのメモリに1分間キャッシュする */
export async function tenantProfile({ tenant, db, table }: TenantScope, now = Date.now()): Promise<TenantProfile> {
  const cached = cache.get(tenant.tenantId);
  if (cached && cached.expiresAt > now) return cached.profile;

  const { Item } = await db.send(
    new GetCommand({
      TableName: table,
      Key: { PK: `${tenant.tenantId}#TENANT`, SK: "PROFILE" },
      ProjectionExpression: "#name, timezone, description",
      ExpressionAttributeNames: { "#name": "name" },
    }),
  );
  const profile: TenantProfile = {
    name: typeof Item?.name === "string" ? Item.name : "",
    timezone: typeof Item?.timezone === "string" ? Item.timezone : "Asia/Tokyo",
    ...(typeof Item?.description === "string" ? { description: Item.description } : {}),
  };
  cache.set(tenant.tenantId, { profile, expiresAt: now + TTL_MS });
  return profile;
}

export async function tenantTimezone(scope: TenantScope, now = Date.now()): Promise<string> {
  return (await tenantProfile(scope, now)).timezone;
}

/** テスト用 */
export function clearTenantSettingsCache() {
  cache.clear();
}
