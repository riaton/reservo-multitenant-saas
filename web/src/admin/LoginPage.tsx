import { type FormEvent, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { useAuth } from "../auth/AuthProvider";
import { signIn, signInErrorMessage, type SignInResult } from "../auth/cognito";
import { Button, Field, Notice } from "../ui/ui";

type Challenge = Extract<SignInResult, { kind: "newPasswordRequired" }>;

export function LoginPage() {
  const { state, signedIn } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/app";

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [challenge, setChallenge] = useState<Challenge | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  if (state.status === "signedIn") return <Navigate to={from} replace />;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      if (challenge) {
        signedIn(await challenge.complete(newPassword));
        void navigate(from, { replace: true });
        return;
      }
      const result = await signIn(email.trim(), password);
      if (result.kind === "newPasswordRequired") {
        setChallenge(result);
      } else {
        signedIn(result.user);
        void navigate(from, { replace: true });
      }
    } catch (e) {
      setError(signInErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-screen">
      <div className="auth-card">
        <div className="brand brand-large">
          <span className="brand-mark" aria-hidden>
            R
          </span>
          Reservo
        </div>
        <h1>{challenge ? "新しいパスワードを決めてください" : "店舗管理画面にサインイン"}</h1>
        <p className="auth-lead">
          {challenge
            ? "招待メールの仮パスワードでサインインしました。これから使うパスワードを設定します。"
            : "招待メールに書かれたメールアドレスとパスワードを入力してください。"}
        </p>
        {error ? <Notice>{error}</Notice> : null}
        <form onSubmit={(e) => void submit(e)} className="stack">
          {challenge ? (
            <Field label="新しいパスワード" hint="12文字以上で、英大文字・英小文字・数字を含めてください">
              {(p) => (
                <input
                  {...p}
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              )}
            </Field>
          ) : (
            <>
              <Field label="メールアドレス">
                {(p) => (
                  <input {...p} type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
                )}
              </Field>
              <Field label="パスワード">
                {(p) => (
                  <input
                    {...p}
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                )}
              </Field>
            </>
          )}
          <Button type="submit" variant="primary" busy={busy} className="btn-block">
            {challenge ? "パスワードを設定してサインイン" : "サインイン"}
          </Button>
        </form>
      </div>
    </main>
  );
}
