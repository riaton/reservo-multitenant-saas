import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { ApiStack } from "../lib/api-stack.js";
import { DataStack } from "../lib/data-stack.js";
import { PROFILE_LEADING_KEY } from "../lib/onboarding.js";
import { TENANT_TAG } from "../lib/tenant-scoped-role.js";

/**
 * テナント分離をIAMで担保している前提（基本設計書 第3章）を、合成したテンプレートで確かめる。
 * ここが崩れる変更は、レビューより先にこのテストで落とす。
 */

interface Statement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource?: unknown;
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

function roleStatements(template: Template, stack: ApiStack, role: ApiStack["businessRole"]): Statement[] {
  const roleId = stack.getLogicalId(role.node.defaultChild as never);
  const policies = template.findResources("AWS::IAM::Policy") as Resources;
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

  it("引き受けられるのは業務Lambda（テナントAPI、スタッフ管理、公開API）のロールだけで、空でない tenant_id タグが必須", () => {
    const condition = {
      StringLike: { "aws:RequestTag/tenant_id": "?*" },
      "ForAllValues:StringEquals": { "aws:TagKeys": ["tenant_id"] },
    };
    const principals = [apiStack.businessRole, apiStack.publicApiRole, apiStack.staffApiRole].map((r) => ({
      AWS: { "Fn::GetAtt": [apiStack.getLogicalId(r.node.defaultChild as never), "Arn"] },
    }));
    const roles = api.findResources("AWS::IAM::Role") as Resources;
    const logicalId = apiStack.getLogicalId(apiStack.tenantScopedRole.role.node.defaultChild as never);
    const trust = (roles[logicalId]?.Properties.AssumeRolePolicyDocument as { Statement: Statement[] }).Statement as unknown as {
      Action: string[];
      Principal: unknown;
      Condition: unknown;
    }[];

    expect(trust).toHaveLength(3);
    expect(trust.map((t) => t.Principal)).toEqual(principals);
    for (const t of trust) {
      expect(t.Action).toEqual(["sts:AssumeRole", "sts:TagSession"]);
      expect(t.Condition).toEqual(condition);
    }
    expect(roles[logicalId]?.Properties.MaxSessionDuration).toBe(3600);
  });
});

describe("業務Lambdaの実行ロール", () => {
  it.each([
    ["テナントAPI", () => apiStack.businessRole],
    ["公開API", () => apiStack.publicApiRole],
  ])("%sのロールは、DynamoDBとKMSの権限を一切持たず、TenantScopedRole の引き受けしかできない", (_, role) => {
    const actions = roleStatements(api, apiStack, role()).flatMap(actionsOf);
    expect(actions.sort()).toEqual(["sts:AssumeRole", "sts:TagSession"]);
  });
});

describe("スタッフ管理のロール（ADR-007）", () => {
  it("Cognitoのユーザー操作は作成・取得・削除の3つだけ、対象はこの環境のユーザープールだけ。DBの権限は持たない", () => {
    const statements = roleStatements(api, apiStack, apiStack.staffApiRole);
    expect(statements.flatMap(actionsOf).sort()).toEqual([
      "cognito-idp:AdminCreateUser",
      "cognito-idp:AdminDeleteUser",
      "cognito-idp:AdminGetUser",
      "sts:AssumeRole",
      "sts:TagSession",
    ]);
    const cognito = statements.find((s) => actionsOf(s).includes("cognito-idp:AdminCreateUser"));
    expect(JSON.stringify(cognito?.Resource)).toContain(apiStack.getLogicalId(apiStack.userPool.node.defaultChild as never));
  });

  it("テナントAPIと公開APIのロールは、Cognitoの権限を持たない", () => {
    for (const role of [apiStack.businessRole, apiStack.publicApiRole]) {
      expect(roleStatements(api, apiStack, role).flatMap(actionsOf).some((a) => a.startsWith("cognito-idp:"))).toBe(false);
    }
  });
});

