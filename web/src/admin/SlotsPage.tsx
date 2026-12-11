import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useMemo, useState } from "react";
import { useUser } from "../auth/AuthProvider";
import { errorMessage, ifMatch, mergePatch, tenantApi, unwrap } from "../api/client";
import { addDays, dayOf, formatDay, formatTime, startOfDayIso, todayIn, zonedIso } from "../lib/time";
import { Badge, Button, Dialog, Field, Loading, Notice, PageHeader } from "../ui/ui";
import { conflictMessage } from "./ReservationsPage";
import { keys, type Menu, type Slot, useMenus, useSlots } from "./queries";
import { useShop } from "./shop";

const DAYS = 7;

export function SlotsPage() {
  const shop = useShop();
  const user = useUser();
  const canEdit = user.role === "manager";
  const today = todayIn(shop.timezone);
  const [start, setStart] = useState(today);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Slot | undefined>();

  const from = startOfDayIso(start, shop.timezone);
  const to = startOfDayIso(addDays(start, DAYS), shop.timezone);
  const slots = useSlots(from, to);
  const menus = useMenus();
  const menuById = useMemo(() => new Map((menus.data?.items ?? []).map((m) => [m.menuId, m])), [menus.data]);

  const days = Array.from({ length: DAYS }, (_, i) => addDays(start, i));
  const byDay = useMemo(() => {
    const groups = new Map<string, Slot[]>();
    for (const slot of slots.data?.items ?? []) {
      const day = dayOf(slot.startAt, shop.timezone);
      groups.set(day, [...(groups.get(day) ?? []), slot]);
    }
    return groups;
  }, [slots.data, shop.timezone]);

  return (
    <>
      <PageHeader
        title="予約枠"
        lead="お客様が予約できる時間です。メニューごとに、開始時刻と受けられる人数を決めます。"
        actions={
          <>
            <div className="date-nav" role="group" aria-label="週の切り替え">
              <Button variant="ghost" aria-label="前の週" onClick={() => setStart(addDays(start, -DAYS))}>
                ←
              </Button>
              <span className="date-range">
                {formatDay(start, shop.timezone)} 〜 {formatDay(addDays(start, DAYS - 1), shop.timezone)}
              </span>
              <Button variant="ghost" aria-label="次の週" onClick={() => setStart(addDays(start, DAYS))}>
                →
              </Button>
              {start !== today ? <Button onClick={() => setStart(today)}>今日から</Button> : null}
            </div>
            {canEdit ? (
              <Button variant="primary" onClick={() => setCreating(true)} disabled={!menus.data?.items.some((m) => m.active)}>
                枠を追加
              </Button>
            ) : null}
          </>
        }
      />

      {menus.data && !menus.data.items.some((m) => m.active) ? (
        <Notice tone="info">先にメニューを登録してください。予約枠はメニューごとに作ります。</Notice>
      ) : null}
      {slots.isPending ? <Loading /> : null}
      {slots.isError ? <Notice>{errorMessage(slots.error)}</Notice> : null}
      {slots.data?.truncated ? <Notice tone="info">枠が多いため、一部だけを表示しています。</Notice> : null}

      {slots.data ? (
        <div className="week">
          {days.map((day) => {
            const list = byDay.get(day) ?? [];
            return (
              <section key={day} className={`day${day === today ? " day-today" : ""}`} aria-label={formatDay(day, shop.timezone)}>
                <h2 className="day-title">{formatDay(day, shop.timezone)}</h2>
                {list.length === 0 ? (
                  <p className="day-empty">枠なし</p>
                ) : (
                  <ul className="slot-list">
                    {list.map((slot) => {
                      const menu = menuById.get(slot.menuId);
                      const full = slot.remaining === 0;
                      const content = (
                        <>
                          <span className="slot-time">{formatTime(slot.startAt, shop.timezone)}</span>
                          <span className="slot-menu">{menu?.name ?? "メニュー"}</span>
                          <span className="slot-meta">
                            {slot.status === "closed" ? (
                              <Badge>停止中</Badge>
                            ) : full ? (
                              <Badge tone="warn">満席</Badge>
                            ) : (
                              <span>
                                予約 {slot.bookedCount}/{slot.capacity}
                              </span>
                            )}
                          </span>
                        </>
                      );
                      return (
                        <li key={slot.slotId}>
                          {canEdit ? (
                            <button type="button" className={`slot slot-${slot.status}`} onClick={() => setEditing(slot)}>
                              {content}
                            </button>
                          ) : (
                            <div className={`slot slot-${slot.status}`}>{content}</div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      ) : null}

      {creating ? (
        <CreateSlotsDialog
          menus={(menus.data?.items ?? []).filter((m) => m.active)}
          timezone={shop.timezone}
          defaultDate={start < today ? today : start}
          onClose={() => setCreating(false)}
        />
      ) : null}
      {editing ? (
        <EditSlotDialog
          key={editing.slotId}
          slot={editing}
          menu={menuById.get(editing.menuId)}
          timezone={shop.timezone}
          onClose={() => setEditing(undefined)}
        />
      ) : null}
    </>
  );
}

/** 枠の追加。同じ時刻の枠を、指定した日数ぶん毎日作れる */
function CreateSlotsDialog({
  menus,
  timezone,
  defaultDate,
  onClose,
}: {
  menus: Menu[];
  timezone: string;
  defaultDate: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [menuId, setMenuId] = useState(menus[0]?.menuId ?? "");
  const [date, setDate] = useState(defaultDate);
  const [times, setTimes] = useState("10:00, 13:00, 15:00");
  const [capacity, setCapacity] = useState(1);
  const [repeatDays, setRepeatDays] = useState(1);
  const [progress, setProgress] = useState<string | undefined>();

  const parsedTimes = times
    .split(/[,、\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const invalidTime = parsedTimes.find((t) => !/^([01]?\d|2[0-3]):[0-5]\d$/.test(t));
  const total = parsedTimes.length * repeatDays;

  const create = useMutation({
    mutationFn: async () => {
      const startAts = Array.from({ length: repeatDays }, (_, i) => addDays(date, i)).flatMap((d) =>
        parsedTimes.map((t) => zonedIso(d, t.padStart(5, "0"), timezone)),
      );
      // 枠は1件ずつ作る（API は1件ずつ受け付ける）。途中で失敗したら、そこまでは作られている
      let done = 0;
      for (const startAt of startAts) {
        setProgress(`${done}/${startAts.length}件 作成済み`);
        await unwrap(tenantApi.POST("/v1/slots", { body: { menuId, startAt, capacity } }));
        done++;
      }
      return done;
    },
    onSettled: () => {
      setProgress(undefined);
      void queryClient.invalidateQueries({ queryKey: keys.allSlots });
    },
    onSuccess: onClose,
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    create.mutate();
  }

  return (
    <Dialog
      open
      title="予約枠を追加"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            やめる
          </Button>
          <Button type="submit" form="create-slots" variant="primary" busy={create.isPending} disabled={!!invalidTime || total === 0}>
            {total}件の枠を作る
          </Button>
        </>
      }
    >
      {create.error ? <Notice>{errorMessage(create.error)}（途中まで作られている場合があります）</Notice> : null}
      {progress ? <Notice tone="info">{progress}</Notice> : null}
      <form id="create-slots" className="stack" onSubmit={submit}>
        <Field label="メニュー">
          {(p) => (
            <select {...p} value={menuId} onChange={(e) => setMenuId(e.target.value)}>
              {menus.map((m) => (
                <option key={m.menuId} value={m.menuId}>
                  {m.name}（{m.durationMinutes}分）
                </option>
              ))}
            </select>
          )}
        </Field>
        <div className="row">
          <Field label="開始日">
            {(p) => <input {...p} type="date" required value={date} onChange={(e) => setDate(e.target.value)} />}
          </Field>
          <Field label="何日分" hint="開始日から毎日">
            {(p) => (
              <input
                {...p}
                type="number"
                min={1}
                max={31}
                value={repeatDays}
                onChange={(e) => setRepeatDays(Math.min(31, Math.max(1, Number(e.target.value) || 1)))}
              />
            )}
          </Field>
        </div>
        <Field label="開始時刻" hint="カンマで区切って複数指定できます（例：10:00, 13:00）" error={invalidTime ? `「${invalidTime}」は時刻の形式ではありません` : undefined}>
          {(p) => <input {...p} required value={times} onChange={(e) => setTimes(e.target.value)} />}
        </Field>
        <Field label="受けられる人数" hint="同じ時間に何人まで予約できるか">
          {(p) => (
            <input
              {...p}
              type="number"
              min={1}
              max={100}
              value={capacity}
              onChange={(e) => setCapacity(Math.min(100, Math.max(1, Number(e.target.value) || 1)))}
            />
          )}
        </Field>
        <p className="muted">時刻は店舗のタイムゾーン（{timezone}）です。</p>
      </form>
    </Dialog>
  );
}

function EditSlotDialog({ slot, menu, timezone, onClose }: { slot: Slot; menu: Menu | undefined; timezone: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [capacity, setCapacity] = useState(slot.capacity);
  const update = useMutation({
    mutationFn: (body: { capacity?: number; status?: Slot["status"] }) =>
      unwrap(
        tenantApi.PATCH("/v1/slots/{slotId}", {
          params: { path: { slotId: slot.slotId }, header: ifMatch(slot.version) },
          headers: mergePatch,
          body,
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.allSlots });
      onClose();
    },
  });

  return (
    <Dialog
      open
      title={`${formatDay(dayOf(slot.startAt, timezone), timezone)} ${formatTime(slot.startAt, timezone)} の枠`}
      onClose={onClose}
      footer={
        <>
          {slot.status === "open" ? (
            <Button variant="ghost" className="push-left" busy={update.isPending} onClick={() => update.mutate({ status: "closed" })}>
              受付を止める
            </Button>
          ) : (
            <Button className="push-left" busy={update.isPending} onClick={() => update.mutate({ status: "open" })}>
              受付を再開する
            </Button>
          )}
          <Button variant="primary" disabled={capacity === slot.capacity} busy={update.isPending} onClick={() => update.mutate({ capacity })}>
            人数を保存
          </Button>
        </>
      }
    >
      {update.error ? <Notice>{conflictMessage(update.error)}</Notice> : null}
      <dl className="details">
        <dt>メニュー</dt>
        <dd>{menu?.name ?? "—"}</dd>
        <dt>時間</dt>
        <dd>
          {formatTime(slot.startAt, timezone)}〜{formatTime(slot.endAt, timezone)}
        </dd>
        <dt>予約</dt>
        <dd>
          {slot.bookedCount}人（残り{slot.remaining}）
        </dd>
      </dl>
      <Field label="受けられる人数" hint={`予約済みの${slot.bookedCount}人より少なくはできません`}>
        {(p) => (
          <input
            {...p}
            type="number"
            min={Math.max(1, slot.bookedCount)}
            max={100}
            value={capacity}
            onChange={(e) => setCapacity(Number(e.target.value) || 1)}
          />
        )}
      </Field>
      {slot.status === "open" ? <p className="muted">受付を止めても、すでに入っている予約はそのまま残ります。</p> : null}
    </Dialog>
  );
}

