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
import { Onboarding } from "./onboarding.js";
import { TenantScopedRole, tenantScopedRoleName } from "./tenant-scoped-role.js";
import { WebEdge } from "./web-edge.js";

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

/** API Gateway に登録するスタッフ管理の経路（テナントAPIの一部。Cognitoの権限を持つ専用のLambdaが受け持つ。ADR-007） */
export const STAFF_API_ROUTES = [
  { method: "GET", path: "/v1/staff", operationId: "listStaff" },
  { method: "POST", path: "/v1/staff", operationId: "createStaff" },
  { method: "DELETE", path: "/v1/staff/{userId}", operationId: "deleteStaff" },
] as const;

/** API Gateway に登録する公開APIの経路（ログイン不要。テナントはslugから特定する） */
export const PUBLIC_API_ROUTES = [
  { method: "GET", path: "/public/{slug}", operationId: "getPublicShop" },
  { method: "GET", path: "/public/{slug}/slots", operationId: "listPublicSlots" },
  { method: "POST", path: "/public/{slug}/reservations", operationId: "createPendingReservation" },
  { method: "POST", path: "/public/{slug}/reservations/{reservationId}/confirm", operationId: "confirmReservation" },
  { method: "POST", path: "/public/{slug}/reservations/{reservationId}/cancel", operationId: "cancelReservationByCustomer" },
] as const;

/** API Gateway に登録する管理APIの経路（IAM認証。プラットフォーム運営者だけ） */
export const ADMIN_API_ROUTES = [
  { method: "GET", path: "/admin/tenants", operationId: "adminListTenants" },
  { method: "POST", path: "/admin/tenants", operationId: "adminCreateTenant" },
  { method: "GET", path: "/admin/tenants/{tenantId}", operationId: "adminGetTenant" },
  { method: "PATCH", path: "/admin/tenants/{tenantId}", operationId: "adminUpdateTenant" },
  { method: "DELETE", path: "/admin/tenants/{tenantId}", operationId: "adminDeleteTenant" },
] as const;

/** 使用量プランの名前。管理APIは名前からIDを引く（IDを渡すと、デプロイとの間で依存が循環する） */
export const usagePlanName = (stage: string, plan: string) => `reservo-${stage}-${plan}`;

const fromRoot = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

const PLAN_LIMITS = {
  free: { rateLimit: 5, burstLimit: 10, quota: 10_000 },
  standard: { rateLimit: 20, burstLimit: 40, quota: 200_000 },
  enterprise: { rateLimit: 50, burstLimit: 100, quota: 1_000_000 },
} as const;

