import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from "aws-lambda";
import type { z } from "zod";

const PROBLEM_BASE = "https://docs.reservo.app/problems/";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    readonly title: string,
    readonly errors?: { pointer: string; detail: string }[],
  ) {
    super(title);
  }
}

export const notFound = () => new HttpError(404, "not-found", "見つかりません");
export const versionMismatch = () =>
  new HttpError(412, "version-mismatch", "他の人が先に更新しました。再読み込みしてください");
export const conflict = (type: string, title: string) => new HttpError(409, type, title);

export function json(statusCode: number, body: unknown, headers: Record<string, string> = {}): APIGatewayProxyResult {
  return { statusCode, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
}

export function problem(error: HttpError, instance?: string): APIGatewayProxyResult {
  return {
    statusCode: error.status,
    headers: { "content-type": "application/problem+json" },
    body: JSON.stringify({
      type: `${PROBLEM_BASE}${error.type}`,
      title: error.title,
      status: error.status,
      ...(error.errors?.length ? { errors: error.errors } : {}),
      ...(instance ? { instance } : {}),
    }),
  };
}

export const etag = (version: number) => `"v${version}"`;

export function validate<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(
      400,
      "validation-error",
      "入力内容に誤りがあります",
      result.error.issues.map((i) => ({ pointer: `/${i.path.map(String).join("/")}`, detail: i.message })),
    );
  }
  return result.data;
}

export function jsonBody<T extends z.ZodType>(event: APIGatewayProxyEvent, schema: T): z.infer<T> {
  let parsed: unknown;
  try {
    parsed = event.body ? JSON.parse(event.body) : {};
  } catch {
    throw new HttpError(400, "validation-error", "入力内容に誤りがあります");
  }
  return validate(schema, parsed);
}

export function requireIfMatch(event: APIGatewayProxyEvent): number {
  const entry = Object.entries(event.headers ?? {}).find(([k]) => k.toLowerCase() === "if-match");
  if (!entry?.[1]) throw new HttpError(428, "precondition-required", "If-Matchヘッダーが必要です");
  const match = /^(?:W\/)?"v(\d+)"$/.exec(entry[1].trim());
  if (!match?.[1]) throw versionMismatch();
  return Number(match[1]);
}

export type AdminHandler = (event: APIGatewayProxyEvent, context: Context) => Promise<APIGatewayProxyResult>;

export interface AdminRoute {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly resource: string;
  readonly handler: AdminHandler;
}

/** 管理APIのルーター。認証（IAM）は API Gateway が済ませている */
export function createAdminRouter(routes: readonly AdminRoute[]): AdminHandler {
  const table = new Map(routes.map((r) => [`${r.method} ${r.resource}`, r]));
  return async (event, context) => {
    const route = table.get(`${event.httpMethod} ${event.resource}`);
    if (!route) return problem(notFound());
    try {
      return await route.handler(event, context);
    } catch (error) {
      if (error instanceof HttpError) return problem(error);
      console.error(
        JSON.stringify({
          level: "ERROR",
          message: "unhandled error",
          route: `${route.method} ${route.resource}`,
          error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
        }),
      );
      return problem(new HttpError(500, "internal-error", "サーバーでエラーが発生しました"), context.awsRequestId);
    }
  };
}
