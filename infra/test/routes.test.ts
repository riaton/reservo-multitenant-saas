import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { tenantApiRoutes } from "../../services/api/src/routes.js";
import { ApiStack, TENANT_API_ROUTES } from "../lib/api-stack.js";
import { DataStack } from "../lib/data-stack.js";

const spec = parse(readFileSync(fileURLToPath(new URL("../../api/openapi.yaml", import.meta.url)), "utf8")) as {
  paths: Record<string, Record<string, { operationId: string }>>;
};

describe("テナントAPIの経路", () => {
  it("API Gateway に登録する経路と、Lambdaの実装の経路が一致する", () => {
    const registered = TENANT_API_ROUTES.map((r) => `${r.method} ${r.path}`).sort();
    const implemented = tenantApiRoutes.map((r) => `${r.method} ${r.resource}`).sort();
    expect(registered).toEqual(implemented);
  });

  it.each(TENANT_API_ROUTES.map((r) => [`${r.method} ${r.path}`, r] as const))(
    "%s の operationId が仕様と一致する",
    (_, route) => {
      expect(spec.paths[route.path]?.[route.method.toLowerCase()]?.operationId).toBe(route.operationId);
    },
  );

  it("すべての経路にオーソライザーとAPIキーが必須で、Lambdaの呼び出し許可はAPI全体で1つ", () => {
    const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
    const env = { region: "ap-northeast-1" };
    const data = new DataStack(app, "Data", { env, stage: "test" });
    const template = Template.fromStack(new ApiStack(app, "Api", { env, stage: "test", data }));

    const methods = Object.values(template.findResources("AWS::ApiGateway::Method")) as {
      Properties: { OperationName?: string; AuthorizationType: string; ApiKeyRequired: boolean };
    }[];
    const tenantMethods = methods.filter((m) => TENANT_API_ROUTES.some((r) => r.operationId === m.Properties.OperationName));
    expect(tenantMethods).toHaveLength(TENANT_API_ROUTES.length);
    for (const m of tenantMethods) {
      expect(m.Properties).toMatchObject({ AuthorizationType: "CUSTOM", ApiKeyRequired: true });
    }

    const tenantApiPermissions = Object.values(template.findResources("AWS::Lambda::Permission")).filter((p) =>
      JSON.stringify(p).includes("TenantApiFunction"),
    );
    expect(tenantApiPermissions).toHaveLength(1);
  });
});
