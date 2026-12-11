import { Duration, Stack } from "aws-cdk-lib";
import type * as cognito from "aws-cdk-lib/aws-cognito";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as tasks from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Construct } from "constructs";

export interface OnboardingProps {
  readonly stage: string;
  readonly tenantRegistry: dynamodb.ITable;
  readonly poolTable: dynamodb.ITable;
  readonly platformKey: kms.IKey;
  readonly poolKey: kms.IKey;
  readonly userPool: cognito.IUserPool;
}

/** テナントのパーティション（{tenantId}#TENANT：プロフィールと名簿）だけに書ける */
export const PROFILE_LEADING_KEY = "*#TENANT";

const s = (path: string) => sfn.JsonPath.stringAt(path);

/**
 * テナントのオンボーディング（基本設計書「管理APIとオンボーディングの実装方針」）。
 *
 * Lambda を使わず、Step Functions から各サービスの API を直接呼ぶ。
 * 1. APIキーを発行し、プランの使用量プランに紐付ける
 * 2. 店舗管理者を作る（Cognito が招待メールを送る）
 * 3. 店舗のプロフィールを作り、店舗管理者を名簿に載せる（ADR-007）
 * 4. 台帳を ACTIVE にする
 *
 * 途中で失敗したら、作ったもの（APIキー、店舗管理者）を消して、台帳を failed にする（Saga）。
 * Enterprise（専用スタック）はフェーズ3で、このワークフローに分岐を足す。
 */
