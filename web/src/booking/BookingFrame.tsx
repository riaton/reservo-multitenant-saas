import type { Schema } from "@reservo/api-types";
import type { ReactNode } from "react";

/** 予約ページの外枠。お店の名前と紹介文を上に出す */
export function BookingFrame({ shop, children }: { shop?: Schema<"PublicShop">; children: ReactNode }) {
  return (
    <div className="booking">
      <header className="booking-header">
        <div className="booking-header-inner">
          {shop ? (
            <>
              <p className="eyebrow">オンライン予約</p>
              <h1>{shop.name}</h1>
              {shop.description ? <p className="booking-lead">{shop.description}</p> : null}
            </>
          ) : (
            <h1>オンライン予約</h1>
          )}
        </div>
      </header>
      <main className="booking-main">{children}</main>
      <footer className="booking-footer">
        <span className="brand-mark small" aria-hidden>
          R
        </span>
        Reservo で予約を受け付けています
      </footer>
    </div>
  );
}

export function ShopNotFound() {
  return (
    <BookingFrame>
      <section className="booking-card">
        <h2>お店が見つかりません</h2>
        <p>URLが正しいか確認してください。お店が予約の受付を終了している場合もあります。</p>
      </section>
    </BookingFrame>
  );
}
