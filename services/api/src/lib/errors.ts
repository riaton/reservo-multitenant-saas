/** ハンドラーから投げると、ルーターが RFC 9457 の problem+json に変換する */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    /** https://docs.reservo.app/problems/ の後ろ。一覧は api/openapi.yaml の Problem スキーマ */
    readonly type: string,
    readonly title: string,
    readonly detail?: string,
    readonly errors?: { pointer: string; detail: string }[],
  ) {
    super(title);
  }
}

export const notFound = () => new HttpError(404, "not-found", "見つかりません");
export const forbidden = () => new HttpError(403, "forbidden", "この操作を行う権限がありません");
export const versionMismatch = () =>
  new HttpError(412, "version-mismatch", "他の人が先に更新しました。再読み込みしてください");
export const ifMatchRequired = () => new HttpError(428, "precondition-required", "If-Matchヘッダーが必要です");
export const validationError = (errors: { pointer: string; detail: string }[], detail?: string) =>
  new HttpError(400, "validation-error", "入力内容に誤りがあります", detail, errors);
export const conflict = (type: string, title: string) => new HttpError(409, type, title);
