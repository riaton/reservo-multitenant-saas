import { DynamoDBClient, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { type AdminDeps, createAdminRoutes } from "../src/handlers.js";
import { createAdminRouter } from "../src/http.js";
import type { TenantRegistryItem } from "../src/registry.js";

const ddb = mockClient(DynamoDBDocumentClient);
const TENANT = "01JDQ8K3ZB4X7M2N5P6R8S9T0V";
const NOW = new Date("2026-12-01T00:00:00.000Z");
const context = { awsRequestId: "req-1" } as Context;

function registryItem(overrides: Partial<TenantRegistryItem> = {}): TenantRegistryItem {
  return {
    PK: `TENANT#${TENANT}`,
    SK: "META",
    tenantId: TENANT,
    slug: "salon-a",
    name: "ヘアサロンA",
    plan: "standard",
    isolation: "pool",
    status: "active",
    timezone: "Asia/Tokyo",
    apiKeyId: "key-1",
    apiKeyValue: "secret-api-key-value",
    managerEmail: "owner@salon-a.example",
    version: 3,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...overrides,
  };
}

function event(init: {
  method: string;
  resource: string;
  tenantId?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
}): APIGatewayProxyEvent {
  return {
    httpMethod: init.method,
    resource: init.resource,
    pathParameters: init.tenantId ? { tenantId: init.tenantId } : null,
    queryStringParameters: init.query ?? null,
    headers: init.headers ?? {},
    body: init.body === undefined ? null : JSON.stringify(init.body),
    requestContext: {},
  } as unknown as APIGatewayProxyEvent;
}

const body = (res: APIGatewayProxyResult) => JSON.parse(res.body) as Record<string, unknown>;

let deps: AdminDeps & {
  startOnboarding: ReturnType<typeof vi.fn>;
  startDeletion: ReturnType<typeof vi.fn>;
  moveApiKey: ReturnType<typeof vi.fn>;
};
let handler: ReturnType<typeof createAdminRouter>;

beforeEach(() => {
  ddb.reset();
  deps = {
    db: DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" })),
    registryTable: "ReservoTenants",
    usagePlanId: (plan) => Promise.resolve(`up-${plan}`),
    startOnboarding: vi.fn().mockResolvedValue(undefined),
    startDeletion: vi.fn().mockResolvedValue(undefined),
    moveApiKey: vi.fn().mockResolvedValue(undefined),
    now: () => NOW,
  };
  handler = createAdminRouter(createAdminRoutes(deps));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("経路", () => {
  it("仕様（openapi.yaml）の管理APIと一致する", () => {
    const spec = parse(readFileSync(new URL("../../../api/openapi.yaml", import.meta.url), "utf8")) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const fromSpec = Object.entries(spec.paths)
      .filter(([path]) => path.startsWith("/admin"))
      .flatMap(([path, ops]) =>
        Object.keys(ops)
          .filter((m) => ["get", "post", "patch", "delete"].includes(m))
          .map((m) => `${m.toUpperCase()} ${path}`),
      )
      .sort();
    const implemented = createAdminRoutes(deps)
      .map((r) => `${r.method} ${r.resource}`)
      .sort();
    expect(implemented).toEqual(fromSpec);
  });
});

describe("POST /admin/tenants", () => {
  const create = (input: Record<string, unknown>) =>
    handler(event({ method: "POST", resource: "/admin/tenants", body: input }), context);
  const valid = {
    slug: "salon-b",
    name: "ヘアサロンB",
    plan: "standard",
    managerEmail: "owner@salon-b.example",
    managerName: "山田 花子",
  };

  it("台帳とslugのロックを同時に書き、オンボーディングを始めて 202 を返す", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    ddb.on(TransactWriteCommand).resolves({});

    const res = await create(valid);

    expect(res.statusCode).toBe(202);
    const tenant = body(res);
    expect(tenant).toMatchObject({ slug: "salon-b", plan: "standard", isolation: "pool", status: "provisioning", timezone: "Asia/Tokyo", version: 1 });
    expect(tenant.tenantId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(res.headers?.location).toBe(`/admin/tenants/${String(tenant.tenantId)}`);
    expect(tenant).not.toHaveProperty("managerEmail");

    const tx = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(tx.map((t) => String(t.Put?.Item?.PK))).toEqual([`TENANT#${String(tenant.tenantId)}`, "SLUG#salon-b"]);
    expect(tx.every((t) => t.Put?.ConditionExpression === "attribute_not_exists(PK)")).toBe(true);
    // ロック項目は slug 属性を持たない（BySlug の索引に載せない）
    expect(tx[1]?.Put?.Item).not.toHaveProperty("slug");

    expect(deps.startOnboarding).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: tenant.tenantId, slug: "salon-b", usagePlanId: "up-standard", managerName: "山田 花子" }),
    );
  });

  it("Enterprise は 409 plan-not-available", async () => {
    const res = await create({ ...valid, plan: "enterprise" });
    expect(res.statusCode).toBe(409);
    expect(body(res).type).toBe("https://docs.reservo.app/problems/plan-not-available");
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("索引にあるslugは 409 slug-taken", async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ tenantId: TENANT }] });
    const res = await create(valid);
    expect(res.statusCode).toBe(409);
    expect(body(res).type).toBe("https://docs.reservo.app/problems/slug-taken");
  });

  it("同時作成でロックが取れなければ 409 slug-taken", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    ddb.on(TransactWriteCommand).rejects(new TransactionCanceledException({ message: "cancelled", $metadata: {} }));
    const res = await create(valid);
    expect(res.statusCode).toBe(409);
    expect(body(res).type).toBe("https://docs.reservo.app/problems/slug-taken");
    expect(deps.startOnboarding).not.toHaveBeenCalled();
  });

  it("オンボーディングを開始できなければ failed にして 500", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(UpdateCommand).resolves({});
    deps.startOnboarding.mockRejectedValue(new Error("boom"));

    const res = await create(valid);

    expect(res.statusCode).toBe(500);
    expect(ddb.commandCalls(UpdateCommand)[0]?.args[0].input.ExpressionAttributeValues?.[":status"]).toBe("failed");
  });

  it.each([
    ["大文字のslug", { slug: "Salon-B" }],
    ["末尾がハイフン", { slug: "salon-" }],
    ["短すぎるslug", { slug: "ab" }],
    ["存在しないタイムゾーン", { timezone: "Mars/Olympus" }],
    ["メールの形式", { managerEmail: "not-an-email" }],
    ["余分な項目", { tenantId: TENANT }],
  ])("%s は 400", async (_, override) => {
    const res = await create({ ...valid, ...override });
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /admin/tenants", () => {
  it("台帳の項目だけを返し、秘密の値は返さない", async () => {
    ddb.on(ScanCommand).resolves({ Items: [registryItem()], LastEvaluatedKey: { PK: `TENANT#${TENANT}`, SK: "META" } });

    const res = await handler(event({ method: "GET", resource: "/admin/tenants", query: { status: "active" } }), context);

    expect(res.statusCode).toBe(200);
    const list = body(res) as { items: Record<string, unknown>[]; nextCursor?: string };
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).not.toHaveProperty("apiKeyValue");
    expect(list.items[0]).not.toHaveProperty("managerEmail");
    expect(list.nextCursor).toBeTypeOf("string");
    const input = ddb.commandCalls(ScanCommand)[0]?.args[0].input;
    expect(input?.FilterExpression).toContain("begins_with(PK, :prefix)");
    expect(input?.ExpressionAttributeValues).toMatchObject({ ":prefix": "TENANT#", ":status": "active" });
  });

  it("壊れたカーソルは 400", async () => {
    const res = await handler(event({ method: "GET", resource: "/admin/tenants", query: { cursor: "xxx" } }), context);
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /admin/tenants/{tenantId}", () => {
  it("ETag 付きで返す", async () => {
    ddb.on(GetCommand).resolves({ Item: registryItem() });
    const res = await handler(event({ method: "GET", resource: "/admin/tenants/{tenantId}", tenantId: TENANT }), context);
    expect(res.statusCode).toBe(200);
    expect(res.headers?.etag).toBe('"v3"');
  });

  it("無いテナントは 404", async () => {
    ddb.on(GetCommand).resolves({});
    const res = await handler(event({ method: "GET", resource: "/admin/tenants/{tenantId}", tenantId: TENANT }), context);
    expect(res.statusCode).toBe(404);
  });

  it("ULIDでないIDは 400", async () => {
    const res = await handler(event({ method: "GET", resource: "/admin/tenants/{tenantId}", tenantId: "../x" }), context);
    expect(res.statusCode).toBe(400);
  });
});

describe("PATCH /admin/tenants/{tenantId}", () => {
  const patch = (input: unknown, ifMatch: string | null = '"v3"') =>
    handler(
      event({
        method: "PATCH",
        resource: "/admin/tenants/{tenantId}",
        tenantId: TENANT,
        headers: ifMatch ? { "If-Match": ifMatch } : {},
        body: input,
      }),
      context,
    );

  it("停止できる", async () => {
    ddb.on(GetCommand).resolves({ Item: registryItem() });
    ddb.on(UpdateCommand).resolves({ Attributes: registryItem({ status: "suspended", version: 4 }) });

    const res = await patch({ status: "suspended" });

    expect(res.statusCode).toBe(200);
    expect(body(res).status).toBe("suspended");
    expect(res.headers?.etag).toBe('"v4"');
    expect(deps.moveApiKey).not.toHaveBeenCalled();
  });

  it("プランを変えると、APIキーを使用量プランの間で付け替える", async () => {
    ddb.on(GetCommand).resolves({ Item: registryItem() });
    ddb.on(UpdateCommand).resolves({ Attributes: registryItem({ plan: "free", version: 4 }) });

    const res = await patch({ plan: "free" });

    expect(res.statusCode).toBe(200);
    expect(deps.moveApiKey).toHaveBeenCalledWith("key-1", "up-standard", "up-free");
  });

  it("付け替えに失敗したら台帳のプランを戻す", async () => {
    ddb.on(GetCommand).resolves({ Item: registryItem() });
    ddb.on(UpdateCommand).resolves({ Attributes: registryItem({ plan: "free", version: 4 }) });
    deps.moveApiKey.mockRejectedValue(new Error("boom"));

    const res = await patch({ plan: "free" });

    expect(res.statusCode).toBe(500);
    const rollback = ddb.commandCalls(UpdateCommand)[1]?.args[0].input;
    expect(rollback?.ExpressionAttributeValues?.[":plan"]).toBe("standard");
  });

  it("Enterprise への変更は 409 plan-change-unsupported", async () => {
    ddb.on(GetCommand).resolves({ Item: registryItem() });
    const res = await patch({ plan: "enterprise" });
    expect(res.statusCode).toBe(409);
    expect(body(res).type).toBe("https://docs.reservo.app/problems/plan-change-unsupported");
  });

  it("版が違えば 412、If-Match が無ければ 428", async () => {
    ddb.on(GetCommand).resolves({ Item: registryItem() });
    expect((await patch({ status: "suspended" }, '"v2"')).statusCode).toBe(412);
    expect((await patch({ status: "suspended" }, null)).statusCode).toBe(428);
  });

  it("作成中のテナントは 409 invalid-state", async () => {
    ddb.on(GetCommand).resolves({ Item: registryItem({ status: "provisioning" }) });
    const res = await patch({ status: "active" });
    expect(res.statusCode).toBe(409);
    expect(body(res).type).toBe("https://docs.reservo.app/problems/invalid-state");
  });

  it("空の変更は 400", async () => {
    expect((await patch({})).statusCode).toBe(400);
  });
});

describe("DELETE /admin/tenants/{tenantId}", () => {
  const del = (status: TenantRegistryItem["status"] = "active") => {
    ddb.on(GetCommand).resolves({ Item: registryItem({ status }) });
    ddb.on(UpdateCommand).resolves({ Attributes: registryItem({ status: "deleting", version: 4 }) });
    return handler(
      event({ method: "DELETE", resource: "/admin/tenants/{tenantId}", tenantId: TENANT, headers: { "if-match": '"v3"' } }),
      context,
    );
  };

  it("deleting にして削除処理を非同期で始める", async () => {
    const res = await del();
    expect(res.statusCode).toBe(202);
    expect(body(res).status).toBe("deleting");
    expect(deps.startDeletion).toHaveBeenCalledWith(TENANT);
    expect(ddb.commandCalls(UpdateCommand)[0]?.args[0].input.ConditionExpression).toBe("#version = :expected");
  });

  it("削除済みのテナントは 409", async () => {
    const res = await del("deleted");
    expect(res.statusCode).toBe(409);
    expect(deps.startDeletion).not.toHaveBeenCalled();
  });
});
