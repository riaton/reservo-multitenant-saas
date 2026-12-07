import { ConditionalCheckFailedException, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";

/** DynamoDB のアイテムから、API で返さない内部の属性を取り除く */
export function stripKeys<T extends Record<string, unknown>>(item: T): Omit<T, "PK" | "SK" | "GSI1PK" | "GSI1SK"> {
  const { PK: _pk, SK: _sk, GSI1PK: _g1pk, GSI1SK: _g1sk, ...rest } = item;
  return rest;
}

/** 条件付き書き込みが失敗したときの、失敗時点のアイテム（ReturnValuesOnConditionCheckFailure: ALL_OLD） */
export function conditionFailedItem(error: unknown): Record<string, unknown> | undefined | false {
  if (error instanceof ConditionalCheckFailedException) {
    return error.Item ? unmarshall(error.Item) : undefined;
  }
  return false;
}

/**
 * トランザクションが条件で取り消されたとき、何番目の操作が失敗したかを返す。
 * それ以外の理由（スロットリングなど）なら undefined
 */
export function cancelledIndexes(error: unknown): { index: number; item: Record<string, unknown> | undefined }[] | undefined {
  if (!(error instanceof TransactionCanceledException)) return undefined;
  const reasons = error.CancellationReasons ?? [];
  if (!reasons.some((r) => r.Code === "ConditionalCheckFailed")) return undefined;
  return reasons.flatMap((reason, index) =>
    reason.Code === "ConditionalCheckFailed" ? [{ index, item: reason.Item ? unmarshall(reason.Item) : undefined }] : [],
  );
}

export const nowIso = () => new Date().toISOString();
