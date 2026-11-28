import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import type { TenantScope } from "@reservo/tenant-context";
import type { APIGatewayProxyEvent, Context } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { getTenant } from "../src/handlers/get-tenant.js";

const TENANT_A = "01JDQ8K3ZB4X7M2N5P6R8S9T0V";
const ddb = mockClient(DynamoDBDocumentClient);

function scope(): TenantScope {
  return {
    tenant: { tenantId: TENANT_A, role: "staff", plan: "standard", isolation: "pool", userId: "u-1" },
    db: DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" })),
    table: "ReservoTenantData",
    ledgerTable: "ReservoUsageLedger",
  };
}

beforeEach(() => ddb.reset());

describe("GET /v1/tenant", () => {
  it("自テナントの設定アイテムをキー {tenantId}#TENANT / PROFILE で読む", async () => {
    ddb.on(GetCommand).resolves({
      Item: {
        PK: `${TENANT_A}#TENANT`,
        SK: "PROFILE",
        slug: "salon-a",
        name: "ヘアサロンA",
        plan: "standard",
        timezone: "Asia/Tokyo",
        contactEmail: "owner@salon-a.example",
        version: 3,
        createdAt: "2026-11-28T10:00:00+09:00",
        updatedAt: "2026-11-28T10:00:00+09:00",
      },
    });

    const result = await getTenant({} as APIGatewayProxyEvent, scope(), {} as Context);

    expect(ddb.commandCalls(GetCommand)[0]?.args[0].input).toEqual({
      TableName: "ReservoTenantData",
      Key: { PK: `${TENANT_A}#TENANT`, SK: "PROFILE" },
    });
    expect(result.statusCode).toBe(200);
    expect(result.headers?.etag).toBe('"v3"');
    const body = JSON.parse(result.body) as Record<string, unknown>;
    expect(body).toMatchObject({ tenantId: TENANT_A, slug: "salon-a", name: "ヘアサロンA" });
    expect(body).not.toHaveProperty("PK");
    expect(body).not.toHaveProperty("SK");
  });

  it("アイテムが無ければ problem+json の 404", async () => {
    ddb.on(GetCommand).resolves({});
    const result = await getTenant({} as APIGatewayProxyEvent, scope(), {} as Context);

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body)).toMatchObject({ type: "https://docs.reservo.app/problems/not-found", status: 404 });
  });
});
