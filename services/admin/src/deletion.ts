import { BatchWriteCommand, type DynamoDBDocumentClient, GetCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { slugLockKey, type TenantRegistryItem, tenantKey } from "./registry.js";

export interface DeletionDeps {
  readonly db: DynamoDBDocumentClient;
  readonly registryTable: string;
  readonly poolTable: string;
  deleteApiKey(apiKeyId: string): Promise<void>;
  /** このテナントの Cognito ユーザー名を列挙する */
  listUsernames(tenantId: string): Promise<string[]>;
  deleteUser(username: string): Promise<void>;
  /** 並列スキャンの分割数 */
  readonly scanSegments?: number;
}

const log = (message: string, extra: Record<string, unknown> = {}) =>
  console.info(JSON.stringify({ level: "INFO", message, ...extra }));

/**
 * テナントの削除（FR-02）。管理APIが状態を deleting にしてから、非同期で起動する。
 *
 * - pool のアイテムを、{tenantId}# で始まるものだけ並列スキャンで列挙して消す
 * - APIキー、Cognito のユーザー、slug のロックを消す
 * - 台帳の項目は deleted として記録に残す。APIキーの値とメールアドレスは消し、slug は deletedSlug に移す
 *   （BySlug の索引から外れるので、同じ slug で新しいテナントを作れる）
 * - 使用量台帳は会計記録なので消さない（ADR-005）
 *
 * どの手順も繰り返し実行してよい。途中で失敗したら failed にし、運営者が DELETE をやり直せる。
 */
export function createDeletionHandler(deps: DeletionDeps) {
  const { db } = deps;

  async function deletePoolItems(tenantId: string): Promise<number> {
    const segments = deps.scanSegments ?? 4;
    const counts = await Promise.all(
      Array.from({ length: segments }, async (_, segment) => {
        let deleted = 0;
        let startKey: Record<string, unknown> | undefined;
        do {
          const page = await db.send(
            new ScanCommand({
              TableName: deps.poolTable,
              Segment: segment,
              TotalSegments: segments,
              FilterExpression: "begins_with(PK, :prefix)",
              ExpressionAttributeValues: { ":prefix": `${tenantId}#` },
              ProjectionExpression: "PK, SK",
              ExclusiveStartKey: startKey,
            }),
          );
          const keys = (page.Items ?? []) as { PK: string; SK: string }[];
          for (let i = 0; i < keys.length; i += 25) {
            await batchDelete(keys.slice(i, i + 25));
          }
          deleted += keys.length;
          startKey = page.LastEvaluatedKey;
        } while (startKey);
        return deleted;
      }),
    );
    return counts.reduce((a, b) => a + b, 0);
  }

  async function batchDelete(keys: { PK: string; SK: string }[]) {
    let requests = keys.map((Key) => ({ DeleteRequest: { Key } }));
    for (let attempt = 0; requests.length > 0; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, Math.min(1000, 50 * 2 ** attempt)));
      if (attempt > 8) throw new Error("一括削除が完了しませんでした");
      const { UnprocessedItems } = await db.send(
        new BatchWriteCommand({ RequestItems: { [deps.poolTable]: requests } }),
      );
      requests = (UnprocessedItems?.[deps.poolTable] ?? []) as typeof requests;
    }
  }

  return async ({ tenantId }: { tenantId: string }): Promise<void> => {
    const { Item } = await db.send(
      new GetCommand({ TableName: deps.registryTable, Key: tenantKey(tenantId), ConsistentRead: true }),
    );
    const tenant = Item as TenantRegistryItem | undefined;
    if (tenant?.status !== "deleting") {
      log("削除の対象ではないため何もしません", { tenantId, status: tenant?.status });
      return;
    }

    try {
      if (tenant.isolation === "silo") {
        // silo（専用キーの無効化とスタックの削除）はフェーズ3で実装する
        throw new Error("silo のテナントの削除はまだ対応していません");
      }

      const items = await deletePoolItems(tenantId);
      if (tenant.apiKeyId) await deps.deleteApiKey(tenant.apiKeyId);
      const usernames = await deps.listUsernames(tenantId);
      for (const username of usernames) await deps.deleteUser(username);

      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            ...(tenant.slug ? [{ Delete: { TableName: deps.registryTable, Key: slugLockKey(tenant.slug) } }] : []),
            {
              Update: {
                TableName: deps.registryTable,
                Key: tenantKey(tenantId),
                UpdateExpression:
                  "SET #status = :deleted, deletedSlug = slug, #version = #version + :one, updatedAt = :now REMOVE slug, apiKeyValue, apiKeyId, managerEmail, managerUsername",
                ConditionExpression: "#status = :deleting",
                ExpressionAttributeNames: { "#status": "status", "#version": "version" },
                ExpressionAttributeValues: { ":deleted": "deleted", ":deleting": "deleting", ":one": 1, ":now": new Date().toISOString() },
              },
            },
          ],
        }),
      );
      log("テナントを削除しました", { tenantId, items, users: usernames.length });
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "ERROR",
          message: "テナントの削除に失敗しました",
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      await db.send(
        new UpdateCommand({
          TableName: deps.registryTable,
          Key: tenantKey(tenantId),
          UpdateExpression: "SET #status = :failed, failureReason = :reason, #version = #version + :one, updatedAt = :now",
          ExpressionAttributeNames: { "#status": "status", "#version": "version" },
          ExpressionAttributeValues: {
            ":failed": "failed",
            ":reason": "削除の途中で失敗しました。もう一度削除してください",
            ":one": 1,
            ":now": new Date().toISOString(),
          },
        }),
      );
      throw error;
    }
  };
}
