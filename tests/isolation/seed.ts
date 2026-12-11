/**
 * 越境アクセスの否定テストに使うテナントA・Bを用意し、テストの環境変数を出力する。
 *
 * - 何度実行しても同じテナントを使う（slug で探し、無ければ作る）
 * - テナントAの店舗管理者のパスワードは毎回作り直し、新しいIDトークンを取る
 * - 新しく作ったAPIキーが有効になるまで（APIが200を返すまで）待ってから終わる
 * - GitHub Actions では $GITHUB_ENV に書き、トークンはログに出ないようマスクする
 * - 手元では `eval "$(pnpm --silent seed:isolation)"` で環境変数に読み込める
 *
 * 必要な権限は infra/lib/github-oidc-stack.ts の IsolationTestRole を参照。
 */
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { APIGatewayClient, CreateApiKeyCommand, CreateUsagePlanKeyCommand } from "@aws-sdk/client-api-gateway";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import {
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminInitiateAuthCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  UserNotFoundException,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";

const stage = process.env.STAGE ?? "dev";
const region = process.env.AWS_REGION ?? "ap-northeast-1";
const REGISTRY_TABLE = "ReservoTenants";
const POOL_TABLE = "ReservoTenantData";

const cfn = new CloudFormationClient({ region });
const apigw = new APIGatewayClient({ region });
const cognito = new CognitoIdentityProviderClient({ region });
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } });

const log = (message: string) => process.stderr.write(`${message}\n`);

// --- ULID（外部ライブラリを使わない最小実装） ---------------------------------
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulid(now = Date.now()): string {
  let time = "";
  for (let i = 0, t = now; i < 10; i++, t = Math.floor(t / 32)) time = (CROCKFORD[t % 32] ?? "0") + time;
  const random = [...randomBytes(16)].map((b) => CROCKFORD[b % 32]).join("");
  return time + random;
}

// --- スタックの出力 -----------------------------------------------------------
async function stackOutputs(stackName: string): Promise<Record<string, string>> {
  const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stackName }));
  const outputs = Stacks?.[0]?.Outputs ?? [];
  return Object.fromEntries(outputs.map((o) => [o.OutputKey ?? "", o.OutputValue ?? ""]));
}

function required(outputs: Record<string, string>, key: string): string {
  const value = outputs[key];
  if (!value) throw new Error(`スタックの出力 ${key} がありません。先に cdk deploy してください`);
  return value;
}

// --- テナント ----------------------------------------------------------------
interface SeedTenant {
  readonly tenantId: string;
  readonly slug: string;
}

async function ensureTenant(slug: string, name: string, usagePlanId: string): Promise<SeedTenant> {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: REGISTRY_TABLE,
      IndexName: "BySlug",
      KeyConditionExpression: "slug = :slug",
      ExpressionAttributeValues: { ":slug": slug },
      Limit: 1,
    }),
  );
  const existing = Items?.[0] as { tenantId: string } | undefined;
  const now = new Date().toISOString();
  let tenantId: string;

  if (existing) {
    tenantId = existing.tenantId;
    log(`テナント ${slug} は作成済み（${tenantId}）`);
  } else {
    tenantId = ulid();
    // タグは付けない（タグ付けには apigateway:PUT が別に必要になるため）。用途はテナント台帳の purpose で分かる
    const apiKey = await apigw.send(new CreateApiKeyCommand({ name: `reservo-${stage}-${slug}`, enabled: true }));
    if (!apiKey.id || !apiKey.value) throw new Error("APIキーを作成できませんでした");
    await apigw.send(new CreateUsagePlanKeyCommand({ usagePlanId, keyId: apiKey.id, keyType: "API_KEY" }));

    await db.send(
      new PutCommand({
        TableName: REGISTRY_TABLE,
        Item: {
          PK: `TENANT#${tenantId}`,
          SK: "META",
          tenantId,
          slug,
          name,
          plan: "standard",
          isolation: "pool",
          status: "active",
          timezone: "Asia/Tokyo",
          apiKeyId: apiKey.id,
          apiKeyValue: apiKey.value,
          purpose: "isolation-test",
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
    log(`テナント ${slug} を作成（${tenantId}）`);
  }

  // slug のロック（管理APIが同じ slug のテナントを作らないようにする）。毎回書き直してよい
  await db.send(new PutCommand({ TableName: REGISTRY_TABLE, Item: { PK: `SLUG#${slug}`, SK: "META", tenantId } }));

  // テナントの設定（AP1）。毎回書き直してよい
  await db.send(
    new PutCommand({
      TableName: POOL_TABLE,
      Item: {
        PK: `${tenantId}#TENANT`,
        SK: "PROFILE",
        tenantId,
        slug,
        name,
        plan: "standard",
        timezone: "Asia/Tokyo",
        contactEmail: `${slug}@reservo.invalid`,
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    }),
  );
  return { tenantId, slug };
}

/** テナントBの予約（AP5）。IDはテナントIDと同じ値にして、何度実行しても同じ予約になるようにする */
async function ensureReservation(tenant: SeedTenant): Promise<string> {
  const reservationId = tenant.tenantId;
  await db.send(
    new PutCommand({
      TableName: POOL_TABLE,
      Item: {
        PK: `${tenant.tenantId}#RES#${reservationId}`,
        SK: "META",
        GSI1PK: `${tenant.tenantId}#RESDATE#2026-12-05`,
        GSI1SK: `14:00#${reservationId}`,
        reservationId,
        status: "confirmed",
        startAt: "2026-12-05T14:00:00+09:00",
        endAt: "2026-12-05T15:00:00+09:00",
        customer: { name: "否定テスト", email: "isolation-b-customer@reservo.invalid" },
        version: 1,
      },
    }),
  );
  return reservationId;
}

// --- 店舗管理者とIDトークン ------------------------------------------------------
/** 店舗管理者を用意し、名簿（ADR-007）にも載せる。ユーザーID（sub）を返す */
async function ensureManager(tenant: SeedTenant, userPoolId: string): Promise<{ email: string; userId: string }> {
  const email = `${tenant.slug}-manager@reservo.invalid`;

  try {
    await cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: email }));
  } catch (error) {
    if (!(error instanceof UserNotFoundException)) throw error;
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: userPoolId,
        Username: email,
        MessageAction: "SUPPRESS",
        UserAttributes: [
          { Name: "email", Value: email },
          { Name: "email_verified", Value: "true" },
          { Name: "custom:tenant_id", Value: tenant.tenantId },
          { Name: "custom:role", Value: "manager" },
        ],
      }),
    );
    log(`店舗管理者 ${email} を作成`);
  }
  const { Username: userId } = await cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: email }));
  if (!userId) throw new Error("店舗管理者のユーザーIDを取得できませんでした");

  // 名簿と店舗管理者の人数。毎回書き直してよい
  await db.send(
    new PutCommand({
      TableName: POOL_TABLE,
      Item: {
        PK: `${tenant.tenantId}#TENANT`,
        SK: `STAFF#${userId}`,
        userId,
        email,
        displayName: `${tenant.slug} 店舗管理者`,
        role: "manager",
        status: "active",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    }),
  );
  await db.send(
    new PutCommand({ TableName: POOL_TABLE, Item: { PK: `${tenant.tenantId}#TENANT`, SK: "STAFFCOUNT", managers: 1 } }),
  );
  return { email, userId };
}

