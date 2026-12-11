import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../src/App";
import { BookingPage } from "../src/booking/BookingPage";
import { TokenActionPage } from "../src/booking/TokenActionPage";

const SHOP = { slug: "salon-a", name: "ヘアサロンA", timezone: "Asia/Tokyo", description: "駅から3分" };
const MENU = { menuId: "01JDQAAAAAAAAAAAAAAAAAAAAA", name: "カット", durationMinutes: 60, priceJpy: 4400 };
const SLOT = {
  slotId: "01JDQBBBBBBBBBBBBBBBBBBBBB",
  startAt: "2099-12-05T14:00:00+09:00",
  endAt: "2099-12-05T15:00:00+09:00",
  remaining: 1,
  menu: MENU,
};

type Handler = (request: Request) => Response | Promise<Response>;
let routes: Record<string, Handler>;
const requests: Request[] = [];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": status >= 400 ? "application/problem+json" : "application/json" } });

beforeEach(() => {
  requests.length = 0;
  routes = {
    "GET /public/salon-a": () => json(200, SHOP),
    "GET /public/salon-a/slots": () => json(200, { items: [SLOT] }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: Request) => {
      requests.push(input.clone());
      const url = new URL(input.url);
      const handler = routes[`${input.method} ${url.pathname}`];
      return handler ? handler(input) : json(404, { type: "https://docs.reservo.app/problems/not-found", title: "見つかりません", status: 404 });
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

function renderAt(path: string, routeTable: { path: string; element: React.ReactNode }[]) {
  const router = createMemoryRouter(routeTable, { initialEntries: [path] });
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("予約ページ", () => {
  it("メニューと時間を選び、情報を入れると仮予約になり、確認メールの案内が出る", async () => {
    const user = userEvent.setup();
    routes["POST /public/salon-a/reservations"] = () =>
      json(202, { reservationId: "01JDQDDDDDDDDDDDDDDDDDDDDD", status: "pending", expiresAt: "2099-12-04T15:00:00+09:00" });

    renderAt("/r/salon-a", [{ path: "/r/:slug", element: <BookingPage /> }]);

    expect(await screen.findByRole("heading", { name: "ヘアサロンA" })).toBeInTheDocument();
    // メニューが1つなら選ばれた状態で、日時がすぐに選べる
    await user.click(await screen.findByRole("button", { name: /14:00/ }));
    await user.type(screen.getByLabelText("お名前"), "山田 花子");
    await user.type(screen.getByLabelText("メールアドレス"), "hanako@example.com");
    await user.type(screen.getByLabelText("電話番号（任意）"), "090-1234-5678");
    await user.click(screen.getByRole("button", { name: "確認メールを受け取る" }));

    expect(await screen.findByRole("heading", { name: "確認メールを送りました" })).toBeInTheDocument();
    const post = requests.find((r) => r.method === "POST");
    expect(post?.headers.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(await post?.json()).toEqual({
      slotId: SLOT.slotId,
      customer: { name: "山田 花子", email: "hanako@example.com", phone: "+819012345678" },
    });
  });

  it("送信の間に満席になったら、時間を選び直すよう案内する", async () => {
    const user = userEvent.setup();
    routes["POST /public/salon-a/reservations"] = () =>
      json(409, { type: "https://docs.reservo.app/problems/slot-full", title: "満席です", status: 409 });

    renderAt("/r/salon-a", [{ path: "/r/:slug", element: <BookingPage /> }]);
    await user.click(await screen.findByRole("button", { name: /14:00/ }));
    await user.type(screen.getByLabelText("お名前"), "山田");
    await user.type(screen.getByLabelText("メールアドレス"), "y@example.com");
    await user.click(screen.getByRole("button", { name: "確認メールを受け取る" }));

    expect(await screen.findByText(/ちょうど埋まってしまいました/)).toBeInTheDocument();
  });

  it("存在しないお店は「見つかりません」", async () => {
    renderAt("/r/nope", [{ path: "/r/:slug", element: <BookingPage /> }]);
    expect(await screen.findByRole("heading", { name: "お店が見つかりません" })).toBeInTheDocument();
  });
});

describe("メールのリンクから開くページ", () => {
  const RES = "01JDQDDDDDDDDDDDDDDDDDDDDD";

  it("トークンはフラグメントから読んでアドレスバーから消し、ボタンを押すまで API を呼ばない", async () => {
    const user = userEvent.setup();
    routes[`POST /public/salon-a/reservations/${RES}/confirm`] = () =>
      json(200, {
        reservationId: RES,
        status: "confirmed",
        startAt: SLOT.startAt,
        endAt: SLOT.endAt,
        menuName: "カット",
        shopName: "ヘアサロンA",
      });
    window.history.replaceState(null, "", `/r/salon-a/${RES}/confirm#token=secret-token`);

    renderAt(`/r/salon-a/${RES}/confirm`, [{ path: "/r/:slug/:reservationId/confirm", element: <TokenActionPage action="confirm" /> }]);

    const button = await screen.findByRole("button", { name: "予約を確定する" });
    expect(window.location.hash).toBe("");
    expect(requests.some((r) => r.method === "POST")).toBe(false);

    await user.click(button);
    expect(await screen.findByRole("heading", { name: "予約が確定しました" })).toBeInTheDocument();
    const post = requests.find((r) => r.method === "POST");
    expect(await post?.json()).toEqual({ token: "secret-token" });
  });

  it("期限切れは、もう一度予約するよう案内する", async () => {
    const user = userEvent.setup();
    routes[`POST /public/salon-a/reservations/${RES}/confirm`] = () =>
      json(409, { type: "https://docs.reservo.app/problems/reservation-expired", title: "期限切れ", status: 409 });
    window.history.replaceState(null, "", `/r/salon-a/${RES}/confirm#token=t`);

    renderAt(`/r/salon-a/${RES}/confirm`, [{ path: "/r/:slug/:reservationId/confirm", element: <TokenActionPage action="confirm" /> }]);
    await user.click(await screen.findByRole("button", { name: "予約を確定する" }));
    await waitFor(() => expect(screen.getByText(/確定の期限が過ぎた/)).toBeInTheDocument());
  });

  it("トークンが無ければボタンを出さない", async () => {
    window.history.replaceState(null, "", `/r/salon-a/${RES}/cancel`);
    renderAt(`/r/salon-a/${RES}/cancel`, [{ path: "/r/:slug/:reservationId/cancel", element: <TokenActionPage action="cancel" /> }]);
    expect(await screen.findByText(/リンクが途中で切れているようです/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "予約を取り消す" })).not.toBeInTheDocument();
  });
});
