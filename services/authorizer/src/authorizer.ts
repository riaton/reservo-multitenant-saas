import type { APIGatewayAuthorizerResult, APIGatewayRequestAuthorizerEvent } from "aws-lambda";

export type Plan = "free" | "standard" | "enterprise";
export type Isolation = "pool" | "silo";
export type TenantStatus = "provisioning" | "active" | "suspended" | "deleting" | "deleted" | "failed";

/** テナント台帳（ReservoTenants）の1件 */
export interface TenantRecord {
  readonly tenantId: string;
  readonly slug: string;
  readonly plan: Plan;
  readonly isolation: Isolation;
  readonly status: TenantStatus;
  /** 使用量プランに紐づくAPIキーの値。usageIdentifierKey として返す（ADR-004） */
  readonly apiKeyValue: string;
}

/** 検証済みIDトークンのうち、オーソライザーが使うクレーム */
export interface IdTokenClaims {
  readonly sub: string;
  readonly "custom:tenant_id"?: unknown;
  readonly "custom:role"?: unknown;
}

export interface AuthorizerDeps {
  /** 署名、有効期限、発行者、オーディエンスを検証する。失敗したら例外を投げる */
  verifyIdToken(token: string): Promise<IdTokenClaims>;
  findTenantById(tenantId: string): Promise<TenantRecord | undefined>;
  findTenantBySlug(slug: string): Promise<TenantRecord | undefined>;
  /**
   * 存在しない店舗のslugに使うAPIキーの値。Freeプランの使用量プランに紐付いていて、
   * slugの総当たりにも流量制限をかける
   */
  readonly unknownShopApiKey: string;
}

/** API Gatewayにこの文字列のエラーを投げると 401 になる */
const UNAUTHORIZED = "Unauthorized";
const PUBLIC_PREFIX = "/public/";

function stageWildcardArn(methodArn: string): string {
  // arn:aws:execute-api:region:account:apiId/stage/METHOD/path → arn:...:apiId/stage/*
  // オーソライザーの結果はトークン単位でキャッシュされるため、メソッド単位のARNを返すと他のメソッドで拒否される
  const [apiArn, stage] = methodArn.split("/");
  return `${apiArn}/${stage}/*`;
}

function result(
  effect: "Allow" | "Deny",
  methodArn: string,
  principalId: string,
  tenant?: TenantRecord,
  extra: Record<string, string> = {},
): APIGatewayAuthorizerResult {
  return {
    principalId,
    policyDocument: {
      Version: "2012-10-17",
      Statement: [{ Action: "execute-api:Invoke", Effect: effect, Resource: stageWildcardArn(methodArn) }],
    },
    ...(tenant && effect === "Allow"
      ? {
          usageIdentifierKey: tenant.apiKeyValue,
          context: { tenantId: tenant.tenantId, plan: tenant.plan, isolation: tenant.isolation, ...extra },
        }
      : {}),
  };
}

function bearerToken(event: APIGatewayRequestAuthorizerEvent): string | undefined {
  const header = event.headers?.Authorization ?? event.headers?.authorization;
  const match = header?.match(/^Bearer\s+(\S+)$/);
  return match?.[1];
}

export function createAuthorizer(deps: AuthorizerDeps) {
  return async (event: APIGatewayRequestAuthorizerEvent): Promise<APIGatewayAuthorizerResult> => {
    // 公開API：slugからテナントを特定する。ログインは不要
    if (event.path.startsWith(PUBLIC_PREFIX)) {
      const slug = event.pathParameters?.slug;
      const tenant = slug ? await deps.findTenantBySlug(slug) : undefined;
      if (!tenant || tenant.status !== "active") {
        // 拒否（403）にはせず、印を付けて通す。公開APIのLambdaが 404 を返す（仕様どおり）
        return {
          ...result("Allow", event.methodArn, "anonymous"),
          usageIdentifierKey: deps.unknownShopApiKey,
          context: { shopNotFound: "true", role: "anyone" },
        };
      }
      return result("Allow", event.methodArn, "anonymous", tenant, { role: "anyone" });
    }

    // テナントAPI：検証済みのIDトークンのクレームだけを信頼する（ADR-002）
    const token = bearerToken(event);
    if (!token) {
      throw new Error(UNAUTHORIZED);
    }

    let claims: IdTokenClaims;
    try {
      claims = await deps.verifyIdToken(token);
    } catch {
      throw new Error(UNAUTHORIZED);
    }

    const tenantId = claims["custom:tenant_id"];
    const role = claims["custom:role"];
    if (typeof tenantId !== "string" || (role !== "manager" && role !== "staff")) {
      throw new Error(UNAUTHORIZED);
    }

    const tenant = await deps.findTenantById(tenantId);
    if (!tenant) {
      throw new Error(UNAUTHORIZED);
    }
    if (tenant.status !== "active") {
      // 停止中のテナントはここで止める（403）
      return result("Deny", event.methodArn, claims.sub);
    }

    return result("Allow", event.methodArn, claims.sub, tenant, { role, userId: claims.sub });
  };
}
