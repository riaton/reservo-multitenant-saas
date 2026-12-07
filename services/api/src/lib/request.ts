import type { APIGatewayProxyEvent } from "aws-lambda";
import type { z } from "zod";
import { ifMatchRequired, notFound, validationError, versionMismatch } from "./errors.js";

export function header(event: APIGatewayProxyEvent, name: string): string | undefined {
  const lower = name.toLowerCase();
  const entry = Object.entries(event.headers ?? {}).find(([key]) => key.toLowerCase() === lower);
  return entry?.[1] ?? undefined;
}

export function pathParam(event: APIGatewayProxyEvent, name: string): string {
  const value = event.pathParameters?.[name];
  if (!value) throw notFound();
  return value;
}

function toPointer(path: PropertyKey[]): string {
  return path.length === 0 ? "/" : `/${path.map(String).join("/")}`;
}

/** zod のスキーマで検証する。失敗したら 400 validation-error */
export function validate<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw validationError(result.error.issues.map((issue) => ({ pointer: toPointer(issue.path), detail: issue.message })));
  }
  return result.data;
}

export function jsonBody<T extends z.ZodType>(event: APIGatewayProxyEvent, schema: T): z.infer<T> {
  let parsed: unknown;
  try {
    parsed = event.body ? JSON.parse(event.body) : {};
  } catch {
    throw validationError([], "JSONとして読めません");
  }
  return validate(schema, parsed);
}

export function query<T extends z.ZodType>(event: APIGatewayProxyEvent, schema: T): z.infer<T> {
  return validate(schema, event.queryStringParameters ?? {});
}

/** If-Match の ETag（"v3"）からバージョン番号を取り出す。無ければ 428、形式が違えば 412 */
export function requireIfMatch(event: APIGatewayProxyEvent): number {
  const value = header(event, "If-Match");
  if (!value) throw ifMatchRequired();
  const match = /^(?:W\/)?"v(\d+)"$/.exec(value.trim());
  if (!match?.[1]) throw versionMismatch();
  return Number(match[1]);
}
