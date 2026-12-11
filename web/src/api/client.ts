import type { paths, Schema } from "@reservo/api-types";
import createClient, { type Middleware } from "openapi-fetch";

export type Problem = Schema<"Problem">;

/** API が返した problem+json（RFC 9457）。type の末尾（例：slot-full）で分岐する */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly code: string;
  readonly fieldErrors: readonly { pointer: string; detail: string }[];

  constructor(problem: Partial<Problem> & { status: number }) {
    super(problem.title ?? `エラーが発生しました（${problem.status}）`);
    this.status = problem.status;
    this.code = problem.type?.split("/").pop() ?? "unknown";
    this.fieldErrors = problem.errors ?? [];
  }
}

/** 画面に出すメッセージ。入力の誤りがあれば項目ごとの内容も添える */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.fieldErrors.length > 0) {
      return `${error.message}：${error.fieldErrors.map((e) => e.detail).join("、")}`;
    }
    return error.message;
  }
  if (error instanceof TypeError) return "通信できませんでした。ネットワークを確認してください";
  return error instanceof Error ? error.message : "エラーが発生しました";
}

/**
 * 応答を確かめて本体を取り出す。失敗なら ApiError を投げる。
 * openapi-fetch の { data, error, response } を、TanStack Query で扱いやすい「値か例外」にそろえる。
 */
export async function unwrap<T>(
  request: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  const { data, error, response } = await request;
  if (!response.ok) {
    const problem = (error ?? {}) as Partial<Problem>;
    throw new ApiError({ ...problem, status: response.status });
  }
  return data as T;
}

/** 楽観的ロック。取得したときの版を If-Match で送る（一致しなければ 412） */
export const ifMatch = (version: number) => ({ "If-Match": `"v${version}"` });

/** 部分更新（PATCH）の本文の形式（RFC 7396） */
export const mergePatch = { "Content-Type": "application/merge-patch+json" };

const withIdToken: Middleware = {
  async onRequest({ request }) {
    // サインイン用のライブラリは店舗管理画面でだけ読み込む
    const { idToken } = await import("../auth/cognito");
    const token = await idToken();
    if (token) request.headers.set("Authorization", `Bearer ${token}`);
    return request;
  },
};

// 画面と API は同じドメイン（CloudFront）にあるので、相対パスで呼ぶ
const baseUrl = typeof window === "undefined" ? "http://localhost" : window.location.origin;
// 呼び出しのたびに globalThis.fetch を引く（テストで差し替えられるように）
const options = { baseUrl, fetch: (request: Request) => globalThis.fetch(request) };

/** 店舗管理画面から呼ぶテナントAPI（/v1）。ID トークンを付ける */
export const tenantApi = createClient<paths>(options);
tenantApi.use(withIdToken);

/** 予約ページから呼ぶ公開API（/public）。認証は無い */
export const publicApi = createClient<paths>(options);