describe("メール送信（-c mailFrom）", () => {
  it("SESを使う場合、公開APIのロールにだけ、送信元アドレスを固定した ses:SendEmail が加わる", () => {
    const app = new App({ context: { "aws:cdk:bundling-stacks": [], mailFrom: "noreply@reservo.example" } });
    const env = { region: "ap-northeast-1" };
    const dataStack = new DataStack(app, "Data", { env, stage: "test" });
    const stack = new ApiStack(app, "Api", { env, stage: "test", data: dataStack });
    const template = Template.fromStack(stack);
    const publicStatements = roleStatements(template, stack, stack.publicApiRole);

    expect(publicStatements.flatMap(actionsOf).sort()).toEqual(["ses:SendEmail", "sts:AssumeRole", "sts:TagSession"]);
    const ses = publicStatements.find((s) => actionsOf(s).includes("ses:SendEmail"));
    expect(ses?.Condition).toEqual({ StringEquals: { "ses:FromAddress": "noreply@reservo.example" } });
    // メールを送らないテナントAPIのロールには付かない
    expect(roleStatements(template, stack, stack.businessRole).flatMap(actionsOf)).not.toContain("ses:SendEmail");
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


describe("管理APIとオンボーディング", () => {
  const poolTableRef = () => JSON.stringify(Object.keys(data.findResources("AWS::DynamoDB::Table")).filter((id) => id.startsWith("PoolTenantData")));
  const touchesPool = (s: Statement) => JSON.stringify(s.Resource ?? "").includes("PoolTenantData");

  it("管理APIのロールは、テナントの業務データ（プールのテーブル）に触れない", () => {
    expect(poolTableRef()).toContain("PoolTenantData");
    const statements = roleStatements(api, apiStack, apiStack.adminApiRole);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter(touchesPool)).toEqual([]);
    expect(statements.flatMap(actionsOf)).not.toContain("sts:AssumeRole");
  });

  it("オンボーディングは、プールのテーブルのテナントのパーティション（プロフィールと名簿）にしか書けない", () => {
    const roleId = apiStack.getLogicalId(apiStack.onboarding.stateMachine.role.node.defaultChild as never);
    const policies = api.findResources("AWS::IAM::Policy") as Resources;
    const statements = Object.values(policies)
      .filter((p) => JSON.stringify(p.Properties.Roles).includes(roleId))
      .flatMap((p) => (p.Properties.PolicyDocument as { Statement: Statement[] }).Statement);

    const poolAllows = statements.filter((s) => s.Effect === "Allow" && touchesPool(s));
    expect([...new Set(poolAllows.flatMap(actionsOf))]).toEqual(["dynamodb:PutItem"]);
    const deny = statements.find((s) => s.Sid === "OnlyTenantProfileInPool");
    expect(deny).toMatchObject({
      Effect: "Deny",
      Action: "dynamodb:*",
      Condition: { "ForAnyValue:StringNotLike": { "dynamodb:LeadingKeys": [PROFILE_LEADING_KEY] } },
    });
  });

  it("管理APIのメソッドはIAM認証で、APIキーもオーソライザーも使わない", () => {
    const methods = Object.values(api.findResources("AWS::ApiGateway::Method")) as {
      Properties: { OperationName?: string; AuthorizationType: string; ApiKeyRequired?: boolean };
    }[];
    const admin = methods.filter((m) => m.Properties.OperationName?.startsWith("admin"));
    expect(admin).toHaveLength(5);
    for (const m of admin) {
      expect(m.Properties.AuthorizationType).toBe("AWS_IAM");
      expect(m.Properties.ApiKeyRequired).toBeFalsy();
    }
  });

  it("運営者に付けるポリシーは /admin の呼び出しだけを許可する", () => {
    api.hasResourceProperties("AWS::IAM::ManagedPolicy", {
      ManagedPolicyName: "reservo-test-admin-api-invoke",
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: "execute-api:Invoke",
            Resource: Match.objectLike({ "Fn::Join": Match.arrayWith([Match.arrayWith(["/test/*/admin/*"])]) }),
          }),
        ],
      },
    });
  });

  it("オンボーディングのログには、メールアドレスやAPIキーの値を出さない", () => {
    api.hasResourceProperties("AWS::StepFunctions::StateMachine", {
      LoggingConfiguration: Match.objectLike({ IncludeExecutionData: false }),
    });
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
