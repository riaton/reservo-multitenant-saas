import type { Route } from "../router.js";
import { createPublicHandlers, type PublicHandlerDeps } from "./handlers.js";

const anyone = ["anyone"] as const;

/**
 * 公開API（/public/{slug}）の経路。ログインは不要で、テナントはオーソライザーがslugから特定する。
 * api/openapi.yaml の x-reservo-roles（anyone）と一致させる。
 */
export function publicApiRoutes(deps: PublicHandlerDeps): readonly Route[] {
  const h = createPublicHandlers(deps);
  return [
    { method: "GET", resource: "/public/{slug}", roles: anyone, handler: h.getPublicShop },
    { method: "GET", resource: "/public/{slug}/slots", roles: anyone, handler: h.listPublicSlots },
    { method: "POST", resource: "/public/{slug}/reservations", roles: anyone, handler: h.createPendingReservation },
    {
      method: "POST",
      resource: "/public/{slug}/reservations/{reservationId}/confirm",
      roles: anyone,
      handler: h.confirmReservation,
    },
    {
      method: "POST",
      resource: "/public/{slug}/reservations/{reservationId}/cancel",
      roles: anyone,
      handler: h.cancelReservationByCustomer,
    },
  ];
}
