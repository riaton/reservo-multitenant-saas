import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { ApiStack } from "../lib/api-stack.js";
import { DataStack } from "../lib/data-stack.js";
import { TENANT_TAG } from "../lib/tenant-scoped-role.js";

/**
 * テナント分離をIAMで担保している前提（基本設計書 第3章）を、合成したテンプレートで確かめる。
 * ここが崩れる変更は、レビューより先にこのテストで落とす。
 */

interface Statement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Condition?: Record<string, Record<string, unknown>>;
}
type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>;

let api: Template;
let data: Template;
let apiStack: ApiStack;

const actionsOf = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);

function tenantScopedStatements(): Statement[] {
  const roles = api.findResources("AWS::IAM::Role") as Resources;
  const logicalId = apiStack.getLogicalId(apiStack.tenantScopedRole.role.node.defaultChild as never);
  const policies = roles[logicalId]?.Properties.Policies as { PolicyDocument: { Statement: Statement[] } }[];
  return policies.flatMap((p) => p.PolicyDocument.Statement);
}

function businessRoleStatements(): Statement[] {
  const roleId = apiStack.getLogicalId(apiStack.businessRole.node.defaultChild as never);
  const policies = api.findResources("AWS::IAM::Policy") as Resources;
  return Object.values(policies)
    .filter((p) => JSON.stringify(p.Properties.Roles).includes(roleId))
    .flatMap((p) => (p.Properties.PolicyDocument as { Statement: Statement[] }).Statement);
}

beforeAll(() => {
  // Lambdaのバンドルは省略する（IAMとリソースの定義だけを検証する）
  const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
  // アカウントIDは書かない（テンプレートの検証には不要。秘密情報スキャナーにも掛からない）
  const env = { region: "ap-northeast-1" };
  const dataStack = new DataStack(app, "Data", { env, stage: "test" });
  apiStack = new ApiStack(app, "Api", { env, stage: "test", data: dataStack });
  data = Template.fromStack(dataStack);
  api = Template.fromStack(apiStack);
});

describe("TenantScopedRole（ABAC）", () => {
  it("DynamoDBへの操作には、必ず tenant_id タグで始まるパーティションキーの条件が付いている", () => {
    const dynamoStatements = tenantScopedStatements().filter((s) => actionsOf(s).some((a) => a.startsWith("dynamodb:")));
    expect(dynamoStatements.length).toBeGreaterThan(0);
    for (const s of dynamoStatements) {
      expect(s.Condition).toEqual({ "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [`${TENANT_TAG}#*`] } });
    }
  });

  it("Scan と BatchGet/BatchWrite は許可しない（LeadingKeys 条件をすり抜けるため）", () => {
    const actions = tenantScopedStatements().flatMap(actionsOf);
    expect(actions).not.toContain("dynamodb:Scan");
    expect(actions.some((a) => a.includes("*") && a.startsWith("dynamodb:"))).toBe(false);
    expect(actions.filter((a) => a.startsWith("dynamodb:Batch"))).toEqual([]);
  });

  it("使用量台帳には PutItem しかできない（追記専用、BL-01）", () => {
    const ledger = tenantScopedStatements().find((s) => s.Sid === "LedgerAppendOnly");
    expect(ledger && actionsOf(ledger)).toEqual(["dynamodb:PutItem"]);
  });

  it("テナント専用キーは、リソースタグとセッションタグが一致するときだけ使える", () => {
    const own = tenantScopedStatements().find((s) => s.Sid === "OwnTenantKeyOnly");
    expect(own?.Condition?.StringEquals?.["aws:ResourceTag/tenant_id"]).toBe(TENANT_TAG);
  });

  it("引き受けられるのは業務Lambdaのロールだけで、空でない tenant_id タグが必須", () => {
    const businessRoleId = apiStack.getLogicalId(apiStack.businessRole.node.defaultChild as never);
    api.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: ["sts:AssumeRole", "sts:TagSession"],
            Principal: { AWS: { "Fn::GetAtt": [businessRoleId, "Arn"] } },
            Condition: {
              StringLike: { "aws:RequestTag/tenant_id": "?*" },
              "ForAllValues:StringEquals": { "aws:TagKeys": ["tenant_id"] },
            },
          }),
        ],
      },
      MaxSessionDuration: 3600,
    });
  });
});

