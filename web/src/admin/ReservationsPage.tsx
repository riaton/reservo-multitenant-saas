import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { errorMessage, ifMatch, mergePatch, tenantApi, unwrap } from "../api/client";
import { formatPhone } from "../booking/phone";
import { addDays, formatDateTime, formatDay, formatTime, startOfDayIso, todayIn } from "../lib/time";
import { Badge, Button, Dialog, Empty, Field, Loading, Notice, PageHeader, type Tone } from "../ui/ui";
import { keys, type Reservation, type Tenant, useMenus, useReservations, useSlots } from "./queries";
import { useShop } from "./shop";

export const reservationStatus: Record<Reservation["status"], { label: string; tone: Tone }> = {
  pending: { label: "確認待ち", tone: "warn" },
  confirmed: { label: "確定", tone: "good" },
  cancelled: { label: "キャンセル", tone: "neutral" },
};

export function ReservationsPage() {
  const shop = useShop();
  const today = todayIn(shop.timezone);
  const [date, setDate] = useState(today);
  const [showCancelled, setShowCancelled] = useState(false);
  const [selected, setSelected] = useState<Reservation | undefined>();
  const reservations = useReservations(date);

  const items = reservations.data?.items ?? [];
  const visible = items.filter((r) => showCancelled || r.status !== "cancelled");
  const counts = {
    confirmed: items.filter((r) => r.status === "confirmed").length,
    pending: items.filter((r) => r.status === "pending").length,
    cancelled: items.filter((r) => r.status === "cancelled").length,
  };

  return (
    <>
      <PageHeader
        title="予約"
        lead={`${formatDay(date, shop.timezone)}${date === today ? "（今日）" : ""}の予約です。`}
        actions={
          <div className="date-nav" role="group" aria-label="日付の切り替え">
            <Button variant="ghost" aria-label="前の日" onClick={() => setDate(addDays(date, -1))}>
              ←
            </Button>
            <input type="date" aria-label="日付" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} />
            <Button variant="ghost" aria-label="次の日" onClick={() => setDate(addDays(date, 1))}>
              →
            </Button>
            {date !== today ? <Button onClick={() => setDate(today)}>今日</Button> : null}
          </div>
        }
      />

      <dl className="stats">
        <div>
          <dt>確定</dt>
          <dd>{counts.confirmed}</dd>
        </div>
        <div>
          <dt>確認待ち</dt>
          <dd>{counts.pending}</dd>
        </div>
        <div>
          <dt>キャンセル</dt>
          <dd>{counts.cancelled}</dd>
        </div>
      </dl>

      <div className="toolbar">
        <label className="check">
          <input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} />
          キャンセルも表示する
        </label>
      </div>

      {reservations.isPending ? <Loading /> : null}
      {reservations.isError ? <Notice>{errorMessage(reservations.error)}</Notice> : null}
      {reservations.data && visible.length === 0 ? (
        <Empty title="この日の予約はありません">予約ページから予約が入ると、ここに表示されます。</Empty>
      ) : null}
      {visible.length > 0 ? (
        <ol className="timeline">
          {visible.map((r) => (
            <li key={r.reservationId}>
              <button type="button" className={`timeline-item status-${r.status}`} onClick={() => setSelected(r)}>
                <span className="timeline-time">
                  {formatTime(r.startAt, shop.timezone)}
                  <small>〜{formatTime(r.endAt, shop.timezone)}</small>
                </span>
                <span className="timeline-main">
                  <span className="timeline-title">{r.customer.name} 様</span>
                  <span className="timeline-sub">{r.menuName ?? "メニュー"}</span>
                </span>
                <Badge tone={reservationStatus[r.status].tone}>{reservationStatus[r.status].label}</Badge>
              </button>
            </li>
          ))}
        </ol>
      ) : null}

      {selected ? (
        <ReservationDialog
          key={selected.reservationId}
          reservation={selected}
          shop={shop}
          onClose={() => setSelected(undefined)}
          onChanged={setSelected}
        />
      ) : null}
    </>
  );
}

