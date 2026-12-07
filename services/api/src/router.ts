import type { Role, TenantHandler } from "@reservo/tenant-context";
import { problem } from "./http.js";
import { HttpError } from "./lib/errors.js";

export interface Route {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  /** API Gateway のリソースパス（例：/v1/menus/{menuId}） */
  readonly resource: string;
  /** 実行できるロール。api/openapi.yaml の x-reservo-roles と同じ */
  readonly roles: readonly Role[];
  readonly handler: TenantHandler;
}

/**
 * テナントAPIのルーター。ロールの確認と、エラーの problem+json への変換をまとめて行う。
 * テナントの特定と認証情報は、外側の withTenantContext が済ませている。
 */
export function createRouter(routes: readonly Route[]): TenantHandler {
  const table = new Map(routes.map((r) => [`${r.method} ${r.resource}`, r]));

  return async (event, scope, context) => {
    const route = table.get(`${event.httpMethod} ${event.resource}`);
    if (!route) {
      return problem(404, "not-found", "見つかりません");
    }
    if (!route.roles.includes(scope.tenant.role)) {
      return problem(403, "forbidden", "この操作を行う権限がありません");
    }

    try {
      return await route.handler(event, scope, context);
    } catch (error) {
      if (error instanceof HttpError) {
        return problem(error.status, error.type, error.title, {
          ...(error.detail ? { detail: error.detail } : {}),
          ...(error.errors ? { errors: error.errors } : {}),
        });
      }
      console.error(
        JSON.stringify({
          level: "ERROR",
          message: "unhandled error",
          route: `${route.method} ${route.resource}`,
          tenantId: scope.tenant.tenantId,
          error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
        }),
      );
      return problem(500, "internal-error", "サーバーでエラーが発生しました", { instance: context.awsRequestId });
    }
  };
}
