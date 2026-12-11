import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { currentUser, type SignedInUser, signOut as cognitoSignOut } from "./cognito";

type AuthState =
  | { status: "loading" }
  | { status: "signedOut" }
  | { status: "signedIn"; user: SignedInUser };

interface AuthContextValue {
  readonly state: AuthState;
  readonly signedIn: (user: SignedInUser) => void;
  readonly signOut: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children, initial }: { children: ReactNode; initial?: AuthState }) {
  const [state, setState] = useState<AuthState>(initial ?? { status: "loading" });

  useEffect(() => {
    if (initial) return;
    let cancelled = false;
    void currentUser().then((user) => {
      if (!cancelled) setState(user ? { status: "signedIn", user } : { status: "signedOut" });
    });
    return () => {
      cancelled = true;
    };
  }, [initial]);

  const signedIn = useCallback((user: SignedInUser) => setState({ status: "signedIn", user }), []);
  const signOut = useCallback(() => {
    cognitoSignOut();
    setState({ status: "signedOut" });
  }, []);

  const value = useMemo(() => ({ state, signedIn, signOut }), [state, signedIn, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("AuthProvider の内側で使ってください");
  return value;
}

/** サインイン済みの画面だけで使う */
export function useUser(): SignedInUser {
  const { state } = useAuth();
  if (state.status !== "signedIn") throw new Error("サインインしていません");
  return state.user;
}
