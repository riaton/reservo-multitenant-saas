import { useQueryClient } from "@tanstack/react-query";
import { Navigate, NavLink, Outlet, useLocation } from "react-router";
import { useAuth } from "../auth/AuthProvider";
import { errorMessage } from "../api/client";
import { Loading, Notice } from "../ui/ui";
import { useTenant } from "./queries";

const planLabel = { free: "Free", standard: "Standard", enterprise: "Enterprise" } as const;

/** サインインしていなければサインイン画面へ */
export function RequireAuth() {
  const { state } = useAuth();
  const location = useLocation();
  if (state.status === "loading") return <Loading label="確認中" />;
  if (state.status === "signedOut") return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <AdminLayout />;
}

function AdminLayout() {
  const { state, signOut } = useAuth();
  const queryClient = useQueryClient();
  const tenant = useTenant();
  if (state.status !== "signedIn") return null;
  const { user } = state;

  const nav = [
    { to: "/app", label: "予約", end: true },
    { to: "/app/slots", label: "予約枠" },
    { to: "/app/menus", label: "メニュー" },
    ...(user.role === "manager" ? [{ to: "/app/staff", label: "スタッフ" }] : []),
    { to: "/app/settings", label: "店舗の設定" },
  ];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            R
          </span>
          Reservo
        </div>
        <div className="shop-card">
          <p className="shop-name">{tenant.data?.name ?? "…"}</p>
          {tenant.data ? (
            <p className="shop-meta">
              {planLabel[tenant.data.plan]}プラン
              <span aria-hidden> · </span>
              <a href={`/r/${tenant.data.slug}`} target="_blank" rel="noreferrer">
                予約ページ
              </a>
            </p>
          ) : null}
        </div>
        <nav aria-label="メニュー">
          <ul className="nav">
            {nav.map((item) => (
              <li key={item.to}>
                <NavLink to={item.to} end={item.end ?? false} className={({ isActive }) => (isActive ? "nav-link active" : "nav-link")}>
                  {item.label}
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
        <div className="sidebar-foot">
          <p className="me">
            <span className="me-name">{user.name}</span>
            <span className="me-role">{user.role === "manager" ? "店舗管理者" : "スタッフ"}</span>
          </p>
          <button
            type="button"
            className="link-button"
            onClick={() => {
              queryClient.clear();
              signOut();
            }}
          >
            サインアウト
          </button>
        </div>
      </aside>
      <main className="content">
        {tenant.isError ? <Notice>{errorMessage(tenant.error)}</Notice> : null}
        {tenant.data ? <Outlet context={tenant.data} /> : tenant.isPending ? <Loading /> : null}
      </main>
    </div>
  );
}
