import { Outlet } from "react-router";
import { AuthProvider } from "../auth/AuthProvider";

/** 店舗管理画面（サインインと /app 以下）の共通の親。サインインの状態を持つ */
export function AdminRoot() {
  return (
    <AuthProvider>
      <Outlet />
    </AuthProvider>
  );
}
