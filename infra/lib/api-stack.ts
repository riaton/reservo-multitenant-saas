import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, type NodejsFunctionProps, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";
import { fileURLToPath } from "node:url";
import type { DataStack } from "./data-stack.js";
import { TenantScopedRole, tenantScopedRoleName } from "./tenant-scoped-role.js";

export interface ApiStackProps extends StackProps {
  readonly stage: string;
  readonly data: DataStack;
  /** 否定テスト用ロールのARN。省略時は context の isolationTestRoleArn を使う */
  readonly isolationTestRoleArn?: string;
}

/** 存在しない店舗のslugに使うAPIキーの値。秘密ではない（流量制限の入れ物）ので固定値でよい */
const unknownShopApiKeyValue = (stage: string) => `reservo-${stage}-unknown-shop-bucket`;

const SILO_TABLE_PREFIX = "ReservoTenantData-";

/**
 * API Gateway に登録するテナントAPIの経路。実装（services/api/src/routes.ts）と仕様（api/openapi.yaml）の
 * 両方と一致していることを infra/test/routes.test.ts で確かめている。
 */
export const TENANT_API_ROUTES = [
  { method: "GET", path: "/v1/tenant", operationId: "getTenant" },
  { method: "PATCH", path: "/v1/tenant", operationId: "updateTenant" },
  { method: "GET", path: "/v1/menus", operationId: "listMenus" },
  { method: "POST", path: "/v1/menus", operationId: "createMenu" },
  { method: "GET", path: "/v1/menus/{menuId}", operationId: "getMenu" },
  { method: "PATCH", path: "/v1/menus/{menuId}", operationId: "updateMenu" },
  { method: "GET", path: "/v1/slots", operationId: "listSlots" },
  { method: "POST", path: "/v1/slots", operationId: "createSlot" },
  { method: "GET", path: "/v1/slots/{slotId}", operationId: "getSlot" },
  { method: "PATCH", path: "/v1/slots/{slotId}", operationId: "updateSlot" },
  { method: "GET", path: "/v1/reservations", operationId: "listReservations" },
  { method: "GET", path: "/v1/reservations/{reservationId}", operationId: "getReservation" },
  { method: "PATCH", path: "/v1/reservations/{reservationId}", operationId: "updateReservation" },
  { method: "POST", path: "/v1/reservations/{reservationId}/cancel", operationId: "cancelReservation" },
] as const;

/** API Gateway に登録する公開APIの経路（ログイン不要。テナントはslugから特定する） */
export const PUBLIC_API_ROUTES = [
  { method: "GET", path: "/public/{slug}", operationId: "getPublicShop" },
  { method: "GET", path: "/public/{slug}/slots", operationId: "listPublicSlots" },
  { method: "POST", path: "/public/{slug}/reservations", operationId: "createPendingReservation" },
  { method: "POST", path: "/public/{slug}/reservations/{reservationId}/confirm", operationId: "confirmReservation" },
  { method: "POST", path: "/public/{slug}/reservations/{reservationId}/cancel", operationId: "cancelReservationByCustomer" },
] as const;
const fromRoot = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

const PLAN_LIMITS = {
  free: { rateLimit: 5, burstLimit: 10, quota: 10_000 },
  standard: { rateLimit: 20, burstLimit: 40, quota: 200_000 },
  enterprise: { rateLimit: 50, burstLimit: 100, quota: 1_000_000 },
} as const;

