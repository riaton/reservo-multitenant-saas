import type { Schema } from "@reservo/api-types";
import { useQuery } from "@tanstack/react-query";
import { tenantApi, unwrap } from "../api/client";

export type Tenant = Schema<"Tenant">;
export type Menu = Schema<"Menu">;
export type Slot = Schema<"Slot">;
export type Reservation = Schema<"Reservation">;
export type Staff = Schema<"Staff">;

/** 一覧は最大 maxPages ページまでまとめて取る（店舗の規模なら十分。超えたら画面で知らせる） */
async function allPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>,
  maxPages = 10,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchPage(cursor);
    items.push(...result.items);
    cursor = result.nextCursor;
    if (!cursor) return { items, truncated: false };
  }
  return { items, truncated: true };
}

export const keys = {
  tenant: ["tenant"] as const,
  menus: ["menus"] as const,
  slots: (from: string, to: string) => ["slots", from, to] as const,
  allSlots: ["slots"] as const,
  reservations: (date: string) => ["reservations", date] as const,
  allReservations: ["reservations"] as const,
  staff: ["staff"] as const,
};

export function useTenant() {
  return useQuery({
    queryKey: keys.tenant,
    queryFn: () => unwrap(tenantApi.GET("/v1/tenant")),
    staleTime: 5 * 60_000,
  });
}

export function useMenus() {
  return useQuery({
    queryKey: keys.menus,
    queryFn: () =>
      allPages((cursor) =>
        unwrap(tenantApi.GET("/v1/menus", { params: { query: { includeInactive: true, limit: 100, ...(cursor ? { cursor } : {}) } } })),
      ),
  });
}

export function useSlots(from: string, to: string) {
  return useQuery({
    queryKey: keys.slots(from, to),
    queryFn: () =>
      allPages((cursor) =>
        unwrap(tenantApi.GET("/v1/slots", { params: { query: { from, to, limit: 100, ...(cursor ? { cursor } : {}) } } })),
      ),
  });
}

export function useReservations(date: string) {
  return useQuery({
    queryKey: keys.reservations(date),
    queryFn: () =>
      allPages((cursor) =>
        unwrap(tenantApi.GET("/v1/reservations", { params: { query: { date, limit: 100, ...(cursor ? { cursor } : {}) } } })),
      ),
  });
}

export function useStaff() {
  return useQuery({
    queryKey: keys.staff,
    queryFn: () =>
      allPages((cursor) => unwrap(tenantApi.GET("/v1/staff", { params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } } }))),
  });
}
