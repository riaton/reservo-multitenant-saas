import type { APIGatewayRequestAuthorizerEvent } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import type { AuthorizerDeps, TenantRecord } from "../src/authorizer.js";
import { createAuthorizer } from "../src/authorizer.js";

const TENANT_A = "01JDQ8K3ZB4X7M2N5P6R8S9T0V";
const METHOD_ARN = "arn:aws:execute-api:ap-northeast-1:123456789012:abc123/prod/GET/v1/tenant";
const STAGE_ARN = "arn:aws:execute-api:ap-northeast-1:123456789012:abc123/prod/*";

const salonA: TenantRecord = {
  tenantId: TENANT_A,
  slug: "salon-a",
  plan: "standard",
  isolation: "pool",
  status: "active",
  apiKeyValue: "key-salon-a",
};

function deps(overrides: Partial<AuthorizerDeps> = {}): AuthorizerDeps {
  return {
    verifyIdToken: vi.fn(async () => ({ sub: "user-1", "custom:tenant_id": TENANT_A, "custom:role": "manager" })),
    findTenantById: vi.fn(async (id: string) => (id === TENANT_A ? salonA : undefined)),
    findTenantBySlug: vi.fn(async (slug: string) => (slug === "salon-a" ? salonA : undefined)),
    unknownShopApiKey: "key-unknown-shop",
    ...overrides,
  };
}

function tenantApiEvent(authorization?: string): APIGatewayRequestAuthorizerEvent {
  return {
    type: "REQUEST",
    methodArn: METHOD_ARN,
    path: "/v1/tenant",
    headers: authorization ? { Authorization: authorization } : {},
    pathParameters: null,
  } as unknown as APIGatewayRequestAuthorizerEvent;
}

function publicEvent(slug: string): APIGatewayRequestAuthorizerEvent {
  return {
    type: "REQUEST",
    methodArn: METHOD_ARN,
    path: `/public/${slug}/slots`,
    headers: {},
    pathParameters: { slug },
  } as unknown as APIGatewayRequestAuthorizerEvent;
}

describe("テナントAPI", () => {
  it("検証済みのクレームからテナントを特定し、context とAPIキーを返す", async () => {
    const result = await createAuthorizer(deps())(tenantApiEvent("Bearer valid.jwt.token"));

    expect(result.policyDocument.Statement[0]).toMatchObject({ Effect: "Allow", Resource: STAGE_ARN });
    expect(result.context).toEqual({
      tenantId: TENANT_A,
      role: "manager",
      plan: "standard",
      isolation: "pool",
      userId: "user-1",
    });
    expect(result.usageIdentifierKey).toBe("key-salon-a");
  });

  it.each([
    ["Authorization ヘッダーが無い", undefined],
    ["Bearer 形式でない", "Basic abc"],
  ])("%s場合は 401", async (_, header) => {
    await expect(createAuthorizer(deps())(tenantApiEvent(header))).rejects.toThrow("Unauthorized");
  });

  it("トークンの検証に失敗したら 401", async () => {
    const d = deps({ verifyIdToken: vi.fn(async () => Promise.reject(new Error("expired"))) });
    await expect(createAuthorizer(d)(tenantApiEvent("Bearer bad"))).rejects.toThrow("Unauthorized");
  });

  it.each([
    ["tenant_id クレームが無い", { sub: "u", "custom:role": "manager" }],
    ["role クレームが想定外", { sub: "u", "custom:tenant_id": TENANT_A, "custom:role": "admin" }],
  ])("%s場合は 401", async (_, claims) => {
    const d = deps({ verifyIdToken: vi.fn(async () => claims) });
    await expect(createAuthorizer(d)(tenantApiEvent("Bearer t"))).rejects.toThrow("Unauthorized");
  });

  it("台帳に無いテナントのトークンは 401", async () => {
    const d = deps({
      verifyIdToken: vi.fn(async () => ({ sub: "u", "custom:tenant_id": "01JDQ9M7AC5Y8N3P6Q7S9T0V1W", "custom:role": "staff" })),
    });
    await expect(createAuthorizer(d)(tenantApiEvent("Bearer t"))).rejects.toThrow("Unauthorized");
  });

  it("停止中のテナントは Deny（403）で、context もAPIキーも返さない", async () => {
    const d = deps({ findTenantById: vi.fn(async () => ({ ...salonA, status: "suspended" as const })) });
    const result = await createAuthorizer(d)(tenantApiEvent("Bearer t"));

    expect(result.policyDocument.Statement[0]).toMatchObject({ Effect: "Deny" });
    expect(result.context).toBeUndefined();
    expect(result.usageIdentifierKey).toBeUndefined();
  });
});

describe("公開API", () => {
  it("slugからテナントを特定し、role を anyone にする。JWTは見ない", async () => {
    const d = deps();
    const result = await createAuthorizer(d)(publicEvent("salon-a"));

    expect(result.policyDocument.Statement[0]).toMatchObject({ Effect: "Allow" });
    expect(result.context).toMatchObject({ tenantId: TENANT_A, role: "anyone" });
    expect(result.context).not.toHaveProperty("userId");
    expect(d.verifyIdToken).not.toHaveBeenCalled();
  });

  it.each([
    ["存在しない", deps()],
    ["停止中の", deps({ findTenantBySlug: vi.fn(async () => ({ ...salonA, status: "suspended" as const })) })],
  ])("%s店舗のslugは、拒否せず shopNotFound の印と専用のAPIキーを返す（Lambdaが404を返す）", async (_, d) => {
    const result = await createAuthorizer(d)(publicEvent("no-such-shop"));
    expect(result.policyDocument.Statement[0]).toMatchObject({ Effect: "Allow" });
    expect(result.context).toEqual({ shopNotFound: "true", role: "anyone" });
    expect(result.context).not.toHaveProperty("tenantId");
    expect(result.usageIdentifierKey).toBe("key-unknown-shop");
  });
});
