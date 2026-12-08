import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { Role, TenantScope } from "@reservo/tenant-context";
import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";

export const TENANT_A = "01JDQ8K3ZB4X7M2N5P6R8S9T0V";
export const MENU_ID = "01JDQAAAAAAAAAAAAAAAAAAAAA";
export const SLOT_ID = "01JDQBBBBBBBBBBBBBBBBBBBBB";
export const SLOT_ID_2 = "01JDQCCCCCCCCCCCCCCCCCCCCC";
export const RES_ID = "01JDQDDDDDDDDDDDDDDDDDDDDD";

export const ddb = mockClient(DynamoDBDocumentClient);

export function scope(role: Role = "manager"): TenantScope {
  return {
    tenant: { tenantId: TENANT_A, role, plan: "standard", isolation: "pool", userId: "user-1" },
    db: DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" })),
    table: "ReservoTenantData",
    ledgerTable: "ReservoUsageLedger",
  };
}

export function event(init: {
  method?: string;
  resource?: string;
  path?: Record<string, string>;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
} = {}): APIGatewayProxyEvent {
  return {
    httpMethod: init.method ?? "GET",
    resource: init.resource ?? "/",
    pathParameters: init.path ?? null,
    queryStringParameters: init.query ?? null,
    headers: init.headers ?? {},
    body: init.body === undefined ? null : JSON.stringify(init.body),
    requestContext: {},
  } as unknown as APIGatewayProxyEvent;
}

export const context = { awsRequestId: "req-1" } as Context;

export function parse(result: APIGatewayProxyResult) {
  return JSON.parse(result.body) as Record<string, unknown>;
}

/** HttpError をそのまま投げるハンドラーの結果を、ルーターと同じ problem+json として受け取る */
export async function problemOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { status: number; type: string };
  }
  throw new Error("エラーになりませんでした");
}

/** 店舗のタイムゾーンの読み込み（tenant-settings）に応答する */
export const TIMEZONE_ITEM = { Item: { name: "ヘアサロンA", timezone: "Asia/Tokyo" } };
