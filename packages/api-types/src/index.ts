import type { components, operations, paths } from "./generated.js";

export type { components, operations, paths };

/** スキーマ名から型を取り出す。例：Schema<"Reservation"> */
export type Schema<Name extends keyof components["schemas"]> = components["schemas"][Name];
