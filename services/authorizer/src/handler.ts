import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import type { TenantRecord } from "./authorizer.js";
import { createAuthorizer } from "./authorizer.js";

/** テナント台帳のアイテムを検査して TenantRecord にする。必須項目が欠けていれば存在しない扱い */
function toTenantRecord(item: Record<string, unknown> | undefined): TenantRecord | undefined {
  if (!item) return undefined;
  const { tenantId, slug, plan, isolation, status, apiKeyValue } = item;
  if ([tenantId, slug, plan, isolation, status, apiKeyValue].some((v) => typeof v !== "string")) {
    console.error(JSON.stringify({ level: "ERROR", message: "テナント台帳のアイテムが不完全です", tenantId }));
    return undefined;
  }
  return { tenantId, slug, plan, isolation, status, apiKeyValue } as TenantRecord;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`環境変数 ${name} がありません`);
  return value;
}

// オーソライザーはプラットフォーム運営者のテナント台帳だけを読む。テナントの業務データには触れない
const registryTable = env("TENANT_REGISTRY_TABLE");
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const verifier = CognitoJwtVerifier.create({
  userPoolId: env("USER_POOL_ID"),
  clientId: env("USER_POOL_CLIENT_ID"),
  tokenUse: "id",
});

export const handler = createAuthorizer({
  unknownShopApiKey: env("UNKNOWN_SHOP_API_KEY"),
  async verifyIdToken(token) {
    return verifier.verify(token);
  },
  async findTenantById(tenantId) {
    const { Item } = await db.send(new GetCommand({ TableName: registryTable, Key: { PK: `TENANT#${tenantId}`, SK: "META" } }));
    return toTenantRecord(Item);
  },
  async findTenantBySlug(slug) {
    const { Items } = await db.send(
      new QueryCommand({
        TableName: registryTable,
        IndexName: "BySlug",
        KeyConditionExpression: "slug = :slug",
        ExpressionAttributeValues: { ":slug": slug },
        Limit: 1,
      }),
    );
    return toTenantRecord(Items?.[0]);
  },
});
