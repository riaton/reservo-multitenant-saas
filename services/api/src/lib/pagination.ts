import { validationError } from "./errors.js";

type Key = Record<string, unknown>;

/**
 * DynamoDB の LastEvaluatedKey を不透明なカーソルにする。
 * 中身は base64url の JSON。復元時に、パーティションキーが自テナントのものかを必ず確かめる
 * （他テナントのキーを入れたカーソルは、IAMでも拒否されるが、その前に 400 で止める）。
 */
export function encodeCursor(key: Key | undefined): string | undefined {
  return key ? Buffer.from(JSON.stringify(key)).toString("base64url") : undefined;
}

export function decodeCursor(cursor: string | undefined, expected: { attribute: string; value: string }): Key | undefined {
  if (!cursor) return undefined;
  try {
    const key = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Key;
    if (typeof key !== "object" || key === null || key[expected.attribute] !== expected.value) {
      throw new Error("mismatch");
    }
    return key;
  } catch {
    throw validationError([{ pointer: "/cursor", detail: "カーソルが無効です" }]);
  }
}
