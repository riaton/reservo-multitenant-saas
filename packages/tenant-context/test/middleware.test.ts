import type { APIGatewayProxyEvent, Context } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import type { ScopedCredentialsProvider, TenantScope } from "../src/index.js";
import { tableNameFor, tenantContextFromAuthorizer, TenantContextError, withTenantContext } from "../src/index.js";

const TENANT_A = "01JDQ8K3ZB4X7M2N5P6R8S9T0V";
const TENANT_B = "01JDQ9M7AC5Y8N3P6Q7S9T0V1W";
const TABLES = { pool: "ReservoTenantData", siloPrefix: "ReservoTenantData-", ledger: "ReservoUsageLedger" };

function event(authorizer: Record<string, unknown> | null, overrides: Partial<APIGatewayProxyEvent> = {}) {
  return {
    requestContext: { authorizer },
    headers: {},
    pathParameters: null,
    queryStringParameters: null,
    body: null,
    ...overrides,
  } as unknown as APIGatewayProxyEvent;
}

const validAuthorizer = { tenantId: TENANT_A, role: "staff", plan: "standard", isolation: "pool", userId: "u-1" };

describe("tenantContextFromAuthorizer", () => {
  it("authorizer の context からテナント情報を取り出す", () => {
    expect(tenantContextFromAuthorizer(event(validAuthorizer))).toEqual({
      tenantId: TENANT_A,
      role: "staff",
      plan: "standard",
      isolation: "pool",
      userId: "u-1",
    });
  });

  it.each([
    ["authorizer が無い", null],
    ["tenantId が無い", { ...validAuthorizer, tenantId: undefined }],
    ["tenantId がULIDでない", { ...validAuthorizer, tenantId: "salon-a" }],
    ["role が不正", { ...validAuthorizer, role: "admin" }],
    ["plan が不正", { ...validAuthorizer, plan: "gold" }],
    ["isolation が不正", { ...validAuthorizer, isolation: "bridge" }],
  ])("%s場合は TenantContextError", (_, authorizer) => {
    expect(() => tenantContextFromAuthorizer(event(authorizer))).toThrow(TenantContextError);
  });
});

describe("tableNameFor", () => {
  it("pool は共有テーブル、silo はテナント専用テーブル", () => {
    const pool = tenantContextFromAuthorizer(event(validAuthorizer));
    const silo = tenantContextFromAuthorizer(event({ ...validAuthorizer, plan: "enterprise", isolation: "silo" }));
    expect(tableNameFor(pool, TABLES)).toBe("ReservoTenantData");
    expect(tableNameFor(silo, TABLES)).toBe(`ReservoTenantData-${TENANT_A}`);
  });
});

describe("withTenantContext", () => {
  function setup() {
    const getCredentials = vi.fn(async (tenantId: string) => ({
      accessKeyId: `AKIA-${tenantId}`,
      secretAccessKey: "secret",
      sessionToken: "token",
    }));
    const credentials = { getCredentials } as unknown as ScopedCredentialsProvider;
    const handler = vi.fn(async (_event: APIGatewayProxyEvent, scope: TenantScope) => ({
      statusCode: 200,
      body: scope.tenant.tenantId,
    }));
    const wrapped = withTenantContext(handler, { credentials, tables: TABLES, region: "ap-northeast-1" });
    return { getCredentials, handler, wrapped };
  }

  it("オーソライザーのテナントで認証情報を取り、業務ハンドラーにクライアントを渡す", async () => {
    const { getCredentials, handler, wrapped } = setup();
    const result = await wrapped(event(validAuthorizer), {} as Context);

    expect(result.statusCode).toBe(200);
    expect(getCredentials).toHaveBeenCalledWith(TENANT_A);
    const scope = handler.mock.calls[0]?.[1];
    expect(scope?.table).toBe("ReservoTenantData");
    expect(scope?.ledgerTable).toBe("ReservoUsageLedger");
    expect(scope?.db).toBeDefined();
  });

  it("パス、クエリ、ヘッダー、ボディに別のテナントIDがあっても無視する", async () => {
    const { getCredentials, wrapped } = setup();
    await wrapped(
      event(validAuthorizer, {
        pathParameters: { tenantId: TENANT_B },
        queryStringParameters: { tenantId: TENANT_B },
        headers: { "x-tenant-id": TENANT_B },
        body: JSON.stringify({ tenantId: TENANT_B }),
      }),
      {} as Context,
    );

    expect(getCredentials).toHaveBeenCalledTimes(1);
    expect(getCredentials).toHaveBeenCalledWith(TENANT_A);
  });

  it("オーソライザーの context が無ければ 403 を返し、認証情報も業務ハンドラーも呼ばない", async () => {
    const { getCredentials, handler, wrapped } = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await wrapped(event(null), {} as Context);

    expect(result.statusCode).toBe(403);
    expect(result.headers?.["content-type"]).toBe("application/problem+json");
    expect(getCredentials).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});