export class Onboarding extends Construct {
  readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: OnboardingProps) {
    super(scope, id);
    const { region } = Stack.of(this);
    const apikeysArn = `arn:aws:apigateway:${region}::/apikeys`;

    const registryKey = {
      PK: tasks.DynamoAttributeValue.fromString(sfn.JsonPath.format("TENANT#{}", s("$.tenantId"))),
      SK: tasks.DynamoAttributeValue.fromString("META"),
    };
    const now = s("$$.State.EnteredTime");

    // --- 作る -------------------------------------------------------------
    const createApiKey = new tasks.CallAwsService(this, "1. APIキー発行", {
      service: "apigateway",
      action: "createApiKey",
      iamAction: "apigateway:POST",
      iamResources: [apikeysArn],
      parameters: {
        Name: sfn.JsonPath.format(`reservo-${props.stage}-{}`, s("$.tenantId")),
        Enabled: true,
      },
      resultSelector: { id: s("$.Id"), value: s("$.Value") },
      resultPath: "$.apiKey",
    });

    const attachUsagePlan = new tasks.CallAwsService(this, "1b. 使用量プランに紐付け", {
      service: "apigateway",
      action: "createUsagePlanKey",
      iamAction: "apigateway:POST",
      // 使用量プランのIDを渡すとデプロイとの間で依存が循環するので、紐付け先は入力で受け取る
      iamResources: [`arn:aws:apigateway:${region}::/usageplans/*/keys`],
      parameters: { UsagePlanId: s("$.usagePlanId"), KeyId: s("$.apiKey.id"), KeyType: "API_KEY" },
      resultPath: sfn.JsonPath.DISCARD,
    });

    const createManager = new tasks.CallAwsService(this, "2. 店舗管理者作成", {
      service: "cognitoidentityprovider",
      action: "adminCreateUser",
      iamResources: [props.userPool.userPoolArn],
      parameters: {
        UserPoolId: props.userPool.userPoolId,
        // メールアドレスがユーザー名になる設定。実際のユーザー名（sub）は結果から受け取る
        Username: s("$.managerEmail"),
        // 招待メール（仮パスワード付き）を Cognito が送る
        DesiredDeliveryMediums: ["EMAIL"],
        UserAttributes: [
          { Name: "email", Value: s("$.managerEmail") },
          { Name: "email_verified", Value: "true" },
          { Name: "name", Value: s("$.managerName") },
          { Name: "custom:tenant_id", Value: s("$.tenantId") },
          { Name: "custom:role", Value: "manager" },
        ],
      },
      resultSelector: { username: s("$.User.Username") },
      resultPath: "$.manager",
    });

    const putProfile = new tasks.DynamoPutItem(this, "3. 店舗の設定", {
      table: props.poolTable,
      item: {
        PK: tasks.DynamoAttributeValue.fromString(sfn.JsonPath.format("{}#TENANT", s("$.tenantId"))),
        SK: tasks.DynamoAttributeValue.fromString("PROFILE"),
        tenantId: tasks.DynamoAttributeValue.fromString(s("$.tenantId")),
        slug: tasks.DynamoAttributeValue.fromString(s("$.slug")),
        name: tasks.DynamoAttributeValue.fromString(s("$.name")),
        timezone: tasks.DynamoAttributeValue.fromString(s("$.timezone")),
        contactEmail: tasks.DynamoAttributeValue.fromString(s("$.managerEmail")),
        version: tasks.DynamoAttributeValue.fromNumber(1),
        createdAt: tasks.DynamoAttributeValue.fromString(now),
        updatedAt: tasks.DynamoAttributeValue.fromString(now),
      },
      conditionExpression: "attribute_not_exists(PK)",
      resultPath: sfn.JsonPath.DISCARD,
    });

    // 最初の店舗管理者を名簿に載せる（ADR-007）。店舗管理者の人数は1から始める
    const profilePk = tasks.DynamoAttributeValue.fromString(sfn.JsonPath.format("{}#TENANT", s("$.tenantId")));
    const putManager = new tasks.DynamoPutItem(this, "3b. 店舗管理者を名簿に", {
      table: props.poolTable,
      item: {
        PK: profilePk,
        SK: tasks.DynamoAttributeValue.fromString(sfn.JsonPath.format("STAFF#{}", s("$.manager.username"))),
        userId: tasks.DynamoAttributeValue.fromString(s("$.manager.username")),
        email: tasks.DynamoAttributeValue.fromString(s("$.managerEmail")),
        displayName: tasks.DynamoAttributeValue.fromString(s("$.managerName")),
        role: tasks.DynamoAttributeValue.fromString("manager"),
        status: tasks.DynamoAttributeValue.fromString("invited"),
        createdAt: tasks.DynamoAttributeValue.fromString(now),
      },
      resultPath: sfn.JsonPath.DISCARD,
    });
    const putManagerCount = new tasks.DynamoPutItem(this, "3c. 店舗管理者の人数", {
      table: props.poolTable,
      item: {
        PK: profilePk,
        SK: tasks.DynamoAttributeValue.fromString("STAFFCOUNT"),
        managers: tasks.DynamoAttributeValue.fromNumber(1),
      },
      conditionExpression: "attribute_not_exists(PK)",
      resultPath: sfn.JsonPath.DISCARD,
    });

    const activate = new tasks.DynamoUpdateItem(this, "4. ACTIVEに更新", {
      table: props.tenantRegistry,
      key: registryKey,
      updateExpression:
        "SET #status = :active, apiKeyId = :keyId, apiKeyValue = :keyValue, managerUsername = :manager, #version = #version + :one, updatedAt = :now",
      conditionExpression: "#status = :provisioning",
      expressionAttributeNames: { "#status": "status", "#version": "version" },
      expressionAttributeValues: {
        ":active": tasks.DynamoAttributeValue.fromString("active"),
        ":provisioning": tasks.DynamoAttributeValue.fromString("provisioning"),
        ":keyId": tasks.DynamoAttributeValue.fromString(s("$.apiKey.id")),
        ":keyValue": tasks.DynamoAttributeValue.fromString(s("$.apiKey.value")),
        ":manager": tasks.DynamoAttributeValue.fromString(s("$.manager.username")),
        ":one": tasks.DynamoAttributeValue.fromNumber(1),
        ":now": tasks.DynamoAttributeValue.fromString(now),
      },
      resultPath: sfn.JsonPath.DISCARD,
    });

    // --- 失敗したら戻す（Saga）----------------------------------------------
    const deleteApiKey = new tasks.CallAwsService(this, "戻す: APIキー削除", {
      service: "apigateway",
      action: "deleteApiKey",
      iamAction: "apigateway:DELETE",
      iamResources: [`${apikeysArn}/*`],
      parameters: { ApiKey: s("$.apiKey.id") },
      resultPath: sfn.JsonPath.DISCARD,
    });
    const deleteManager = new tasks.CallAwsService(this, "戻す: 店舗管理者削除", {
      service: "cognitoidentityprovider",
      action: "adminDeleteUser",
      iamResources: [props.userPool.userPoolArn],
      parameters: { UserPoolId: props.userPool.userPoolId, Username: s("$.manager.username") },
      resultPath: sfn.JsonPath.DISCARD,
    });
    const markFailed = new tasks.DynamoUpdateItem(this, "台帳をfailedに更新", {
      table: props.tenantRegistry,
      key: registryKey,
      updateExpression: "SET #status = :failed, failureReason = :reason, #version = #version + :one, updatedAt = :now",
      expressionAttributeNames: { "#status": "status", "#version": "version" },
      expressionAttributeValues: {
        ":failed": tasks.DynamoAttributeValue.fromString("failed"),
        ":reason": tasks.DynamoAttributeValue.fromString(
          sfn.JsonPath.format("オンボーディングに失敗しました（{}）", s("$.error.Error")),
        ),
        ":one": tasks.DynamoAttributeValue.fromNumber(1),
        ":now": tasks.DynamoAttributeValue.fromString(now),
      },
      resultPath: sfn.JsonPath.DISCARD,
    });
    const failed = new sfn.Fail(this, "オンボーディング失敗", { causePath: "$.error.Cause", errorPath: "$.error.Error" });

    for (const step of [deleteApiKey, deleteManager, markFailed]) {
      step.addRetry({ errors: ["States.ALL"], maxAttempts: 3, interval: Duration.seconds(2), backoffRate: 2 });
    }
    const managerChoice = new sfn.Choice(this, "店舗管理者を作った？")
      .when(sfn.Condition.isPresent("$.manager.username"), deleteManager.next(markFailed))
      .otherwise(markFailed);
    const compensate = new sfn.Choice(this, "APIキーを作った？")
      .when(sfn.Condition.isPresent("$.apiKey.id"), deleteApiKey.next(managerChoice))
      .otherwise(managerChoice);
    // 消す対象がすでに無いのは成功とみなす
    deleteApiKey.addCatch(managerChoice, { errors: ["ApiGateway.NotFoundException"], resultPath: sfn.JsonPath.DISCARD });
    deleteManager.addCatch(markFailed, {
      errors: ["CognitoIdentityProvider.UserNotFoundException"],
      resultPath: sfn.JsonPath.DISCARD,
    });
    markFailed.next(failed);

    const happyPath = [createApiKey, attachUsagePlan, createManager, putProfile, putManager, putManagerCount, activate];
    for (const step of happyPath) {
      step.addRetry({
        errors: ["ApiGateway.TooManyRequestsException", "CognitoIdentityProvider.TooManyRequestsException", "DynamoDB.ProvisionedThroughputExceededException"],
        maxAttempts: 3,
        interval: Duration.seconds(1),
        backoffRate: 2,
      });
      step.addCatch(compensate, { errors: ["States.ALL"], resultPath: "$.error" });
    }

    const definition = sfn.Chain.start(createApiKey)
      .next(attachUsagePlan)
      .next(createManager)
      .next(putProfile)
      .next(putManager)
      .next(putManagerCount)
      .next(activate)
      .next(new sfn.Succeed(this, "オンボーディング完了"));

    this.stateMachine = new sfn.StateMachine(this, "StateMachine", {
      stateMachineName: `reservo-${props.stage}-onboarding`,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      timeout: Duration.minutes(15),
      tracingEnabled: true,
      logs: {
        destination: new logs.LogGroup(this, "Logs", { retention: logs.RetentionDays.ONE_MONTH }),
        level: sfn.LogLevel.ERROR,
        // 入力にはメールアドレス、出力にはAPIキーの値が入るので、ログには出さない
        includeExecutionData: false,
      },
    });

    const role = this.stateMachine.role;
    // プールのテーブルには、プロフィールのアイテム（{tenantId}#TENANT）しか書かせない
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "OnlyTenantProfileInPool",
        effect: iam.Effect.DENY,
        actions: ["dynamodb:*"],
        resources: [props.poolTable.tableArn, `${props.poolTable.tableArn}/*`],
        conditions: { "ForAnyValue:StringNotLike": { "dynamodb:LeadingKeys": [PROFILE_LEADING_KEY] } },
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "EncryptThroughDynamoDB",
        actions: ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*"],
        resources: [props.platformKey.keyArn, props.poolKey.keyArn],
        conditions: { StringEquals: { "kms:ViaService": `dynamodb.${region}.amazonaws.com` } },
      }),
    );
  }
}
