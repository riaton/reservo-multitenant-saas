import type { APIGatewayProxyEvent } from "aws-lambda";

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export type Role = "manager" | "staff" | "anyone";
export type Plan = "free" | "standard" | "enterprise";
export type Isolation = "pool" | "silo";

/** オーソライザーが検証済みの、リクエストのテナント情報 */
export interface TenantContext {
  readonly tenantId: string;
  readonly role: Role;
  readonly plan: Plan;
  readonly isolation: Isolation;
  /** テナントAPIのときだけ入る（Cognitoのsub） */
  readonly userId?: string;
}

export class TenantContextError extends Error {
  override readonly name = "TenantContextError";
}

const ROLES: readonly Role[] = ["manager", "staff", "anyone"];
const PLANS: readonly Plan[] = ["free", "standard", "enterprise"];
const ISOLATIONS: readonly Isolation[] = ["pool", "silo"];

function pick<T extends string>(value: unknown, allowed: readonly T[], key: string): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new TenantContextError(`authorizer context の ${key} が不正です`);
}

/**
 * オーソライザーの context からだけテナント情報を取り出す。
 *
 * テナントIDの出どころをここ1か所に限定するのが目的（基本設計書 第3章「既知の限界と対策」）。
 * パス、クエリ、ヘッダー、ボディにテナントIDが含まれていても、決して読まない。
 */
export function tenantContextFromAuthorizer(event: Pick<APIGatewayProxyEvent, "requestContext">): TenantContext {
  const authorizer: Record<string, unknown> = event.requestContext.authorizer ?? {};

  const tenantId = authorizer.tenantId;
  if (typeof tenantId !== "string" || !ULID_PATTERN.test(tenantId)) {
    throw new TenantContextError("authorizer context に有効な tenantId がありません");
  }

  const userId = authorizer.userId;
  return {
    tenantId,
    role: pick(authorizer.role, ROLES, "role"),
    plan: pick(authorizer.plan, PLANS, "plan"),
    isolation: pick(authorizer.isolation, ISOLATIONS, "isolation"),
    ...(typeof userId === "string" && userId.length > 0 ? { userId } : {}),
  };
}
