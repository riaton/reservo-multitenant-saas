import {
  AuthenticationDetails,
  CognitoUser,
  type CognitoUserSession,
  CognitoUserPool,
} from "amazon-cognito-identity-js";
import { config } from "../config";

/**
 * Cognito でのサインイン。アプリクライアントは SRP（パスワードを送らない方式）だけを許可している。
 * API には ID トークンを送る（オーソライザーが custom:tenant_id と custom:role を読む）。
 */

export type Role = "manager" | "staff";

export interface SignedInUser {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly tenantId: string;
  readonly role: Role;
}

export type SignInResult =
  | { kind: "signedIn"; user: SignedInUser }
  /** 招待されたユーザーの初回サインイン。新しいパスワードを決めてもらう */
  | { kind: "newPasswordRequired"; complete: (newPassword: string) => Promise<SignedInUser> };

let pool: CognitoUserPool | undefined;
function userPool(): CognitoUserPool {
  pool ??= new CognitoUserPool({ UserPoolId: config().userPoolId, ClientId: config().userPoolClientId });
  return pool;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

function toUser(session: CognitoUserSession): SignedInUser {
  const claims = session.getIdToken().decodePayload() as Record<string, unknown>;
  return {
    userId: text(claims.sub),
    email: text(claims.email),
    name: text(claims.name) || text(claims.email),
    tenantId: text(claims["custom:tenant_id"]),
    role: claims["custom:role"] === "manager" ? "manager" : "staff",
  };
}

/** Cognito のエラーを、画面に出せる日本語にする */
export function signInErrorMessage(error: unknown): string {
  const code = (error as { code?: string; name?: string } | undefined)?.code ?? (error as Error | undefined)?.name;
  switch (code) {
    case "NotAuthorizedException":
      return "メールアドレスかパスワードが違います";
    case "UserNotFoundException":
      return "メールアドレスかパスワードが違います";
    case "InvalidPasswordException":
      return "パスワードの条件を満たしていません（12文字以上で、英大文字・英小文字・数字を含めてください）";
    case "PasswordResetRequiredException":
      return "パスワードの再設定が必要です。店舗管理者に連絡してください";
    case "TooManyRequestsException":
    case "LimitExceededException":
      return "試行回数が多すぎます。しばらく待ってからやり直してください";
    default:
      return "サインインできませんでした。時間をおいてやり直してください";
  }
}

export function signIn(email: string, password: string): Promise<SignInResult> {
  const user = new CognitoUser({ Username: email, Pool: userPool() });
  return new Promise((resolve, reject) => {
    user.authenticateUser(new AuthenticationDetails({ Username: email, Password: password }), {
      onSuccess: (session) => resolve({ kind: "signedIn", user: toUser(session) }),
      onFailure: reject,
      newPasswordRequired: () =>
        resolve({
          kind: "newPasswordRequired",
          complete: (newPassword) =>
            new Promise((done, fail) => {
              user.completeNewPasswordChallenge(newPassword, {}, {
                onSuccess: (session) => done(toUser(session)),
                onFailure: fail,
              });
            }),
        }),
    });
  });
}

function currentSession(): Promise<CognitoUserSession | undefined> {
  const user = userPool().getCurrentUser();
  if (!user) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    // 期限が近ければ、更新トークンで自動的に取り直す
    user.getSession((error: Error | null, session: CognitoUserSession | null) => {
      resolve(!error && session?.isValid() ? session : undefined);
    });
  });
}

export async function currentUser(): Promise<SignedInUser | undefined> {
  const session = await currentSession();
  return session ? toUser(session) : undefined;
}

export async function idToken(): Promise<string | undefined> {
  return (await currentSession())?.getIdToken().getJwtToken();
}

export function signOut(): void {
  userPool().getCurrentUser()?.signOut();
}
