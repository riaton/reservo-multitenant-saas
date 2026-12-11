import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { LogMailer } from "../src/lib/mailer.js";
import { publicApiRoutes } from "../src/public/routes.js";
import { tenantApiRoutes } from "../src/routes.js";
import { staffApiRoutes } from "../src/staff/routes.js";

/** 実装したテナントAPIの経路とロールが、API仕様（api/openapi.yaml）と一致していることを確かめる */
const spec = parse(readFileSync(fileURLToPath(new URL("../../../api/openapi.yaml", import.meta.url)), "utf8")) as {
  paths: Record<string, Record<string, { "x-reservo-roles"?: string[]; operationId: string }>>;
};

const allRoutes = [
  ...tenantApiRoutes,
  ...staffApiRoutes({} as never),
  ...publicApiRoutes({ mailer: new LogMailer(), webBaseUrl: "https://example.invalid" })];

describe("テナントAPIと公開APIの経路", () => {
  it.each(allRoutes.map((r) => [`${r.method} ${r.resource}`, r] as const))(
    "%s のロールが仕様の x-reservo-roles と一致する",
    (_, route) => {
      const operation = spec.paths[route.resource]?.[route.method.toLowerCase()];
      expect(operation, "仕様に無い経路です").toBeDefined();
      expect([...route.roles].sort()).toEqual([...(operation?.["x-reservo-roles"] ?? [])].sort());
    },
  );
});
