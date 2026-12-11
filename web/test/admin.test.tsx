import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReservationsPage } from "../src/admin/ReservationsPage";
import { StaffPage } from "../src/admin/StaffPage";
import { createQueryClient } from "../src/App";
import { AuthProvider } from "../src/auth/AuthProvider";
import type { SignedInUser } from "../src/auth/cognito";

vi.mock("../src/auth/cognito", () => ({
  idToken: () => Promise.resolve("id-token"),
  currentUser: () => Promise.resolve(undefined),
  signOut: () => undefined,
}));

const TENANT = {
  tenantId: "01JDQ8K3ZB4X7M2N5P6R8S9T0V",
  slug: "salon-a",
  name: "ヘアサロンA",
  plan: "standard",
  timezone: "Asia/Tokyo",
  contactEmail: "owner@salon-a.example",
  version: 1,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};
const RESERVATION = {
  reservationId: "01JDQDDDDDDDDDDDDDDDDDDDDD",
  slotId: "01JDQBBBBBBBBBBBBBBBBBBBBB",
  menuId: "01JDQAAAAAAAAAAAAAAAAAAAAA",
  menuName: "カット",
  startAt: "2026-12-05T14:00:00+09:00",
  endAt: "2026-12-05T15:00:00+09:00",
  status: "confirmed",
  customer: { name: "山田 花子", email: "hanako@example.com" },
  version: 3,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

const requests: Request[] = [];
let routes: Record<string, (request: Request) => Response>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  requests.length = 0;
  routes = {
    "GET /v1/reservations": () => json(200, { items: [RESERVATION] }),
    [`POST /v1/reservations/${RESERVATION.reservationId}/cancel`]: () =>
      json(200, { ...RESERVATION, status: "cancelled", cancelledBy: "staff", cancelReason: "体調不良", version: 4 }),
    "GET /v1/staff": () =>
      json(200, {
        items: [
          { userId: "me", email: "owner@salon-a.example", displayName: "店長", role: "manager", status: "active", createdAt: "2026-12-01T00:00:00Z" },
          { userId: "u2", email: "misaki@salon-a.example", displayName: "美咲", role: "staff", status: "invited", createdAt: "2026-12-01T00:00:00Z" },
        ],
      }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((input: Request) => {
      requests.push(input.clone());
      const handler = routes[`${input.method} ${new URL(input.url).pathname}`];
      return Promise.resolve(handler ? handler(input) : json(404, { title: "見つかりません", status: 404 }));
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

function renderAdmin(element: React.ReactNode, user: Partial<SignedInUser> = {}) {
  const signedIn: SignedInUser = { userId: "me", email: "owner@salon-a.example", name: "店長", tenantId: TENANT.tenantId, role: "manager", ...user };
  const router = createMemoryRouter([{ path: "/", element: <Outlet context={TENANT} />, children: [{ index: true, element }] }]);
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <AuthProvider initial={{ status: "signedIn", user: signedIn }}>
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("予約の画面", () => {
  it("店舗のタイムゾーンの今日の予約を引き、キャンセルでは取得時の版を If-Match で送る", async () => {
    const user = userEvent.setup();
    renderAdmin(<ReservationsPage />);

    await user.click(await screen.findByRole("button", { name: /山田 花子 様/ }));
    const dialog = screen.getByRole("dialog", { name: "山田 花子 様の予約" });
    await user.click(within(dialog).getByRole("button", { name: "キャンセル…" }));
    await user.type(within(dialog).getByLabelText("キャンセルの理由（任意）"), "体調不良");
    await user.click(within(dialog).getByRole("button", { name: "キャンセルする" }));

    expect(await within(dialog).findByText("キャンセル")).toBeInTheDocument();
    const list = requests.find((r) => r.method === "GET");
    expect(new URL(list!.url).searchParams.get("date")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(list?.headers.get("Authorization")).toBe("Bearer id-token");
    const cancel = requests.find((r) => r.method === "POST");
    expect(cancel?.headers.get("If-Match")).toBe('"v3"');
    expect(await cancel?.json()).toEqual({ reason: "体調不良" });
  });
});

describe("スタッフの画面", () => {
  it("自分自身には削除ボタンを出さない", async () => {
    renderAdmin(<StaffPage />);
    const rows = await screen.findAllByRole("row");
    expect(within(rows[1]!).queryByRole("button", { name: "削除" })).not.toBeInTheDocument();
    expect(within(rows[2]!).getByRole("button", { name: "削除" })).toBeInTheDocument();
    expect(within(rows[2]!).getByText("招待中")).toBeInTheDocument();
  });

  it("スタッフのロールでは開けない", () => {
    renderAdmin(<StaffPage />, { role: "staff" });
    expect(screen.queryByRole("heading", { name: "スタッフ" })).not.toBeInTheDocument();
  });
});
