import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { LogMailer } from "../../services/api/src/lib/mailer.js";
import { publicApiRoutes } from "../../services/api/src/public/routes.js";
import { tenantApiRoutes } from "../../services/api/src/routes.js";
import { staffApiRoutes } from "../../services/api/src/staff/routes.js";
import { createAdminRoutes } from "../../services/admin/src/handlers.js";
import { ADMIN_API_ROUTES, ApiStack, PUBLIC_API_ROUTES, STAFF_API_ROUTES, TENANT_API_ROUTES } from "../lib/api-stack.js";
import { DataStack } from "../lib/data-stack.js";

const spec = parse(readFileSync(fileURLToPath(new URL("../../api/openapi.yaml", import.meta.url)), "utf8")) as {
  paths: Record<string, Record<string, { operationId: string }>>;
};

const ALL_ROUTES = [...TENANT_API_ROUTES, ...STAFF_API_ROUTES, ...PUBLIC_API_ROUTES];

describe("テナントAPIと公開APIの経路", () => {
  it("API Gateway に登録する経路と、Lambdaの実装の経路が一致する", () => {
    const registered = ALL_ROUTES.map((r) => `${r.method} ${r.path}`).sort();
    const implemented = [
      ...tenantApiRoutes,
      ...staffApiRoutes({} as never),
      ...publicApiRoutes({ mailer: new LogMailer(), webBaseUrl: "https://example.invalid" }),
    ]
      .map((r) => `${r.method} ${r.resource}`)
      .sort();
    expect(registered).toEqual(implemented);
  });

  it.each(ALL_ROUTES.map((r) => [`${r.method} ${r.path}`, r] as const))(
    "%s の operationId が仕様と一致する",
    (_, route) => {
      expect(spec.paths[route.path]?.[route.method.toLowerCase()]?.operationId).toBe(route.operationId);
    },
  );

  it("すべての経路にオーソライザーとAPIキーが必須で、Lambdaの呼び出し許可はLambdaごとに1つ", () => {
    const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
    const env = { region: "ap-northeast-1" };
    const data = new DataStack(app, "Data", { env, stage: "test" });
    const template = Template.fromStack(new ApiStack(app, "Api", { env, stage: "test", data }));

    const methods = Object.values(template.findResources("AWS::ApiGateway::Method")) as {
      Properties: { OperationName?: string; AuthorizationType: string; ApiKeyRequired: boolean };
    }[];
    const routedMethods = methods.filter((m) => ALL_ROUTES.some((r) => r.operationId === m.Properties.OperationName));
    expect(routedMethods).toHaveLength(ALL_ROUTES.length);
    for (const m of routedMethods) {
      expect(m.Properties).toMatchObject({ AuthorizationType: "CUSTOM", ApiKeyRequired: true });
    }

    for (const fn of ["TenantApiFunction", "StaffApiFunction", "PublicApiFunction", "AdminApiFunction"]) {
      const permissions = Object.values(template.findResources("AWS::Lambda::Permission")).filter((p) =>
        JSON.stringify(p).includes(fn),
      );
      expect(permissions, fn).toHaveLength(1);
    }

    // 存在しない店舗のslug用のAPIキーは、Free の使用量プランに紐付いている
    template.hasResourceProperties("AWS::ApiGateway::ApiKey", { Value: "reservo-test-unknown-shop-bucket" });
    template.resourceCountIs("AWS::ApiGateway::UsagePlanKey", 1);
  });
});

describe("管理APIの経路", () => {
  it("API Gateway に登録する経路と、Lambdaの実装の経路が一致する", () => {
    const registered = ADMIN_API_ROUTES.map((r) => `${r.method} ${r.path}`).sort();
    const implemented = createAdminRoutes({} as never)
      .map((r) => `${r.method} ${r.resource}`)
      .sort();
    expect(registered).toEqual(implemented);
  });

  it.each(ADMIN_API_ROUTES.map((r) => [`${r.method} ${r.path}`, r] as const))(
    "%s の operationId が仕様と一致する",
    (_, route) => {
      expect(spec.paths[route.path]?.[route.method.toLowerCase()]?.operationId).toBe(route.operationId);
    },
  );
});
