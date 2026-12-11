import type { Schema } from "@reservo/api-types";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useParams } from "react-router";
import { ApiError, errorMessage, publicApi, unwrap } from "../api/client";
import { formatDateTime, formatTime } from "../lib/time";
import { Button, Loading, Notice } from "../ui/ui";
import { BookingFrame, ShopNotFound } from "./BookingFrame";
import { usePublicShop } from "./BookingPage";

type Action = "confirm" | "cancel";

/**
 * メールのリンクから開くページ。トークンは URL のフラグメント（#token=...）にあり、サーバーには送られない。
 * 読み取ったらアドレスバーと履歴から消す。
 * メールのリンクを先読みする仕組みで勝手に確定されないよう、ボタンを押すまで API は呼ばない。
 */
function takeToken(): string | undefined {
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token") ?? undefined;
  if (token) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  return token;
}

const copy: Record<Action, { title: string; lead: string; button: string; done: string; variant: "primary" | "danger" }> = {
  confirm: {
    title: "予約を確定します",
    lead: "内容を確かめて、ボタンを押してください。",
    button: "予約を確定する",
    done: "予約が確定しました",
    variant: "primary",
  },
  cancel: {
    title: "予約を取り消します",
    lead: "取り消すと元に戻せません。",
    button: "予約を取り消す",
    done: "予約を取り消しました",
    variant: "danger",
  },
};

function failureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "token-invalid":
        return "このリンクは使えません。メールに書かれたリンクをそのまま開いてください。";
      case "reservation-expired":
        return "確定の期限が過ぎたため、仮予約は取り消されました。お手数ですが、もう一度予約してください。";
      case "invalid-state":
        return "この予約はすでに取り消されています。";
      case "slot-full":
        return "申し訳ありません。確定の前に枠が埋まってしまいました。別の時間で予約してください。";
      case "not-found":
        return "予約が見つかりません。";
    }
  }
  return errorMessage(error);
}

export function TokenActionPage({ action }: { action: Action }) {
  const { slug = "", reservationId = "" } = useParams();
  const shop = usePublicShop(slug);
  const [token] = useState(takeToken);

  const run = useMutation({
    mutationFn: () =>
      unwrap(
        action === "confirm"
          ? publicApi.POST("/public/{slug}/reservations/{reservationId}/confirm", {
              params: { path: { slug, reservationId } },
              body: { token: token ?? "" },
            })
          : publicApi.POST("/public/{slug}/reservations/{reservationId}/cancel", {
              params: { path: { slug, reservationId } },
              body: { token: token ?? "" },
            }),
      ),
  });

  if (shop.isPending) return <BookingFrame><Loading /></BookingFrame>;
  if (shop.error instanceof ApiError && shop.error.status === 404) return <ShopNotFound />;
  const tz = shop.data?.timezone ?? "Asia/Tokyo";
  const text = copy[action];

  return (
    <BookingFrame {...(shop.data ? { shop: shop.data } : {})}>
      <section className="booking-card" aria-live="polite">
        {run.data ? (
          <Result reservation={run.data} title={text.done} tz={tz} action={action} />
        ) : (
          <>
            <h2>{text.title}</h2>
            {!token ? (
              <Notice>リンクが途中で切れているようです。メールに書かれたリンクをそのまま開いてください。</Notice>
            ) : (
              <>
                <p>{text.lead}</p>
                {run.error ? <Notice>{failureMessage(run.error)}</Notice> : null}
                <Button variant={text.variant} className="btn-block" busy={run.isPending} onClick={() => run.mutate()}>
                  {text.button}
                </Button>
              </>
            )}
          </>
        )}
      </section>
      {run.data && action === "confirm" && shop.data ? (
        <p className="center muted">
          <a href={`/r/${shop.data.slug}`}>ほかの予約をする</a>
        </p>
      ) : null}
    </BookingFrame>
  );
}

function Result({
  reservation,
  title,
  tz,
  action,
}: {
  reservation: Schema<"PublicReservation">;
  title: string;
  tz: string;
  action: Action;
}) {
  return (
    <div className="booking-done">
      <p className={`result-mark ${action === "confirm" ? "result-good" : "result-neutral"}`} aria-hidden>
        {action === "confirm" ? "✓" : "—"}
      </p>
      <h2>{title}</h2>
      <dl className="summary">
        <dt>お店</dt>
        <dd>{reservation.shopName}</dd>
        <dt>日時</dt>
        <dd>
          {formatDateTime(reservation.startAt, tz)}〜{formatTime(reservation.endAt, tz)}
        </dd>
        <dt>メニュー</dt>
        <dd>{reservation.menuName}</dd>
      </dl>
      {action === "confirm" ? <p className="muted">取り消すときは、確定のメールに書かれたリンクから手続きできます。</p> : null}
    </div>
  );
}
