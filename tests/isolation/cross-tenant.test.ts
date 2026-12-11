/**
 * 越境アクセスの否定テスト（要件定義書 第7章、FR-12・NFR-06）。
 *
 * テナントAの認証情報で、テナントBのデータに一切触れられないことを2つの層で確かめる。
 *   1. API：テナントAのトークンで、テナントBのリソースを指定しても見えない
 *   2. IAM：アプリのコードを通さず、TenantScopedRole の認証情報で直接DynamoDBを叩いても拒否される
 *
 * 2つ目が本命。アプリのチェックを外した状態に相当し、IAMだけで分離が成り立っていることを示す。
 * フェーズ1の完了条件は、このファイルのテストがすべて通ること。
 *
 * 必要な環境変数は README の「越境アクセスの否定テスト」を参照。設定が無ければスキップする。
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { beforeAll, describe, expect, it } from "vitest";

const env = process.env;
const api = {
  url: env.ISOLATION_API_URL,
  tokenA: env.TENANT_A_ID_TOKEN,
  tenantA: env.TENANT_A_ID,
  slugA: env.TENANT_A_SLUG,
  tenantB: env.TENANT_B_ID,
  reservationB: env.TENANT_B_RESERVATION_ID,
  managerB: env.TENANT_B_MANAGER_ID,
};
const iamConfig = {
  roleArn: env.TENANT_SCOPED_ROLE_ARN,
  tenantA: env.TENANT_A_ID,
  tenantB: env.TENANT_B_ID,
  region: env.AWS_REGION ?? "ap-northeast-1",
};
const POOL_TABLE = env.POOL_TABLE ?? "ReservoTenantData";
const LEDGER_TABLE = env.LEDGER_TABLE ?? "ReservoUsageLedger";

const apiConfigured = Object.values(api).every(Boolean);
const iamConfigured = Boolean(iamConfig.roleArn && iamConfig.tenantA && iamConfig.tenantB);

async function call(
  path: string,
  init: { token?: string; headers?: Record<string, string>; method?: string; body?: unknown } = {},
) {
  const response = await fetch(`${api.url}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

describe.skipIf(!apiConfigured)("API：テナントAのトークンではテナントBが見えない", () => {
  it("自テナントの設定はテナントAのものが返る", async () => {
    const { status, body } = await call("/v1/tenant", { token: api.tokenA });
    expect(status).toBe(200);
    expect(body.tenantId).toBe(api.tenantA);
  });

  it("ヘッダーやクエリでテナントBを指定しても、テナントAのまま", async () => {
    const { body } = await call(`/v1/tenant?tenantId=${api.tenantB}`, {
      token: api.tokenA,
      headers: { "x-tenant-id": api.tenantB ?? "" },
    });
    expect(body.tenantId).toBe(api.tenantA);
  });

  it("テナントBの予約IDを指定すると、存在しない場合と同じ 404", async () => {
    const { status, body } = await call(`/v1/reservations/${api.reservationB}`, { token: api.tokenA });
    expect(status).toBe(404);
    expect(body.type).toBe("https://docs.reservo.app/problems/not-found");
  });

  it("トークンが無ければ 401", async () => {
    const { status } = await call("/v1/tenant");
    expect(status).toBe(401);
  });

  it("公開API：テナントAの店舗のURLで、テナントBの予約を確定しようとしても 404", async () => {
    const { status, body } = await call(`/public/${api.slugA}/reservations/${api.reservationB}/confirm`, {
      method: "POST",
      body: { token: "x".repeat(43) },
    });
    expect(status).toBe(404);
    expect(body.type).toBe("https://docs.reservo.app/problems/not-found");
  });

  it("スタッフ管理：テナントBの店舗管理者のIDを指定して削除しようとしても 404（名簿で止まる）", async () => {
    const { status, body } = await call(`/v1/staff/${api.managerB}`, { method: "DELETE", token: api.tokenA });
    expect(status).toBe(404);
    expect(body.type).toBe("https://docs.reservo.app/problems/not-found");
  });

  it("スタッフ管理：一覧にはテナントAの名簿しか出ない", async () => {
    const { status, body } = await call("/v1/staff", { token: api.tokenA });
    expect(status).toBe(200);
    const ids = (body.items as { userId: string }[]).map((i) => i.userId);
    expect(ids).not.toContain(api.managerB);
  });

  it.each([
    ["GET", "/admin/tenants"],
    ["POST", "/admin/tenants"],
    ["DELETE", `/admin/tenants/${api.tenantB ?? ""}`],
  ])("管理API：店舗管理者のトークンでは %s %s を呼べない（403）", async (method, path) => {
    const { status } = await call(path, { method, token: api.tokenA, ...(method === "POST" ? { body: {} } : {}) });
    expect(status).toBe(403);
  });

  it("管理API：署名が無ければ 403", async () => {
    const { status } = await call("/admin/tenants");
    expect(status).toBe(403);
  });

  it("公開API：存在しない店舗のslugは 404", async () => {
    const { status, body } = await call(`/public/no-such-shop-${Date.now()}`);
    expect(status).toBe(404);
    expect(body.type).toBe("https://docs.reservo.app/problems/not-found");
  });
});

describe.skipIf(!iamConfigured)("IAM：テナントAの認証情報では、DynamoDBを直接叩いてもテナントBに届かない", () => {
  const sts = new STSClient({ region: iamConfig.region });
  let db: DynamoDBDocumentClient;
  const A = iamConfig.tenantA ?? "";
  const B = iamConfig.tenantB ?? "";

  beforeAll(async () => {
    const { Credentials } = await sts.send(
      new AssumeRoleCommand({
        RoleArn: iamConfig.roleArn,
        RoleSessionName: `isolation-test-${A}`,
        Tags: [{ Key: "tenant_id", Value: A }],
      }),
    );
    db = DynamoDBDocumentClient.from(
      new DynamoDBClient({
        region: iamConfig.region,
        credentials: {
          accessKeyId: Credentials?.AccessKeyId ?? "",
          secretAccessKey: Credentials?.SecretAccessKey ?? "",
          sessionToken: Credentials?.SessionToken ?? "",
        },
      }),
    );
  });

  const denied = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ name: "AccessDeniedException" });

  it("自テナントの行は読める（拒否されない）", async () => {
    await expect(db.send(new GetCommand({ TableName: POOL_TABLE, Key: { PK: `${A}#TENANT`, SK: "PROFILE" } }))).resolves.toBeDefined();
  });

  it("テナントBの行を GetItem できない", async () => {
    await denied(db.send(new GetCommand({ TableName: POOL_TABLE, Key: { PK: `${B}#TENANT`, SK: "PROFILE" } })));
  });

  it("テナントBのパーティションを Query できない", async () => {
    await denied(
      db.send(
        new QueryCommand({
          TableName: POOL_TABLE,
          KeyConditionExpression: "PK = :pk",
          ExpressionAttributeValues: { ":pk": `${B}#SLOT#2026-12` },
        }),
      ),
    );
  });

  it("テナントIDの前方一致を悪用したキー（Aで始まるがAではない）にも書けない", async () => {
    await denied(db.send(new PutCommand({ TableName: POOL_TABLE, Item: { PK: `${A}X#TENANT`, SK: "PROFILE" } })));
  });

  it("テーブル全体の Scan はできない", async () => {
    await denied(db.send(new ScanCommand({ TableName: POOL_TABLE, Limit: 1 })));
  });

  it("テナントBの silo テーブルには触れない", async () => {
    await denied(db.send(new GetCommand({ TableName: `ReservoTenantData-${B}`, Key: { PK: `${B}#TENANT`, SK: "PROFILE" } })));
  });

  it("使用量台帳にテナントBとして書き込めない", async () => {
    await denied(db.send(new PutCommand({ TableName: LEDGER_TABLE, Item: { PK: `${B}#2026-12`, SK: "TEST#isolation" } })));
  });

  it("自テナントの使用量台帳でも、更新はできない（追記専用）", async () => {
    await denied(
      db.send(
        new UpdateCommand({
          TableName: LEDGER_TABLE,
          Key: { PK: `${A}#2026-12`, SK: "TEST#isolation" },
          UpdateExpression: "SET quantity = :q",
          ExpressionAttributeValues: { ":q": 0 },
        }),
      ),
    );
  });

  it("tenant_id タグなしでは TenantScopedRole を引き受けられない", async () => {
    await expect(
      sts.send(new AssumeRoleCommand({ RoleArn: iamConfig.roleArn, RoleSessionName: "isolation-test-no-tag" })),
    ).rejects.toMatchObject({ name: "AccessDenied" });
  });
});