function ReservationDialog({
  reservation,
  shop,
  onClose,
  onChanged,
}: {
  reservation: Reservation;
  shop: Tenant;
  onClose: () => void;
  onChanged: (r: Reservation) => void;
}) {
  const queryClient = useQueryClient();
  const [note, setNote] = useState(reservation.note ?? "");
  const [mode, setMode] = useState<"view" | "cancel" | "move">("view");
  const [reason, setReason] = useState("");
  const [slotId, setSlotId] = useState("");
  const tz = shop.timezone;

  const after = (updated: Reservation) => {
    onChanged(updated);
    setMode("view");
    void queryClient.invalidateQueries({ queryKey: keys.allReservations });
    void queryClient.invalidateQueries({ queryKey: keys.allSlots });
  };

  const save = useMutation({
    mutationFn: (body: { note?: string; slotId?: string }) =>
      unwrap(
        tenantApi.PATCH("/v1/reservations/{reservationId}", {
          params: { path: { reservationId: reservation.reservationId }, header: ifMatch(reservation.version) },
          headers: mergePatch,
          body,
        }),
      ),
    onSuccess: after,
  });
  const cancel = useMutation({
    mutationFn: () =>
      unwrap(
        tenantApi.POST("/v1/reservations/{reservationId}/cancel", {
          params: { path: { reservationId: reservation.reservationId }, header: ifMatch(reservation.version) },
          body: reason.trim() ? { reason: reason.trim() } : {},
        }),
      ),
    onSuccess: after,
  });

  const active = reservation.status !== "cancelled";
  const error = save.error ?? cancel.error;

  return (
    <Dialog
      open
      title={`${reservation.customer.name} 様の予約`}
      onClose={onClose}
      footer={
        mode === "cancel" ? (
          <>
            <Button variant="ghost" onClick={() => setMode("view")}>
              戻る
            </Button>
            <Button variant="danger" busy={cancel.isPending} onClick={() => cancel.mutate()}>
              キャンセルする
            </Button>
          </>
        ) : mode === "move" ? (
          <>
            <Button variant="ghost" onClick={() => setMode("view")}>
              戻る
            </Button>
            <Button variant="primary" disabled={!slotId} busy={save.isPending} onClick={() => save.mutate({ slotId })}>
              この枠に変更する
            </Button>
          </>
        ) : active ? (
          <>
            <Button variant="ghost" className="push-left" onClick={() => setMode("cancel")}>
              キャンセル…
            </Button>
            <Button onClick={() => setMode("move")}>日時を変更…</Button>
            <Button
              variant="primary"
              disabled={note === (reservation.note ?? "")}
              busy={save.isPending}
              onClick={() => save.mutate({ note })}
            >
              ご要望・メモを保存
            </Button>
          </>
        ) : undefined
      }
    >
      {error ? <Notice>{conflictMessage(error)}</Notice> : null}
      <dl className="details">
        <dt>状態</dt>
        <dd>
          <Badge tone={reservationStatus[reservation.status].tone}>{reservationStatus[reservation.status].label}</Badge>
          {reservation.status === "cancelled" && reservation.cancelledBy ? (
            <span className="muted">（{reservation.cancelledBy === "customer" ? "お客様" : "お店"}が取り消し）</span>
          ) : null}
        </dd>
        <dt>日時</dt>
        <dd>
          {formatDateTime(reservation.startAt, tz)}〜{formatTime(reservation.endAt, tz)}
        </dd>
        <dt>メニュー</dt>
        <dd>{reservation.menuName ?? "—"}</dd>
        <dt>メール</dt>
        <dd>
          <a href={`mailto:${reservation.customer.email}`}>{reservation.customer.email}</a>
        </dd>
        {reservation.customer.phone ? (
          <>
            <dt>電話</dt>
            <dd>
              <a href={`tel:${reservation.customer.phone}`}>{formatPhone(reservation.customer.phone)}</a>
            </dd>
          </>
        ) : null}
        {reservation.cancelReason ? (
          <>
            <dt>理由</dt>
            <dd>{reservation.cancelReason}</dd>
          </>
        ) : null}
      </dl>

      {mode === "view" && active ? (
        <Field label="ご要望・メモ" hint="予約のときにお客様が書いた内容です。お店で書き足すこともできます">
          {(p) => <textarea {...p} rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
      ) : null}
      {mode === "cancel" ? (
        <Field label="キャンセルの理由（任意）">
          {(p) => <input {...p} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />}
        </Field>
      ) : null}
      {mode === "move" ? <SlotPicker reservation={reservation} shop={shop} value={slotId} onChange={setSlotId} /> : null}
    </Dialog>
  );
}

/** 同じメニューで、空きのある受付中の枠（今日から14日間）から選ぶ */
function SlotPicker({
  reservation,
  shop,
  value,
  onChange,
}: {
  reservation: Reservation;
  shop: Tenant;
  value: string;
  onChange: (slotId: string) => void;
}) {
  const today = todayIn(shop.timezone);
  const from = startOfDayIso(today, shop.timezone);
  const to = startOfDayIso(addDays(today, 14), shop.timezone);
  const slots = useSlots(from, to);
  const menus = useMenus();
  const now = Date.now();
  const options = useMemo(
    () =>
      (slots.data?.items ?? []).filter(
        (s) =>
          s.menuId === reservation.menuId &&
          s.status === "open" &&
          s.remaining > 0 &&
          s.slotId !== reservation.slotId &&
          new Date(s.startAt).getTime() > now,
      ),
    [slots.data, reservation, now],
  );
  const menuName = menus.data?.items.find((m) => m.menuId === reservation.menuId)?.name ?? reservation.menuName;

  if (slots.isPending) return <Loading label="空いている枠を探しています" />;
  if (slots.isError) return <Notice>{errorMessage(slots.error)}</Notice>;
  if (options.length === 0) return <Empty title="変更できる枠がありません">{menuName}の空いている枠を、予約枠の画面で作ってください。</Empty>;
  return (
    <fieldset className="choice-list">
      <legend>変更先の枠（{menuName}、14日先まで）</legend>
      {options.map((s) => (
        <label key={s.slotId} className="choice">
          <input type="radio" name="slot" value={s.slotId} checked={value === s.slotId} onChange={() => onChange(s.slotId)} />
          <span>
            {formatDateTime(s.startAt, shop.timezone)}〜{formatTime(s.endAt, shop.timezone)}
          </span>
          <span className="muted">残り{s.remaining}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** 412 は「他の人が先に更新した」なので、閉じて開き直してもらう */
export function conflictMessage(error: unknown): string {
  const message = errorMessage(error);
  return (error as { status?: number }).status === 412 ? `${message}。いったん閉じて、開き直してください。` : message;
}
