import { GetCommand } from "@aws-sdk/lib-dynamodb";
import type { TenantScope } from "@reservo/tenant-context";

const TTL_MS = 60_000;
const cache = new Map<string, { timezone: string; expiresAt: number }>();

/** 店舗のタイムゾーン。設定の読み込みを減らすため、Lambdaのメモリに1分間キャッシュする */
export async function tenantTimezone({ tenant, db, table }: TenantScope, now = Date.now()): Promise<string> {
  const cached = cache.get(tenant.tenantId);
  if (cached && cached.expiresAt > now) return cached.timezone;

  const { Item } = await db.send(
    new GetCommand({
      TableName: table,
      Key: { PK: `${tenant.tenantId}#TENANT`, SK: "PROFILE" },
      ProjectionExpression: "timezone",
    }),
  );
  const timezone = typeof Item?.timezone === "string" ? Item.timezone : "Asia/Tokyo";
  cache.set(tenant.tenantId, { timezone, expiresAt: now + TTL_MS });
  return timezone;
}

/** テスト用 */
export function clearTenantSettingsCache() {
  cache.clear();
}
