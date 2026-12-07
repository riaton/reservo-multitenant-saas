/**
 * 日時の変換。DBにはUTC（toISOString）で保存し、APIでは店舗のタイムゾーンの時刻として返す。
 */

interface ZonedParts {
  readonly date: string; // 2026-12-05
  readonly time: string; // 14:00
  readonly offset: string; // +09:00
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function zonedParts(date: Date, timeZone: string): ZonedParts & { second: string } {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(date).map((p) => [p.type, p.value]));
  const offset = parts.timeZoneName === "GMT" ? "+00:00" : String(parts.timeZoneName).replace("GMT", "");
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    second: String(parts.second),
    offset,
  };
}

/** 2026-12-05T14:00:00+09:00 の形式にする */
export function toZonedIso(utcIso: string, timeZone: string): string {
  const p = zonedParts(new Date(utcIso), timeZone);
  return `${p.date}T${p.time}:${p.second}${p.offset}`;
}

/** 5分単位で、秒以下が0か */
export function isOnFiveMinuteGrid(date: Date): boolean {
  return date.getTime() % (5 * 60 * 1000) === 0;
}

export const MAX_RANGE_DAYS = 31;
