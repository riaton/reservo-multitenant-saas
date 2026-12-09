import { Aws, Duration } from "aws-cdk-lib";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as kms from "aws-cdk-lib/aws-kms";
import { Construct } from "constructs";

/** IAMポリシーの変数。CDKのトークンではなく、文字列のまま CloudFormation に渡す */
export const TENANT_TAG = "${aws:PrincipalTag/tenant_id}";

/** テナントデータへの行単位の操作。Scan は含めない（ForAllValues がキー無しで真になるため） */
export const TENANT_ROW_ACTIONS = [
  "dynamodb:GetItem",
  "dynamodb:Query",
  "dynamodb:PutItem",
  "dynamodb:UpdateItem",
  "dynamodb:DeleteItem",
  "dynamodb:ConditionCheckItem",
];

export interface TenantScopedRoleProps {
  /** 固定のロール名。否定テスト用ロールなど、別スタックからARNを組み立てて参照するため */
  readonly roleName: string;
  /** このロールを引き受けてよい業務Lambdaの実行ロール（テナントAPI、公開API） */
  readonly assumedBy: readonly [iam.IRole, ...iam.IRole[]];
  readonly poolTable: dynamodb.ITable;
  readonly usageLedger: dynamodb.ITable;
  readonly poolKey: kms.IKey;
  readonly platformKey: kms.IKey;
  /** silo のテーブル名の接頭辞 */
  readonly siloTablePrefix: string;
  /**
   * 越境アクセスの否定テスト（tests/isolation）を実行するロール。
   * テストからも業務Lambdaと同じ条件でこのロールを引き受け、IAMの拒否を直接確かめる。本番では指定しない
   */
  readonly isolationTestRoleArn?: string;
}

/**
 * セッションタグ tenant_id に一致する行だけを触れるロール（基本設計書 第3章、ABAC）。
 * 全テナントで1つのロールを共有し、違いはタグの値だけ。
 */
export const tenantScopedRoleName = (stage: string) => `reservo-${stage}-tenant-scoped`;

export class TenantScopedRole extends Construct {
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: TenantScopedRoleProps) {
    super(scope, id);

    const leadingKeys = {
      "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [`${TENANT_TAG}#*`] },
    };
    const siloTableArn = `arn:${Aws.PARTITION}:dynamodb:${Aws.REGION}:${Aws.ACCOUNT_ID}:table/${props.siloTablePrefix}${TENANT_TAG}`;
    const viaDynamoDb = { "kms:ViaService": `dynamodb.${Aws.REGION}.amazonaws.com` };
    const trustConditions = {
      StringLike: { "aws:RequestTag/tenant_id": "?*" },
      "ForAllValues:StringEquals": { "aws:TagKeys": ["tenant_id"] },
    };

    this.role = new iam.Role(this, "Role", {
      roleName: props.roleName,
      description: "Reservo: access only the rows of the tenant in the tenant_id session tag (ABAC).",
      maxSessionDuration: Duration.hours(1),
      // tenant_id タグ（空でない）を必ず付けさせ、それ以外のタグは付けさせない
      assumedBy: new iam.ArnPrincipal(props.assumedBy[0].roleArn).withSessionTags().withConditions(trustConditions),
      inlinePolicies: {
        TenantScope: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: "TenantRows",
              actions: TENANT_ROW_ACTIONS,
              resources: [
                props.poolTable.tableArn,
                `${props.poolTable.tableArn}/index/*`,
                siloTableArn,
                `${siloTableArn}/index/*`,
              ],
              conditions: leadingKeys,
            }),
            new iam.PolicyStatement({
              sid: "LedgerAppendOnly",
              actions: ["dynamodb:PutItem"],
              resources: [props.usageLedger.tableArn],
              conditions: leadingKeys,
            }),
            new iam.PolicyStatement({
              sid: "SharedKeys",
              actions: ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
              resources: [props.poolKey.keyArn, props.platformKey.keyArn],
              conditions: { StringEquals: viaDynamoDb },
            }),
            new iam.PolicyStatement({
              sid: "OwnTenantKeyOnly",
              actions: ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
              resources: ["*"],
              conditions: { StringEquals: { "aws:ResourceTag/tenant_id": TENANT_TAG, ...viaDynamoDb } },
            }),
          ],
        }),
      },
    });

    // 2つ目以降の業務Lambdaのロールにも、同じ条件で引き受けを許可する
    for (const [i, role] of props.assumedBy.slice(1).entries()) {
      this.role.assumeRolePolicy?.addStatements(
        new iam.PolicyStatement({
          sid: `BusinessFunction${i + 2}`,
          principals: [new iam.ArnPrincipal(role.roleArn)],
          actions: ["sts:AssumeRole", "sts:TagSession"],
          conditions: trustConditions,
        }),
      );
    }

    if (props.isolationTestRoleArn) {
      this.role.assumeRolePolicy?.addStatements(
        new iam.PolicyStatement({
          sid: "IsolationTest",
          principals: [new iam.ArnPrincipal(props.isolationTestRoleArn)],
          actions: ["sts:AssumeRole", "sts:TagSession"],
          conditions: trustConditions,
        }),
      );
    }
  }
}
