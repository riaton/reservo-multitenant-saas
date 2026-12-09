import {
  APIGatewayClient,
  CreateUsagePlanKeyCommand,
  DeleteUsagePlanKeyCommand,
  GetUsagePlansCommand,
} from "@aws-sdk/client-api-gateway";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createAdminRoutes } from "./handlers.js";
import { createAdminRouter } from "./http.js";
import type { Plan } from "./registry.js";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`環境変数 ${name} がありません`);
  return value;
}

// 管理用のLambdaは、テナント台帳だけを読み書きする（テナントの業務データには触れない）
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const apigw = new APIGatewayClient({});

const usagePlanNames = JSON.parse(env("USAGE_PLAN_NAMES")) as Record<Plan, string>;
let usagePlanIds: Promise<Map<string, string>> | undefined;

/** 使用量プランの名前からIDを引く（Lambdaの実行環境ごとに1回だけ） */
function loadUsagePlanIds(): Promise<Map<string, string>> {
  usagePlanIds ??= (async () => {
    const ids = new Map<string, string>();
    let position: string | undefined;
    do {
      const page = await apigw.send(new GetUsagePlansCommand({ limit: 500, position }));
      for (const plan of page.items ?? []) if (plan.name && plan.id) ids.set(plan.name, plan.id);
      position = page.position;
    } while (position);
    return ids;
  })().catch((error: unknown) => {
    usagePlanIds = undefined;
    throw error;
  });
  return usagePlanIds;
}

/** 管理API（/admin）のLambda */
export const adminApiHandler = createAdminRouter(
  createAdminRoutes({
    db,
    registryTable: env("TENANT_REGISTRY_TABLE"),
    async usagePlanId(plan) {
      const id = (await loadUsagePlanIds()).get(usagePlanNames[plan]);
      if (!id) throw new Error(`使用量プラン ${usagePlanNames[plan]} が見つかりません`);
      return id;
    },
    async startOnboarding(input) {
      // 実行名をテナントIDにして、同じテナントのオンボーディングが二重に走らないようにする
      await new SFNClient({}).send(
        new StartExecutionCommand({
          stateMachineArn: env("ONBOARDING_STATE_MACHINE_ARN"),
          name: input.tenantId,
          input: JSON.stringify(input),
        }),
      );
    },
    async startDeletion(tenantId) {
      await new LambdaClient({}).send(
        new InvokeCommand({
          FunctionName: env("DELETION_FUNCTION_NAME"),
          InvocationType: "Event",
          Payload: Buffer.from(JSON.stringify({ tenantId })),
        }),
      );
    },
    async moveApiKey(apiKeyId, from, to) {
      // 1つのAPIキーは、同じステージの使用量プランに1つしか属せないので、外してから付ける
      await apigw.send(new DeleteUsagePlanKeyCommand({ usagePlanId: from, keyId: apiKeyId }));
      try {
        await apigw.send(new CreateUsagePlanKeyCommand({ usagePlanId: to, keyId: apiKeyId, keyType: "API_KEY" }));
      } catch (error) {
        await apigw.send(new CreateUsagePlanKeyCommand({ usagePlanId: from, keyId: apiKeyId, keyType: "API_KEY" }));
        throw error;
      }
    },
  }),
);

