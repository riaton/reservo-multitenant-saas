/**
 * スタッフ管理が使う、ユーザー管理（Cognito）の操作。テストで差し替えられるよう、インターフェースにしておく。
 * Cognito の権限は、スタッフ管理のLambdaの実行ロールにしか付けない（ADR-007）。
 */
export interface StaffIdentity {
  /** ユーザーを作り、招待メールを送る。メールアドレスが使われていれば EmailTakenError */
  createUser(input: { email: string; displayName: string; tenantId: string; role: "manager" | "staff" }): Promise<{ userId: string }>;
  /** ユーザーの所属テナントと、初回ログインを済ませたか。いなければ undefined */
  getUser(userId: string): Promise<{ tenantId: string | undefined; confirmed: boolean } | undefined>;
  /** ユーザーを消す。いなければ何もしない */
  deleteUser(userId: string): Promise<void>;
}

export class EmailTakenError extends Error {
  override readonly name = "EmailTakenError";
}