export class ApiStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;
  /** 業務Lambdaの実行ロール。DBの権限を持たず、TenantScopedRole を引き受けることしかできない */
  readonly businessRole: iam.Role;
  readonly tenantScopedRole: TenantScopedRole;
  readonly api: apigateway.RestApi;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { data } = props;

    // 否定テスト用のロール（`cdk deploy -c isolationTestRoleArn=...`）。本番では受け付けない
    const isolationTestRoleArn =
      props.isolationTestRoleArn ?? (this.node.tryGetContext("isolationTestRoleArn") as string | undefined);
    if (isolationTestRoleArn && props.stage === "prod") {
      throw new Error("本番環境では isolationTestRoleArn を指定できません");
    }

    // --- 認証（ADR-002）---------------------------------------------------
    this.userPool = new cognito.UserPool(this, "UserPool", {
      userPoolName: "reservo-tenant-users",
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      customAttributes: {
        // テナントIDは作成後に変更できない
        tenant_id: new cognito.StringAttribute({ minLen: 26, maxLen: 26, mutable: false }),
        role: new cognito.StringAttribute({ maxLen: 16, mutable: true }),
      },
      passwordPolicy: { minLength: 12, requireSymbols: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
    });

    this.userPoolClient = this.userPool.addClient("WebClient", {
      // 管理者APIでのパスワード認証は、否定テストのトークン取得のために検証環境でだけ許可する
      authFlows: { userSrp: true, adminUserPassword: props.stage !== "prod" },
      // custom:tenant_id と custom:role はユーザー自身に書き換えさせない。ここから外すことが分離の前提
      writeAttributes: new cognito.ClientAttributes().withStandardAttributes({ email: true, fullname: true }),
      readAttributes: new cognito.ClientAttributes()
        .withStandardAttributes({ email: true, emailVerified: true, fullname: true })
        .withCustomAttributes("tenant_id", "role"),
      idTokenValidity: Duration.minutes(60),
    });

    // --- Lambda -----------------------------------------------------------
    const nodeDefaults: NodejsFunctionProps = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(10),
      bundling: { format: OutputFormat.ESM, minify: true, sourceMap: true, target: "node22" },
      loggingFormat: lambda.LoggingFormat.JSON,
    };

    // 業務Lambdaの実行ロール：基本のログ出力と、TenantScopedRole の引き受けだけ
    this.businessRole = new iam.Role(this, "BusinessFunctionRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole")],
      description: "Reservo business functions. No data store permissions; can only assume TenantScopedRole.",
    });

    this.tenantScopedRole = new TenantScopedRole(this, "TenantScopedRole", {
      roleName: tenantScopedRoleName(props.stage),
      assumedBy: this.businessRole,
      poolTable: data.poolTable,
      usageLedger: data.usageLedger,
      poolKey: data.poolKey,
      platformKey: data.platformKey,
      siloTablePrefix: SILO_TABLE_PREFIX,
      ...(isolationTestRoleArn ? { isolationTestRoleArn } : {}),
    });
    this.businessRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "AssumeTenantScopedRole",
        actions: ["sts:AssumeRole", "sts:TagSession"],
        resources: [this.tenantScopedRole.role.roleArn],
      }),
    );

    const businessEnv = {
      TENANT_SCOPED_ROLE_ARN: this.tenantScopedRole.role.roleArn,
      POOL_TABLE: data.poolTable.tableName,
      SILO_TABLE_PREFIX,
      LEDGER_TABLE: data.usageLedger.tableName,
    };

    // テナントAPI（/v1）のすべての経路を1つのLambdaで受け持つ。経路とロールの判定は services/api/src/routes.ts
    const tenantApiFn = new NodejsFunction(this, "TenantApiFunction", {
      ...nodeDefaults,
      entry: fromRoot("services/api/src/entry.ts"),
      handler: "tenantApiHandler",
      role: this.businessRole,
      environment: businessEnv,
      logGroup: new logs.LogGroup(this, "TenantApiLogs", { retention: logs.RetentionDays.ONE_MONTH }),
    });

    // 公開API（/public/{slug}）。メールは既定ではログに出すだけ。`-c mailFrom=...` でSESから送る
    const mailFrom = this.node.tryGetContext("mailFrom") as string | undefined;
    const publicApiFn = new NodejsFunction(this, "PublicApiFunction", {
      ...nodeDefaults,
      entry: fromRoot("services/api/src/entry.ts"),
      handler: "publicApiHandler",
      role: this.businessRole,
      environment: {
        ...businessEnv,
        PUBLIC_WEB_BASE_URL: String(this.node.tryGetContext("publicWebBaseUrl") ?? "https://reservo.app"),
        MAIL_MODE: mailFrom ? "ses" : "log",
        ...(mailFrom ? { MAIL_FROM: mailFrom } : {}),
      },
      logGroup: new logs.LogGroup(this, "PublicApiLogs", { retention: logs.RetentionDays.ONE_MONTH }),
    });
    if (mailFrom) {
      // 送信元アドレスを固定する。予約客の個人情報以外の権限は増やさない
      this.businessRole.addToPolicy(
        new iam.PolicyStatement({
          sid: "SendReservationMail",
          actions: ["ses:SendEmail"],
          resources: ["*"],
          conditions: { StringEquals: { "ses:FromAddress": mailFrom } },
        }),
      );
    }

    // オーソライザーはテナント台帳だけを読む
    const authorizerFn = new NodejsFunction(this, "AuthorizerFunction", {
      ...nodeDefaults,
      entry: fromRoot("services/authorizer/src/handler.ts"),
      handler: "handler",
      environment: {
        TENANT_REGISTRY_TABLE: data.tenantRegistry.tableName,
        USER_POOL_ID: this.userPool.userPoolId,
        USER_POOL_CLIENT_ID: this.userPoolClient.userPoolClientId,
        UNKNOWN_SHOP_API_KEY: unknownShopApiKeyValue(props.stage),
      },
      logGroup: new logs.LogGroup(this, "AuthorizerLogs", { retention: logs.RetentionDays.ONE_MONTH }),
    });
    // 使うのは、IDでの取得と、slugの索引の検索だけ（grantReadData は Scan まで付けるので使わない）
    authorizerFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "ReadTenantRegistry",
        actions: ["dynamodb:GetItem", "dynamodb:Query"],
        resources: [data.tenantRegistry.tableArn, `${data.tenantRegistry.tableArn}/index/BySlug`],
      }),
    );
    data.platformKey.grantDecrypt(authorizerFn);

    // --- API Gateway（ADR-004）--------------------------------------------
    this.api = new apigateway.RestApi(this, "Api", {
      restApiName: "reservo",
      // テナントのAPIキーはオーソライザーが usageIdentifierKey として返す
      apiKeySourceType: apigateway.ApiKeySourceType.AUTHORIZER,
      deployOptions: {
        stageName: props.stage,
        tracingEnabled: true,
        metricsEnabled: true,
      },
      endpointConfiguration: { types: [apigateway.EndpointType.REGIONAL] },
    });

    const tenantAuthorizer = new apigateway.RequestAuthorizer(this, "TenantAuthorizer", {
      handler: authorizerFn,
      identitySources: [apigateway.IdentitySource.header("Authorization")],
      resultsCacheTtl: Duration.minutes(5),
    });

    // 公開APIの認可はslugで決まる。結果はキャッシュしない
    const publicAuthorizer = new apigateway.RequestAuthorizer(this, "PublicAuthorizer", {
      handler: authorizerFn,
      identitySources: [],
      resultsCacheTtl: Duration.seconds(0),
    });

    // 呼び出しの許可はAPI全体で1つにまとめる（経路ごとに作るとLambdaのリソースポリシーが大きくなる）
    const tenantApiIntegration = new apigateway.LambdaIntegration(tenantApiFn, { scopePermissionToMethod: false });
    for (const route of TENANT_API_ROUTES) {
      this.api.root.resourceForPath(route.path).addMethod(route.method, tenantApiIntegration, {
        authorizer: tenantAuthorizer,
        apiKeyRequired: true,
        operationName: route.operationId,
      });
    }

    const publicApiIntegration = new apigateway.LambdaIntegration(publicApiFn, { scopePermissionToMethod: false });
    for (const route of PUBLIC_API_ROUTES) {
      this.api.root.resourceForPath(route.path).addMethod(route.method, publicApiIntegration, {
        authorizer: publicAuthorizer,
        apiKeyRequired: true,
        operationName: route.operationId,
      });
    }

    // プランごとの使用量プラン。テナントのAPIキーはオンボーディングで作って紐付ける
    const usagePlanIds: Record<string, string> = {};
    for (const [plan, limits] of Object.entries(PLAN_LIMITS)) {
      const usagePlan = this.api.addUsagePlan(`UsagePlan-${plan}`, {
        name: `reservo-${plan}`,
        throttle: { rateLimit: limits.rateLimit, burstLimit: limits.burstLimit },
        quota: { limit: limits.quota, period: apigateway.Period.MONTH },
        apiStages: [{ api: this.api, stage: this.api.deploymentStage }],
      });
      usagePlanIds[plan] = usagePlan.usagePlanId;
      if (plan === "free") {
        // 存在しない店舗のslugへのアクセスは、このキー1つに集めて Free の流量制限をかける
        usagePlan.addApiKey(
          new apigateway.ApiKey(this, "UnknownShopApiKey", {
            apiKeyName: `reservo-${props.stage}-unknown-shop`,
            value: unknownShopApiKeyValue(props.stage),
            description: "Rate-limit bucket for requests to unknown shop slugs",
          }),
        );
      }
    }

    // API Gateway が返すエラーも problem+json に揃える
    const problemResponse = (type: apigateway.ResponseType, status: string, problem: string, title: string) =>
      this.api.addGatewayResponse(`Gateway-${type.responseType}`, {
        type,
        statusCode: status,
        responseHeaders: { "Content-Type": "'application/problem+json'" },
        templates: {
          "application/json": JSON.stringify({
            type: `https://docs.reservo.app/problems/${problem}`,
            title,
            status: Number(status),
            instance: "$context.requestId",
          }),
        },
      });
    problemResponse(apigateway.ResponseType.UNAUTHORIZED, "401", "unauthenticated", "ログインが必要です");
    problemResponse(apigateway.ResponseType.ACCESS_DENIED, "403", "forbidden", "この操作を行う権限がありません");
    problemResponse(apigateway.ResponseType.THROTTLED, "429", "rate-limited", "リクエストが多すぎます");
    problemResponse(apigateway.ResponseType.QUOTA_EXCEEDED, "429", "rate-limited", "今月の利用上限に達しました");

    // スクリプト（テスト用テナントの作成など）が参照する値
    const output = (id: string, value: string) => new CfnOutput(this, id, { value });
    output("ApiUrl", this.api.url);
    output("UserPoolId", this.userPool.userPoolId);
    output("UserPoolClientId", this.userPoolClient.userPoolClientId);
    output("TenantScopedRoleArn", this.tenantScopedRole.role.roleArn);
    output("StandardUsagePlanId", usagePlanIds.standard ?? "");
  }
}
