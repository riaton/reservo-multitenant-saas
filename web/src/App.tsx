import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createBrowserRouter, Navigate, RouterProvider } from "react-router";
import { ApiError } from "./api/client";
import { BookingPage } from "./booking/BookingPage";
import { TokenActionPage } from "./booking/TokenActionPage";

/**
 * 画面の構成
 * - /login, /app/*：店舗管理画面（店舗管理者とスタッフ）
 * - /r/{slug}/*：予約ページ（予約客。ログインなし）
 */
export const routes = [
  { path: "/", element: <Navigate to="/app" replace /> },
  {
    // 店舗管理画面は別のチャンクにする。予約ページを開くお客様に、サインイン用のライブラリを読ませない
    lazy: () => import("./admin/AdminRoot").then((m) => ({ Component: m.AdminRoot })),
    children: [
      { path: "/login", lazy: () => import("./admin/LoginPage").then((m) => ({ Component: m.LoginPage })) },
      {
        path: "/app",
        lazy: () => import("./admin/AdminLayout").then((m) => ({ Component: m.RequireAuth })),
        children: [
          { index: true, lazy: () => import("./admin/ReservationsPage").then((m) => ({ Component: m.ReservationsPage })) },
          { path: "slots", lazy: () => import("./admin/SlotsPage").then((m) => ({ Component: m.SlotsPage })) },
          { path: "menus", lazy: () => import("./admin/MenusPage").then((m) => ({ Component: m.MenusPage })) },
          { path: "staff", lazy: () => import("./admin/StaffPage").then((m) => ({ Component: m.StaffPage })) },
          { path: "settings", lazy: () => import("./admin/SettingsPage").then((m) => ({ Component: m.SettingsPage })) },
        ],
      },
    ],
  },
  { path: "/r/:slug", element: <BookingPage /> },
  { path: "/r/:slug/:reservationId/confirm", element: <TokenActionPage action="confirm" /> },
  { path: "/r/:slug/:reservationId/cancel", element: <TokenActionPage action="cancel" /> },
  { path: "*", element: <NotFound /> },
];

function NotFound() {
  return (
    <main className="auth-screen">
      <div className="auth-card">
        <h1>ページが見つかりません</h1>
        <p className="auth-lead">URLを確認してください。</p>
      </div>
    </main>
  );
}

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // 4xx は何度やっても同じなので、やり直さない
        retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
        refetchOnWindowFocus: false,
      },
    },
  });
}

export function App() {
  const [queryClient] = useState(createQueryClient);
  const [router] = useState(() => createBrowserRouter(routes));
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
