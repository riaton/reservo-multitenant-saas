import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { type DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { randomBytes } from "node:crypto";
import {
  type AdminHandler,
  type AdminRoute,
  conflict,
  etag,
  HttpError,
  json,
  jsonBody,
  notFound,
  requireIfMatch,
  validate,
  versionMismatch,
} from "./http.js";
import { type Plan, slugLockKey, type TenantRegistryItem, tenantKey, toAdminTenant } from "./registry.js";
import { AdminTenantCreate, AdminTenantListQuery, AdminTenantUpdate, ulid as ulidSchema } from "./schemas.js";

/** オンボーディングのワークフロー（Step Functions）に渡す入力 */
export interface OnboardingInput {
  readonly tenantId: string;
  readonly slug: string;
  readonly name: string;
  readonly plan: Plan;
  readonly timezone: string;
  readonly managerEmail: string;
  readonly managerName: string;
  readonly usagePlanId: string;
}

export interface AdminDeps {
  readonly db: DynamoDBDocumentClient;
  readonly registryTable: string;
  /** プランの使用量プランのIDを返す */
  usagePlanId(plan: Plan): Promise<string>;
  startOnboarding(input: OnboardingInput): Promise<void>;
  startDeletion(tenantId: string): Promise<void>;
  /** APIキーを、あるプランの使用量プランから別のプランに付け替える */
  moveApiKey(apiKeyId: string, fromUsagePlanId: string, toUsagePlanId: string): Promise<void>;
  readonly now?: () => Date;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulid(now: number): string {
  let time = "";
  for (let i = 0, t = now; i < 10; i++, t = Math.floor(t / 32)) time = (CROCKFORD[t % 32] ?? "0") + time;
  return time + [...randomBytes(16)].map((b) => CROCKFORD[b % 32]).join("");
}

function pathTenantId(event: APIGatewayProxyEvent): string {
  return validate(ulidSchema, event.pathParameters?.tenantId);
}

function decodeCursor(cursor: string | undefined): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const key = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof key.PK === "string" && typeof key.SK === "string") return key;
  } catch {
    // 下で 400 にする
  }
  throw new HttpError(400, "validation-error", "入力内容に誤りがあります", [{ pointer: "/cursor", detail: "カーソルが無効です" }]);
}