describe("業務Lambdaの実行ロール", () => {
  it("DynamoDBとKMSの権限を一切持たない", () => {
    const actions = businessRoleStatements().flatMap(actionsOf);
    expect(actions.filter((a) => a.startsWith("dynamodb:") || a.startsWith("kms:"))).toEqual([]);
  });

  it("できるのは TenantScopedRole の引き受けだけ", () => {
    expect(businessRoleStatements().flatMap(actionsOf).sort()).toEqual(["sts:AssumeRole", "sts:TagSession"]);
  });
});

describe("メール送信（-c mailFrom）", () => {
  it("SESを使う場合も、送信元アドレスを固定した ses:SendEmail だけが加わる", () => {
    const app = new App({ context: { "aws:cdk:bundling-stacks": [], mailFrom: "noreply@reservo.example" } });
    const env = { region: "ap-northeast-1" };
    const dataStack = new DataStack(app, "Data", { env, stage: "test" });
    const stack = new ApiStack(app, "Api", { env, stage: "test", data: dataStack });
    const template = Template.fromStack(stack);
    const roleId = stack.getLogicalId(stack.businessRole.node.defaultChild as never);
    const statements = Object.values(template.findResources("AWS::IAM::Policy") as Resources)
      .filter((p) => JSON.stringify(p.Properties.Roles).includes(roleId))
      .flatMap((p) => (p.Properties.PolicyDocument as { Statement: Statement[] }).Statement);

    expect(statements.flatMap(actionsOf).sort()).toEqual(["ses:SendEmail", "sts:AssumeRole", "sts:TagSession"]);
    const ses = statements.find((s) => actionsOf(s).includes("ses:SendEmail"));
    expect(ses?.Condition).toEqual({ StringEquals: { "ses:FromAddress": "noreply@reservo.example" } });
  });
});

describe("オーソライザーのロール", () => {
  it("テナント台帳はIDでの取得とslugの索引の検索だけ。Scan や書き込みはできない", () => {
    const policies = api.findResources("AWS::IAM::Policy") as Resources;
    const authorizer = Object.entries(policies).filter(([id]) => id.startsWith("AuthorizerFunction"));
    const actions = authorizer.flatMap(([, p]) =>
      (p.Properties.PolicyDocument as { Statement: Statement[] }).Statement.flatMap(actionsOf),
    );
    expect(actions.filter((a) => a.startsWith("dynamodb:")).sort()).toEqual(["dynamodb:GetItem", "dynamodb:Query"]);
  });
});

describe("Cognito（ADR-002）", () => {
  it("custom:tenant_id と custom:role をユーザー自身は書き換えられない", () => {
    const clients = api.findResources("AWS::Cognito::UserPoolClient") as Resources;
    for (const client of Object.values(clients)) {
      const writable = client.Properties.WriteAttributes as string[];
      expect(writable).not.toContain("custom:tenant_id");
      expect(writable).not.toContain("custom:role");
    }
  });

  it("tenant_id 属性は作成後に変更できない", () => {
    api.hasResourceProperties("AWS::Cognito::UserPool", {
      Schema: Match.arrayWith([Match.objectLike({ Name: "tenant_id", Mutable: false })]),
    });
  });
});

describe("API Gateway（ADR-004）", () => {
  it("APIキーはオーソライザーから受け取る", () => {
    api.hasResourceProperties("AWS::ApiGateway::RestApi", { ApiKeySourceType: "AUTHORIZER" });
  });

  it("プランごとに3つの使用量プランがある", () => {
    api.resourceCountIs("AWS::ApiGateway::UsagePlan", 3);
  });

  it("テナントAPIのメソッドはオーソライザーとAPIキーが必須", () => {
    api.hasResourceProperties("AWS::ApiGateway::Method", {
      HttpMethod: "GET",
      AuthorizationType: "CUSTOM",
      ApiKeyRequired: true,
      OperationName: "getTenant",
    });
  });
});

describe("テーブル", () => {
  it("すべてのテーブルがCMKで暗号化され、ポイントインタイムリカバリが有効", () => {
    const tables = data.findResources("AWS::DynamoDB::Table") as Resources;
    expect(Object.keys(tables)).toHaveLength(4);
    for (const t of Object.values(tables)) {
      expect(t.Properties.SSESpecification).toMatchObject({ SSEEnabled: true, SSEType: "KMS" });
      expect(t.Properties.PointInTimeRecoverySpecification).toEqual({ PointInTimeRecoveryEnabled: true });
    }
  });

  it("使用量台帳は Streams を有効にしている", () => {
    data.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "ReservoUsageLedger",
      StreamSpecification: { StreamViewType: "NEW_IMAGE" },
    });
  });
});
