import { createMenu, getMenu, listMenus, updateMenu } from "./handlers/menus.js";
import { cancelReservation, getReservation, listReservations, updateReservation } from "./handlers/reservations.js";
import { createSlot, getSlot, listSlots, updateSlot } from "./handlers/slots.js";
import { getTenant, updateTenant } from "./handlers/tenant.js";
import type { Route } from "./router.js";

const everyone = ["manager", "staff"] as const;
const managerOnly = ["manager"] as const;

/**
 * テナントAPIの経路と、実行できるロール。api/openapi.yaml の x-reservo-roles と一致させる
 * （test/routes.test.ts で突き合わせている）。
 */
export const tenantApiRoutes: readonly Route[] = [
  { method: "GET", resource: "/v1/tenant", roles: everyone, handler: getTenant },
  { method: "PATCH", resource: "/v1/tenant", roles: managerOnly, handler: updateTenant },

  { method: "GET", resource: "/v1/menus", roles: everyone, handler: listMenus },
  { method: "POST", resource: "/v1/menus", roles: managerOnly, handler: createMenu },
  { method: "GET", resource: "/v1/menus/{menuId}", roles: everyone, handler: getMenu },
  { method: "PATCH", resource: "/v1/menus/{menuId}", roles: managerOnly, handler: updateMenu },

  { method: "GET", resource: "/v1/slots", roles: everyone, handler: listSlots },
  { method: "POST", resource: "/v1/slots", roles: managerOnly, handler: createSlot },
  { method: "GET", resource: "/v1/slots/{slotId}", roles: everyone, handler: getSlot },
  { method: "PATCH", resource: "/v1/slots/{slotId}", roles: managerOnly, handler: updateSlot },

  { method: "GET", resource: "/v1/reservations", roles: everyone, handler: listReservations },
  { method: "GET", resource: "/v1/reservations/{reservationId}", roles: everyone, handler: getReservation },
  { method: "PATCH", resource: "/v1/reservations/{reservationId}", roles: everyone, handler: updateReservation },
  { method: "POST", resource: "/v1/reservations/{reservationId}/cancel", roles: everyone, handler: cancelReservation },
];
