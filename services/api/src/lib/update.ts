/**
 * JSON Merge Patch の内容から UpdateExpression を組み立てる。
 * バージョンを1つ上げ、更新日時を書き、指定したバージョンのときだけ更新する（楽観ロック）。
 */
export function versionedUpdate(changes: Record<string, unknown>, expectedVersion: number, now: string) {
  const names: Record<string, string> = { "#version": "version", "#updatedAt": "updatedAt" };
  const values: Record<string, unknown> = { ":expected": expectedVersion, ":one": 1, ":now": now };
  const sets = ["#version = #version + :one", "#updatedAt = :now"];

  for (const [i, [key, value]] of Object.entries(changes).entries()) {
    if (value === undefined) continue;
    names[`#f${i}`] = key;
    values[`:f${i}`] = value;
    sets.push(`#f${i} = :f${i}`);
  }

  return {
    UpdateExpression: `SET ${sets.join(", ")}`,
    ConditionExpression: "attribute_exists(PK) AND #version = :expected",
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };
}
