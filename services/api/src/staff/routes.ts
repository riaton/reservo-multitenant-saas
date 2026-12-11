import type { Route } from "../router.js";
import { staffHandlers } from "./handlers.js";
import type { StaffIdentity } from "./identity.js";

const managerOnly = ["manager"] as const;

/** スタッフ管理（/v1/staff）の経路。専用のLambdaが受け持つ（ADR-007） */
export function staffApiRoutes(identity: StaffIdentity): readonly Route[] {
  const h = staffHandlers(identity);
  return [
    { method: "GET", resource: "/v1/staff", roles: managerOnly, handler: h.listStaff },
    { method: "POST", resource: "/v1/staff", roles: managerOnly, handler: h.createStaff },
    { method: "DELETE", resource: "/v1/staff/{userId}", roles: managerOnly, handler: h.deleteStaff },
  ];
}