export class ApiStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;
  /** テナントAPIのLambdaの実行ロール。DBの権限を持たず、TenantScopedRole を引き受けることしかできない */
  readonly businessRole: iam.Role;
  /** スタッフ管理のLambdaの実行ロール。Cognitoのユーザー操作の権限は、このロールにだけ付ける（ADR-007） */
  readonly staffApiRole: iam.Role;
  /** 公開APIのLambdaの実行ロール。TenantScopedRole の引き受けと、（設定時のみ）メール送信だけ */
  readonly publicApiRole: iam.Role;
  readonly tenantScopedRole: TenantScopedRole;
  /** 管理APIのLambdaの実行ロール。テナント台帳だけを読み書きする（業務データには触れない） */
  readonly adminApiRole: iam.Role;
  /** テナント削除のLambdaの実行ロール */
  readonly deletionRole: iam.Role;
  readonly onboarding: Onboarding;
  /** 管理APIを呼べるようにする管理ポリシー。プラットフォーム運営者のIAMユーザーやロールに付ける */
  readonly adminInvokePolicy: iam.ManagedPolicy;
  /** 画面と API を1つのドメインで配信する CloudFront（ADR-008） */
  readonly webEdge: WebEdge;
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

    // 業務Lambdaの実行ロール：基本のログ出力と、TenantScopedRole の引き受けだけ。Lambdaごとに分ける
    const functionRole = (id: string, description: string) =>
      new iam.Role(this, id, {
        assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
        managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole")],
        description,
      });
    this.businessRole = functionRole(
      "BusinessFunctionRole",
      "Reservo tenant API function. No data store permissions; can only assume TenantScopedRole.",
    );
    this.publicApiRole = functionRole(
      "PublicApiFunctionRole",
      "Reservo public API function. No data store permissions; can only assume TenantScopedRole and send mail.",
    );
    this.staffApiRole = functionRole(
      "StaffApiFunctionRole",
      "Reservo staff API function. Can assume TenantScopedRole and manage Cognito users.",
    );

    this.tenantScopedRole = new TenantScopedRole(this, "TenantScopedRole", {
      roleName: tenantScopedRoleName(props.stage),
      assumedBy: [this.businessRole, this.publicApiRole, this.staffApiRole],
      poolTable: data.poolTable,
      usageLedger: data.usageLedger,
      poolKey: data.poolKey,
      platformKey: data.platformKey,
      siloTablePrefix: SILO_TABLE_PREFIX,
      ...(isolationTestRoleArn ? { isolationTestRoleArn } : {}),
    });
    for (const role of [this.businessRole, this.publicApiRole, this.staffApiRole]) {
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: "AssumeTenantScopedRole",
          actions: ["sts:AssumeRole", "sts:TagSession"],
          resources: [this.tenantScopedRole.role.roleArn],
        }),
      );
    }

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
    const publicApiLogs = new logs.LogGroup(this, "PublicApiLogs", { retention: logs.RetentionDays.ONE_MONTH });
    const publicApiFn = new NodejsFunction(this, "PublicApiFunction", {
      ...nodeDefaults,
      entry: fromRoot("services/api/src/entry.ts"),
      handler: "publicApiHandler",
      role: this.publicApiRole,
      environment: {
        ...businessEnv,
        MAIL_MODE: mailFrom ? "ses" : "log",
        ...(mailFrom ? { MAIL_FROM: mailFrom } : {}),
      },
      logGroup: publicApiLogs,
    });
    if (mailFrom) {
      // 送信元アドレスを固定する。付けるのは公開APIのロールだけ
      this.publicApiRole.addToPolicy(
        new iam.PolicyStatement({
          sid: "SendReservationMail",
          actions: ["ses:SendEmail"],
          resources: ["*"],
          conditions: { StringEquals: { "ses:FromAddress": mailFrom } },
        }),
      );
    }

    // スタッフ管理（/v1/staff）。Cognitoはユーザーの属性でIAMの対象を絞れないため、権限をこのLambdaに閉じ込める
    const staffApiFn = new NodejsFunction(this, "StaffApiFunction", {
      ...nodeDefaults,
      entry: fromRoot("services/api/src/staff-entry.ts"),
      handler: "staffApiHandler",
      role: this.staffApiRole,
      environment: { ...businessEnv, USER_POOL_ID: this.userPool.userPoolId },
      logGroup: new logs.LogGroup(this, "StaffApiLogs", { retention: logs.RetentionDays.ONE_MONTH }),
    });
    this.staffApiRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "ManageStaffUsers",
        actions: ["cognito-idp:AdminCreateUser", "cognito-idp:AdminGetUser", "cognito-idp:AdminDeleteUser"],
        resources: [this.userPool.userPoolArn],
      }),
    );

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

    const staffApiIntegration = new apigateway.LambdaIntegration(staffApiFn, { scopePermissionToMethod: false });
    for (const route of STAFF_API_ROUTES) {
      this.api.root.resourceForPath(route.path).addMethod(route.method, staffApiIntegration, {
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

    // 画面と API を CloudFront の1つのドメインで配信する。予約確認メールのリンクもこのドメインにする
    this.webEdge = new WebEdge(this, "Web", { stage: props.stage, api: this.api });
    const customWebBaseUrl = this.node.tryGetContext("publicWebBaseUrl") as string | undefined;
    publicApiFn.addEnvironment("PUBLIC_WEB_BASE_URL", customWebBaseUrl ?? this.webEdge.url);

    // プランごとの使用量プラン。テナントのAPIキーはオンボーディングで作って紐付ける
    const usagePlanIds: Record<string, string> = {};
    for (const [plan, limits] of Object.entries(PLAN_LIMITS)) {
      const usagePlan = this.api.addUsagePlan(`UsagePlan-${plan}`, {
        name: usagePlanName(props.stage, plan),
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

    // --- 管理API（/admin）とオンボーディング ----------------------------------
    const registry = data.tenantRegistry;
    this.onboarding = new Onboarding(this, "Onboarding", {
      stage: props.stage,
      tenantRegistry: registry,
      poolTable: data.poolTable,
      platformKey: data.platformKey,
      poolKey: data.poolKey,
      userPool: this.userPool,
    });

    this.deletionRole = functionRole("DeletionFunctionRole", "Reservo tenant deletion. Deletes one tenant's items, API key and users.");
    const deletionFn = new NodejsFunction(this, "DeletionFunction", {
      ...nodeDefaults,
      entry: fromRoot("services/admin/src/deletion-entry.ts"),
      handler: "deletionHandler",
      role: this.deletionRole,
      timeout: Duration.minutes(15),
      // 失敗したら failed にして、運営者が削除をやり直す。自動の再試行はしない
      retryAttempts: 0,
      environment: {
        TENANT_REGISTRY_TABLE: registry.tableName,
        POOL_TABLE: data.poolTable.tableName,
        USER_POOL_ID: this.userPool.userPoolId,
      },
      logGroup: new logs.LogGroup(this, "DeletionLogs", { retention: logs.RetentionDays.ONE_MONTH }),
    });
    this.deletionRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "UpdateTenantRegistry",
        actions: ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"],
        resources: [registry.tableArn],
      }),
    );
    this.deletionRole.addToPolicy(
      new iam.PolicyStatement({
        // テナントのアイテムの列挙と削除。どのテナントかは実行時に決まるので、キーの条件は付けられない
        sid: "DeleteTenantItemsInPool",
        actions: ["dynamodb:Scan", "dynamodb:BatchWriteItem"],
        resources: [data.poolTable.tableArn],
      }),
    );
    this.deletionRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "DeleteTenantApiKey",
        actions: ["apigateway:DELETE"],
        resources: [`arn:aws:apigateway:${this.region}::/apikeys/*`],
      }),
    );
    this.deletionRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "DeleteTenantUsers",
        actions: ["cognito-idp:ListUsers", "cognito-idp:AdminDeleteUser"],
        resources: [this.userPool.userPoolArn],
      }),
    );
    data.platformKey.grantEncryptDecrypt(this.deletionRole);
    data.poolKey.grantEncryptDecrypt(this.deletionRole);

    this.adminApiRole = functionRole("AdminApiFunctionRole", "Reservo admin API function. Reads and writes the tenant registry only.");
    const adminApiFn = new NodejsFunction(this, "AdminApiFunction", {
      ...nodeDefaults,
      entry: fromRoot("services/admin/src/admin-entry.ts"),
      handler: "adminApiHandler",
      role: this.adminApiRole,
      environment: {
        TENANT_REGISTRY_TABLE: registry.tableName,
        USAGE_PLAN_NAMES: JSON.stringify(
          Object.fromEntries(Object.keys(PLAN_LIMITS).map((plan) => [plan, usagePlanName(props.stage, plan)])),
        ),
        ONBOARDING_STATE_MACHINE_ARN: this.onboarding.stateMachine.stateMachineArn,
        DELETION_FUNCTION_NAME: deletionFn.functionName,
      },
      logGroup: new logs.LogGroup(this, "AdminApiLogs", { retention: logs.RetentionDays.ONE_MONTH }),
    });
    this.adminApiRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadWriteTenantRegistry",
        actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:Scan"],
        resources: [registry.tableArn, `${registry.tableArn}/index/BySlug`],
      }),
    );
    this.adminApiRole.addToPolicy(
      new iam.PolicyStatement({
        // 使用量プランのIDは実行時に名前から引く。付け替えるのはAPIキーの紐付けだけ
        sid: "MoveApiKeyBetweenUsagePlans",
        actions: ["apigateway:GET", "apigateway:POST", "apigateway:DELETE"],
        resources: [
          `arn:aws:apigateway:${this.region}::/usageplans`,
          `arn:aws:apigateway:${this.region}::/usageplans/*/keys`,
          `arn:aws:apigateway:${this.region}::/usageplans/*/keys/*`,
        ],
      }),
    );
    data.platformKey.grantEncryptDecrypt(this.adminApiRole);
    this.onboarding.stateMachine.grantStartExecution(this.adminApiRole);
    deletionFn.grantInvoke(this.adminApiRole);

    const adminIntegration = new apigateway.LambdaIntegration(adminApiFn, { scopePermissionToMethod: false });
    for (const route of ADMIN_API_ROUTES) {
      this.api.root.resourceForPath(route.path).addMethod(route.method, adminIntegration, {
        // 運営者のIAM認証情報で署名したリクエストだけを通す。テナントのトークンやAPIキーでは呼べない
        authorizationType: apigateway.AuthorizationType.IAM,
        operationName: route.operationId,
      });
    }
    this.adminInvokePolicy = new iam.ManagedPolicy(this, "AdminInvokePolicy", {
      managedPolicyName: `reservo-${props.stage}-admin-api-invoke`,
      description: "Allows a platform operator to call the Reservo admin API (/admin).",
      statements: [
        new iam.PolicyStatement({
          actions: ["execute-api:Invoke"],
          resources: [this.api.arnForExecuteApi("*", "/admin/*", props.stage)],
        }),
      ],
    });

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
    // 管理APIの署名が無い、または誤っているとき
    problemResponse(apigateway.ResponseType.MISSING_AUTHENTICATION_TOKEN, "403", "forbidden", "この操作を行う権限がありません");
    problemResponse(apigateway.ResponseType.INVALID_SIGNATURE, "403", "forbidden", "この操作を行う権限がありません");

    // スクリプト（テスト用テナントの作成など）が参照する値
    const output = (id: string, value: string) => new CfnOutput(this, id, { value });
    output("WebUrl", this.webEdge.url);
    // メールをログに出す設定（MAIL_MODE=log）のとき、確認メールのリンクはこのロググループにある
    output("PublicApiLogGroupName", publicApiLogs.logGroupName);
    output("ApiUrl", this.api.url);
    output("UserPoolId", this.userPool.userPoolId);
    output("UserPoolClientId", this.userPoolClient.userPoolClientId);
    output("TenantScopedRoleArn", this.tenantScopedRole.role.roleArn);
    output("StandardUsagePlanId", usagePlanIds.standard ?? "");
    output("AdminInvokePolicyArn", this.adminInvokePolicy.managedPolicyArn);
  }
}
