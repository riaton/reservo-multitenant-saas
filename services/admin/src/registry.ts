import type { Schema } from "@reservo/api-types";

export type Plan = Schema<"Plan">;
export type TenantStatus = Schema<"TenantStatus">;

/**
 * テナント台帳（ReservoTenants）の1件。PK = TENANT#{tenantId}, SK = META。
 * プラン、分離方式、状態、APIキーの正はここ（基本設計書 第6章）。
 */
export interface TenantRegistryItem {
  readonly PK: string;
  readonly SK: "META";
  readonly tenantId: string;
  /** 削除すると消えて deletedSlug に移る */
  readonly slug?: string;
  readonly deletedSlug?: string;
  readonly name: string;
  readonly plan: Plan;
  readonly isolation: "pool" | "silo";
  readonly status: TenantStatus;
  readonly timezone: string;
  readonly managerEmail?: string;
  readonly apiKeyId?: string;
  readonly apiKeyValue?: string;
  readonly managerUsername?: string;
  readonly failureReason?: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const tenantKey = (tenantId: string) => ({ PK: `TENANT#${tenantId}`, SK: "META" as const });

/** slugの一意性を守るロック項目。slug 属性を持たないので、BySlug の索引には載らない */
export const slugLockKey = (slug: string) => ({ PK: `SLUG#${slug}`, SK: "META" as const });

/** API で返す形。APIキーの値やメールアドレスなどは返さない */
export function toAdminTenant(item: TenantRegistryItem): Schema<"AdminTenant"> {
  return {
    tenantId: item.tenantId,
    slug: item.slug ?? item.deletedSlug ?? "",
    name: item.name,
    plan: item.plan,
    isolation: item.isolation,
    status: item.status,
    timezone: item.timezone,
    ...(item.failureReason ? { failureReason: item.failureReason } : {}),
    version: item.version,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}
