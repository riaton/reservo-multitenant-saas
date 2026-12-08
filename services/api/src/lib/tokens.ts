import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 予約客に渡す一回限りのトークン（32バイトの乱数）。DBにはハッシュだけを保存する */
export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/** 比較にかかる時間からトークンを推測されないよう、一定時間で比べる */
export function tokenMatches(token: string, expectedHash: unknown): boolean {
  if (typeof expectedHash !== "string") return false;
  const actual = Buffer.from(hashToken(token));
  const expected = Buffer.from(expectedHash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** リクエスト本文の同一性を判定するためのハッシュ（冪等キーの再利用の検出） */
export function hashBody(body: unknown): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("base64url");
}