export function createAdminRoutes(deps: AdminDeps): readonly AdminRoute[] {
  const { db, registryTable: table } = deps;
  const now = () => (deps.now ? deps.now() : new Date());

  async function find(tenantId: string): Promise<TenantRegistryItem | undefined> {
    const { Item } = await db.send(new GetCommand({ TableName: table, Key: tenantKey(tenantId), ConsistentRead: true }));
    return Item as TenantRegistryItem | undefined;
  }

  async function setStatus(item: TenantRegistryItem, status: TenantRegistryItem["status"], failureReason?: string) {
    await db.send(
      new UpdateCommand({
        TableName: table,
        Key: tenantKey(item.tenantId),
        UpdateExpression: `SET #status = :status, #version = #version + :one, updatedAt = :now${failureReason ? ", failureReason = :reason" : ""}`,
        ExpressionAttributeNames: { "#status": "status", "#version": "version" },
        ExpressionAttributeValues: {
          ":status": status,
          ":one": 1,
          ":now": now().toISOString(),
          ...(failureReason ? { ":reason": failureReason } : {}),
        },
      }),
    );
  }

  /** GET /admin/tenants（adminListTenants）。台帳は小さいので Scan で引く（運営者だけの操作） */
  const list: AdminHandler = async (event) => {
    const q = validate(AdminTenantListQuery, event.queryStringParameters ?? {});
    const { Items, LastEvaluatedKey } = await db.send(
      new ScanCommand({
        TableName: table,
        FilterExpression: `begins_with(PK, :prefix)${q.status ? " AND #status = :status" : ""}`,
        ...(q.status ? { ExpressionAttributeNames: { "#status": "status" } } : {}),
        ExpressionAttributeValues: { ":prefix": "TENANT#", ...(q.status ? { ":status": q.status } : {}) },
        Limit: q.limit ?? 50,
        ExclusiveStartKey: decodeCursor(q.cursor),
      }),
    );
    const nextCursor = LastEvaluatedKey ? Buffer.from(JSON.stringify(LastEvaluatedKey)).toString("base64url") : undefined;
    return json(200, {
      items: ((Items ?? []) as TenantRegistryItem[]).map(toAdminTenant),
      ...(nextCursor ? { nextCursor } : {}),
    });
  };

  /** POST /admin/tenants（adminCreateTenant）。台帳に登録してオンボーディングを始め、すぐに 202 を返す */
  const create: AdminHandler = async (event) => {
    const input = jsonBody(event, AdminTenantCreate);
    if (input.plan === "enterprise") {
      throw conflict("plan-not-available", "Enterpriseプランはまだ提供していません");
    }

    // 索引でも確かめる（ロック項目より前に作られたテナントがあっても重複させない）
    const { Items } = await db.send(
      new QueryCommand({
        TableName: table,
        IndexName: "BySlug",
        KeyConditionExpression: "slug = :slug",
        ExpressionAttributeValues: { ":slug": input.slug },
        Limit: 1,
      }),
    );
    if (Items?.length) throw conflict("slug-taken", "このslugはすでに使われています");

    const at = now();
    const tenantId = ulid(at.getTime());
    const item: TenantRegistryItem = {
      ...tenantKey(tenantId),
      tenantId,
      slug: input.slug,
      name: input.name,
      plan: input.plan,
      isolation: "pool",
      status: "provisioning",
      timezone: input.timezone,
      managerEmail: input.managerEmail,
      version: 1,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    };

    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: table, Item: item, ConditionExpression: "attribute_not_exists(PK)" } },
            {
              // slug の一意性。同時に同じ slug で作られても、片方だけが成功する
              Put: { TableName: table, Item: { ...slugLockKey(input.slug), tenantId }, ConditionExpression: "attribute_not_exists(PK)" },
            },
          ],
        }),
      );
    } catch (error) {
      if (error instanceof TransactionCanceledException) {
        throw conflict("slug-taken", "このslugはすでに使われています");
      }
      throw error;
    }

    try {
      await deps.startOnboarding({
        tenantId,
        slug: input.slug,
        name: input.name,
        plan: input.plan,
        timezone: input.timezone,
        managerEmail: input.managerEmail,
        managerName: input.managerName,
        usagePlanId: await deps.usagePlanId(input.plan),
      });
    } catch (error) {
      await setStatus(item, "failed", "オンボーディングを開始できませんでした");
      throw error;
    }

    return json(202, toAdminTenant(item), { location: `/admin/tenants/${tenantId}`, etag: etag(item.version) });
  };

  /** GET /admin/tenants/{tenantId}（adminGetTenant） */
  const get: AdminHandler = async (event) => {
    const item = await find(pathTenantId(event));
    if (!item) throw notFound();
    return json(200, toAdminTenant(item), { etag: etag(item.version) });
  };

  /**
   * PATCH /admin/tenants/{tenantId}（adminUpdateTenant）。停止・再開と、pool の中でのプラン変更。
   * 停止はオーソライザーのキャッシュ（最大5分）が切れたときに効く。
   */
  const update: AdminHandler = async (event) => {
    const tenantId = pathTenantId(event);
    const version = requireIfMatch(event);
    const changes = jsonBody(event, AdminTenantUpdate);

    const current = await find(tenantId);
    if (!current) throw notFound();
    if (current.version !== version) throw versionMismatch();
    if (current.status !== "active" && current.status !== "suspended") {
      throw conflict("invalid-state", "この状態のテナントは変更できません");
    }

    const planChanged = changes.plan !== undefined && changes.plan !== current.plan;
    if (planChanged && (changes.plan === "enterprise" || current.isolation === "silo")) {
      throw conflict("plan-change-unsupported", "poolとsiloをまたぐプラン変更は、まだ対応していません");
    }
    if (planChanged && !current.apiKeyId) throw conflict("invalid-state", "APIキーが未発行のテナントです");

    const names: Record<string, string> = { "#version": "version" };
    const values: Record<string, unknown> = { ":expected": version, ":one": 1, ":now": now().toISOString() };
    const sets = ["#version = #version + :one", "updatedAt = :now"];
    if (changes.status) {
      names["#status"] = "status";
      values[":status"] = changes.status;
      sets.push("#status = :status");
    }
    if (planChanged) {
      values[":plan"] = changes.plan;
      sets.push("plan = :plan");
    }

    let updated: TenantRegistryItem;
    try {
      const { Attributes } = await db.send(
        new UpdateCommand({
          TableName: table,
          Key: tenantKey(tenantId),
          UpdateExpression: `SET ${sets.join(", ")}`,
          ConditionExpression: "#version = :expected",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: "ALL_NEW",
        }),
      );
      updated = Attributes as TenantRegistryItem;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") throw versionMismatch();
      throw error;
    }

    if (planChanged && changes.plan && current.apiKeyId) {
      try {
        await deps.moveApiKey(current.apiKeyId, await deps.usagePlanId(current.plan), await deps.usagePlanId(changes.plan));
      } catch (error) {
        // 使用量プランの付け替えに失敗したら、台帳のプランを元に戻す
        await db.send(
          new UpdateCommand({
            TableName: table,
            Key: tenantKey(tenantId),
            UpdateExpression: "SET plan = :plan, #version = #version + :one, updatedAt = :now",
            ExpressionAttributeNames: { "#version": "version" },
            ExpressionAttributeValues: { ":plan": current.plan, ":one": 1, ":now": now().toISOString() },
          }),
        );
        throw error;
      }
    }

    return json(200, toAdminTenant(updated), { etag: etag(updated.version) });
  };

  /** DELETE /admin/tenants/{tenantId}（adminDeleteTenant）。停止したうえで削除処理を非同期で始める */
  const remove: AdminHandler = async (event) => {
    const tenantId = pathTenantId(event);
    const version = requireIfMatch(event);
    const current = await find(tenantId);
    if (!current) throw notFound();
    if (current.version !== version) throw versionMismatch();
    if (!["active", "suspended", "failed"].includes(current.status)) {
      throw conflict("invalid-state", "この状態のテナントは削除できません");
    }

    let updated: TenantRegistryItem;
    try {
      const { Attributes } = await db.send(
        new UpdateCommand({
          TableName: table,
          Key: tenantKey(tenantId),
          UpdateExpression: "SET #status = :deleting, #version = #version + :one, updatedAt = :now",
          ConditionExpression: "#version = :expected",
          ExpressionAttributeNames: { "#status": "status", "#version": "version" },
          ExpressionAttributeValues: { ":deleting": "deleting", ":one": 1, ":now": now().toISOString(), ":expected": version },
          ReturnValues: "ALL_NEW",
        }),
      );
      updated = Attributes as TenantRegistryItem;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") throw versionMismatch();
      throw error;
    }

    await deps.startDeletion(tenantId);
    return json(202, toAdminTenant(updated));
  };

  return [
    { method: "GET", resource: "/admin/tenants", handler: list },
    { method: "POST", resource: "/admin/tenants", handler: create },
    { method: "GET", resource: "/admin/tenants/{tenantId}", handler: get },
    { method: "PATCH", resource: "/admin/tenants/{tenantId}", handler: update },
    { method: "DELETE", resource: "/admin/tenants/{tenantId}", handler: remove },
  ];
}