async function idTokenForManager(email: string, userPoolId: string, clientId: string): Promise<string> {
  // パスワードは保存せず、毎回作り直す
  const password = `${randomBytes(24).toString("base64url")}Aa1!`;
  await cognito.send(
    new AdminSetUserPasswordCommand({ UserPoolId: userPoolId, Username: email, Password: password, Permanent: true }),
  );
  const { AuthenticationResult } = await cognito.send(
    new AdminInitiateAuthCommand({
      UserPoolId: userPoolId,
      ClientId: clientId,
      AuthFlow: "ADMIN_USER_PASSWORD_AUTH",
      AuthParameters: { USERNAME: email, PASSWORD: password },
    }),
  );
  if (!AuthenticationResult?.IdToken) throw new Error("IDトークンを取得できませんでした");
  return AuthenticationResult.IdToken;
}

// --- APIが使えるようになるまで待つ ------------------------------------------------
/**
 * API Gateway では、作ったばかりのAPIキーと使用量プランの紐付けが効くまでに時間がかかり、
 * その間のリクエストは 403 になる。テストが不安定にならないよう、200 が返るまで待つ
 */
async function waitUntilApiAccepts(apiUrl: string, idToken: string, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  for (let attempt = 1; Date.now() < deadline; attempt++) {
    const response = await fetch(`${apiUrl}/v1/tenant`, { headers: { Authorization: `Bearer ${idToken}` } });
    lastStatus = response.status;
    if (response.ok) {
      log(`APIが応答しました（${attempt}回目）`);
      return;
    }
    log(`APIの準備を待っています（${attempt}回目、HTTP ${lastStatus}）`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  throw new Error(`APIが ${timeoutMs / 1000} 秒以内に使えるようになりませんでした（最後の応答：HTTP ${lastStatus}）`);
}

// --- 出力 ---------------------------------------------------------------------
function emit(vars: Record<string, string>, secrets: string[]) {
  const githubEnv = process.env.GITHUB_ENV;
  if (githubEnv) {
    for (const key of secrets) process.stdout.write(`::add-mask::${vars[key]}\n`);
    appendFileSync(githubEnv, Object.entries(vars).map(([k, v]) => `${k}=${v}\n`).join(""));
    log(`否定テストの環境変数を $GITHUB_ENV に書き込みました（${Object.keys(vars).join(", ")}）`);
    return;
  }
  for (const [key, value] of Object.entries(vars)) process.stdout.write(`export ${key}='${value}'\n`);
}

async function main() {
  const outputs = await stackOutputs(`Reservo-${stage}-Api`);
  const usagePlanId = required(outputs, "StandardUsagePlanId");

  const tenantA = await ensureTenant("isolation-a", "否定テスト用テナントA", usagePlanId);
  const tenantB = await ensureTenant("isolation-b", "否定テスト用テナントB", usagePlanId);
  const reservationB = await ensureReservation(tenantB);
  const userPoolId = required(outputs, "UserPoolId");
  const managerA = await ensureManager(tenantA, userPoolId);
  const managerB = await ensureManager(tenantB, userPoolId);
  const tokenA = await idTokenForManager(managerA.email, userPoolId, required(outputs, "UserPoolClientId"));
  const apiUrl = required(outputs, "ApiUrl").replace(/\/$/, "");
  await waitUntilApiAccepts(apiUrl, tokenA);

  emit(
    {
      ISOLATION_API_URL: apiUrl,
      TENANT_SCOPED_ROLE_ARN: required(outputs, "TenantScopedRoleArn"),
      TENANT_A_ID: tenantA.tenantId,
      TENANT_A_SLUG: tenantA.slug,
      TENANT_B_ID: tenantB.tenantId,
      TENANT_B_RESERVATION_ID: reservationB,
      TENANT_B_MANAGER_ID: managerB.userId,
      TENANT_A_ID_TOKEN: tokenA,
    },
    ["TENANT_A_ID_TOKEN"],
  );
}

main().catch((error: unknown) => {
  log(error instanceof Error ? `失敗しました：${error.message}` : String(error));
  process.exitCode = 1;
});
