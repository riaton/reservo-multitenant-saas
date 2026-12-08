import type { Schema } from "@reservo/api-types";
import { zonedParts } from "./time.js";

export type ReservationStatus = Schema<"ReservationStatus">;

/**
 * 予約（AP5、AP6）。
 * - 本体：PK = {tenantId}#RES#{reservationId}, SK = META
 * - 日付別の一覧：GSI1PK = {tenantId}#RESDATE#{店舗の日付}, GSI1SK = {店舗の時刻}#{reservationId}
 */
export interface ReservationItem {
  readonly PK: string;
  readonly SK: "META";
  readonly reservationId: string;
  readonly slotId: string;
  readonly menuId: string;
  readonly menuName?: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly status: ReservationStatus;
  readonly customer: Schema<"Customer">;
  readonly note?: string;
  readonly confirmedAt?: string;
  readonly cancelledAt?: string;
  readonly cancelledBy?: "customer" | "staff";
  readonly cancelReason?: string;
  /** 確認メールのトークンのハッシュ（仮予約のとき） */
  readonly confirmTokenHash?: string;
  /** 確定の期限（ISO）。APIで返す */
  readonly confirmDeadline?: string;
  /** 取り消し用トークンのハッシュ（確定時に発行） */
  readonly cancelTokenHash?: string;
  /** TTL（エポック秒）。仮予約にだけ付け、確定時に取り除く */
  readonly expiresAt?: number;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const reservationKey = (tenantId: string, reservationId: string) => ({
  PK: `${tenantId}#RES#${reservationId}`,
  SK: "META",
});

export function dateIndexKeys(tenantId: string, reservationId: string, startAtUtc: string, timezone: string) {
  const local = zonedParts(new Date(startAtUtc), timezone);
  return { GSI1PK: `${tenantId}#RESDATE#${local.date}`, GSI1SK: `${local.time}#${reservationId}` };
}

