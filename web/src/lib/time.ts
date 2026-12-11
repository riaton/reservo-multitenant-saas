/**
 * 日時は店舗のタイムゾーンで見せる（API は店舗のタイムゾーンのオフセット付きで返す）。
 * 見ている人の端末のタイムゾーンには依存させない。
 */

function parts(date: Date, timeZone: string) {
  const values = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  };
}

/** そのタイムゾーンの、ある瞬間の UTC からのずれ（分） */
export function offsetMinutes(date: Date, timeZone: string): number {
  const p = parts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

const pad = (n: number) => String(n).padStart(2, "0");

function formatOffset(minutes: number): string {
  const sign = minutes >= 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 店舗のタイムゾーンでの日付（YYYY-MM-DD）と時刻（HH:mm）を、オフセット付きの ISO 8601 にする */
export function zonedIso(date: string, time: string, timeZone: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const wallAsUtc = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, hh ?? 0, mm ?? 0);
  // 夏時間の境目でもずれないよう、求めた瞬間のオフセットでもう一度合わせる
  let offset = offsetMinutes(new Date(wallAsUtc), timeZone);
  offset = offsetMinutes(new Date(wallAsUtc - offset * 60000), timeZone);
  return `${date}T${pad(hh ?? 0)}:${pad(mm ?? 0)}:00${formatOffset(offset)}`;
}

/** 店舗のタイムゾーンでの、その日の始まり（00:00）の ISO 8601 */
export const startOfDayIso = (date: string, timeZone: string) => zonedIso(date, "00:00", timeZone);

/** 店舗のタイムゾーンでの今日（YYYY-MM-DD） */
export function todayIn(timeZone: string, now = new Date()): string {
  const p = parts(now, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** YYYY-MM-DD に日数を足す（タイムゾーンに関係なく暦の上で数える） */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function formatTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("ja-JP", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}

export function formatDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("ja-JP", { timeZone, month: "long", day: "numeric", weekday: "short" }).format(new Date(iso));
}

export function formatDateTime(iso: string, timeZone: string): string {
  return `${formatDate(iso, timeZone)} ${formatTime(iso, timeZone)}`;
}

/** YYYY-MM-DD（店舗のタイムゾーンの暦日）を「12月5日（金）」の形にする */
export function formatDay(date: string, timeZone: string): string {
  return formatDate(startOfDayIso(date, timeZone), timeZone);
}

/** その瞬間が、店舗のタイムゾーンで何日か（YYYY-MM-DD） */
export function dayOf(iso: string, timeZone: string): string {
  return todayIn(timeZone, new Date(iso));
}

export const formatYen = (value: number) => new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY" }).format(value);
