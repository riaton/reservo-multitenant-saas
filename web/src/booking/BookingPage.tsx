import type { Schema } from "@reservo/api-types";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useMemo, useState } from "react";
import { useParams } from "react-router";
import { ApiError, errorMessage, publicApi, unwrap } from "../api/client";
import { addDays, dayOf, formatDateTime, formatDay, formatTime, formatYen, startOfDayIso, todayIn } from "../lib/time";
import { Button, Empty, Field, Loading, Notice } from "../ui/ui";
import { BookingFrame, ShopNotFound } from "./BookingFrame";
import { toE164 } from "./phone";

type PublicSlot = Schema<"PublicSlot">;
type Shop = Schema<"PublicShop">;
type Pending = Schema<"PendingReservation">;

const DAYS_AHEAD = 14;

export function usePublicShop(slug: string) {
  return useQuery({
    queryKey: ["public-shop", slug],
    queryFn: () => unwrap(publicApi.GET("/public/{slug}", { params: { path: { slug } } })),
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
}

export function BookingPage() {
  const { slug = "" } = useParams();
  const shop = usePublicShop(slug);

  if (shop.isPending) return <BookingFrame><Loading /></BookingFrame>;
  if (shop.error instanceof ApiError && shop.error.status === 404) return <ShopNotFound />;
  if (shop.isError) return <BookingFrame><Notice>{errorMessage(shop.error)}</Notice></BookingFrame>;
  return <Booking shop={shop.data} />;
}

function Booking({ shop }: { shop: Shop }) {
  const tz = shop.timezone;
  const today = todayIn(tz);
  const slots = useQuery({
    queryKey: ["public-slots", shop.slug, today],
    queryFn: async () => {
      const items: PublicSlot[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await unwrap(
          publicApi.GET("/public/{slug}/slots", {
            params: {
              path: { slug: shop.slug },
              query: {
                from: new Date().toISOString(),
                to: startOfDayIso(addDays(today, DAYS_AHEAD), tz),
                limit: 100,
                ...(cursor ? { cursor } : {}),
              },
            },
          }),
        );
        items.push(...result.items);
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      return items;
    },
  });

  const [menuId, setMenuId] = useState<string | undefined>();
  const [day, setDay] = useState<string | undefined>();
  const [slot, setSlot] = useState<PublicSlot | undefined>();
  const [pending, setPending] = useState<{ pending: Pending; slot: PublicSlot; email: string } | undefined>();

  const menus = useMemo(() => {
    const map = new Map<string, PublicSlot["menu"]>();
    for (const s of slots.data ?? []) map.set(s.menu.menuId, s.menu);
    return [...map.values()];
  }, [slots.data]);
  const selectedMenu = menus.find((m) => m.menuId === menuId) ?? (menus.length === 1 ? menus[0] : undefined);
  const menuSlots = (slots.data ?? []).filter((s) => s.menu.menuId === selectedMenu?.menuId);
  const days = [...new Set(menuSlots.map((s) => dayOf(s.startAt, tz)))];
  const selectedDay = day && days.includes(day) ? day : days[0];
  const daySlots = menuSlots.filter((s) => dayOf(s.startAt, tz) === selectedDay);

  if (pending) {
    return (
      <BookingFrame shop={shop}>
        <section className="booking-card booking-done" aria-live="polite">
          <p className="eyebrow">あと少しで予約完了です</p>
          <h2>確認メールを送りました</h2>
          <p>
            <strong>{pending.email}</strong> に届いたメールのリンクを開いて、予約を確定してください。
          </p>
          <SlotSummary slot={pending.slot} tz={tz} />
          <Notice tone="info">
            {formatDateTime(pending.pending.expiresAt, tz)}までに確定しないと、仮予約は取り消されます。メールが届かないときは、迷惑メールのフォルダも確認してください。
          </Notice>
        </section>
      </BookingFrame>
    );
  }

  return (
    <BookingFrame shop={shop}>
      {slots.isPending ? <Loading label="空いている時間を探しています" /> : null}
      {slots.isError ? <Notice>{errorMessage(slots.error)}</Notice> : null}
      {slots.data && menus.length === 0 ? (
        <Empty title="いま予約できる枠がありません">{DAYS_AHEAD}日先までの空きがありません。時間をおいて、もう一度ご確認ください。</Empty>
      ) : null}

      {menus.length > 0 && !slot ? (
        <>
          <section className="booking-step" aria-labelledby="step-menu">
            <h2 id="step-menu">
              <span className="step-no">1</span>メニューを選ぶ
            </h2>
            <div className="menu-cards">
              {menus.map((m) => (
                <button
                  key={m.menuId}
                  type="button"
                  className={`menu-card${selectedMenu?.menuId === m.menuId ? " selected" : ""}`}
                  aria-pressed={selectedMenu?.menuId === m.menuId}
                  onClick={() => {
                    setMenuId(m.menuId);
                    setDay(undefined);
                  }}
                >
                  <span className="menu-card-name">{m.name}</span>
                  <span className="menu-card-meta">
                    {m.durationMinutes}分 · {formatYen(m.priceJpy)}
                  </span>
                  {m.description ? <span className="menu-card-desc">{m.description}</span> : null}
                </button>
              ))}
            </div>
          </section>

          {selectedMenu ? (
            <section className="booking-step" aria-labelledby="step-time">
              <h2 id="step-time">
                <span className="step-no">2</span>日時を選ぶ
              </h2>
              <div className="day-tabs" role="tablist" aria-label="日付">
                {days.map((d) => (
                  <button
                    key={d}
                    type="button"
                    role="tab"
                    aria-selected={d === selectedDay}
                    className={`day-tab${d === selectedDay ? " selected" : ""}`}
                    onClick={() => setDay(d)}
                  >
                    {formatDay(d, tz)}
                  </button>
                ))}
              </div>
              <div className="time-grid" role="tabpanel">
                {daySlots.map((s) => (
                  <button key={s.slotId} type="button" className="time-button" onClick={() => setSlot(s)}>
                    <span>{formatTime(s.startAt, tz)}</span>
                    {s.remaining <= 2 ? <small>残り{s.remaining}</small> : null}
                  </button>
                ))}
              </div>
            </section>
          ) : null}
        </>
      ) : null}

      {slot ? (
        <CustomerForm
          shop={shop}
          slot={slot}
          onBack={() => setSlot(undefined)}
          onDone={(p, email) => setPending({ pending: p, slot, email })}
          onSlotGone={() => {
            setSlot(undefined);
            void slots.refetch();
          }}
        />
      ) : null}
    </BookingFrame>
  );
}

export function SlotSummary({ slot, tz }: { slot: Pick<PublicSlot, "startAt" | "endAt"> & { menu: { name: string } }; tz: string }) {
  return (
    <dl className="summary">
      <dt>日時</dt>
      <dd>
        {formatDateTime(slot.startAt, tz)}〜{formatTime(slot.endAt, tz)}
      </dd>
      <dt>メニュー</dt>
      <dd>{slot.menu.name}</dd>
    </dl>
  );
}

function CustomerForm({
  shop,
  slot,
  onBack,
  onDone,
  onSlotGone,
}: {
  shop: Shop;
  slot: PublicSlot;
  onBack: () => void;
  onDone: (pending: Pending, email: string) => void;
  onSlotGone: () => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [note, setNote] = useState("");
  // 送信をやり直しても予約が二重にならないよう、このフォームの間は同じキーを使う
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const phoneE164 = phone.trim() ? toE164(phone) : undefined;
  const phoneInvalid = phone.trim() !== "" && !phoneE164;

  const submit = useMutation({
    mutationFn: () =>
      unwrap(
        publicApi.POST("/public/{slug}/reservations", {
          params: { path: { slug: shop.slug }, header: { "Idempotency-Key": idempotencyKey } },
          body: {
            slotId: slot.slotId,
            customer: { name: name.trim(), email: email.trim(), ...(phoneE164 ? { phone: phoneE164 } : {}) },
            ...(note.trim() ? { note: note.trim() } : {}),
          },
        }),
      ),
    onSuccess: (pending) => onDone(pending, email.trim()),
  });

  const gone = submit.error instanceof ApiError && ["slot-full", "slot-closed", "not-found"].includes(submit.error.code);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!phoneInvalid) submit.mutate();
  }

  return (
    <section className="booking-step" aria-labelledby="step-customer">
      <h2 id="step-customer">
        <span className="step-no">3</span>お客様の情報
      </h2>
      <div className="booking-card">
        <SlotSummary slot={slot} tz={shop.timezone} />
        <button type="button" className="link-button" onClick={onBack}>
          日時を選び直す
        </button>
      </div>
      {submit.error ? (
        <Notice>
          {gone ? "申し訳ありません。この時間はちょうど埋まってしまいました。別の時間を選んでください。" : errorMessage(submit.error)}
          {gone ? (
            <>
              {" "}
              <button type="button" className="link-button" onClick={onSlotGone}>
                時間を選び直す
              </button>
            </>
          ) : null}
        </Notice>
      ) : null}
      <form className="stack booking-form" onSubmit={handleSubmit}>
        <Field label="お名前">
          {(p) => <input {...p} required maxLength={50} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="メールアドレス" hint="予約を確定するためのメールが届きます">
          {(p) => <input {...p} type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
        <Field label="電話番号（任意）" error={phoneInvalid ? "電話番号の形式を確認してください（例：090-1234-5678）" : undefined}>
          {(p) => <input {...p} type="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />}
        </Field>
        <Field label="ご要望（任意）">
          {(p) => <textarea {...p} rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
        <Button type="submit" variant="primary" busy={submit.isPending} className="btn-block">
          確認メールを受け取る
        </Button>
        <p className="muted small">送信すると仮予約になります。メールのリンクを開くと予約が確定します。</p>
      </form>
    </section>
  );
}
