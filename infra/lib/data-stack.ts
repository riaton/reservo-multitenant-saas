import { RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as kms from "aws-cdk-lib/aws-kms";
import type { Construct } from "constructs";

export interface DataStackProps extends StackProps {
  readonly stage: string;
}

/**
 * テーブルと暗号化キー（基本設計書 第4章）。
 *
 * テーブル名は固定にする。TenantScopedRole のポリシーで silo のテーブル名
 * `ReservoTenantData-${aws:PrincipalTag/tenant_id}` を組み立てるため。環境はAWSアカウントで分ける。
 */
export class DataStack extends Stack {
  /** プラットフォーム運営者のデータを暗号化するCMK */
  readonly platformKey: kms.Key;
  /** pool のテナントデータを暗号化するCMK */
  readonly poolKey: kms.Key;
  readonly tenantRegistry: dynamodb.Table;
  readonly poolTable: dynamodb.Table;
  readonly usageLedger: dynamodb.Table;
  readonly billingView: dynamodb.Table;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const removalPolicy = props.stage === "prod" ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const key = (name: string, description: string) =>
      new kms.Key(this, name, { description, enableKeyRotation: true, removalPolicy });

    this.platformKey = key("PlatformKey", "Reservo: プラットフォーム運営者のデータ（テナント台帳、使用量台帳、課金ビュー）");
    this.poolKey = key("PoolKey", "Reservo: pool（Free・Standard）のテナントデータ");

    const table = (id: string, tableName: string, encryptionKey: kms.Key, extra: Partial<dynamodb.TableProps> = {}) =>
      new dynamodb.Table(this, id, {
        tableName,
        partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
        sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
        encryptionKey,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        removalPolicy,
        ...extra,
      });

    // テナント台帳：PK = TENANT#{tenantId}, SK = META。公開APIはslugから引く
    this.tenantRegistry = table("TenantRegistry", "ReservoTenants", this.platformKey);
    this.tenantRegistry.addGlobalSecondaryIndex({
      indexName: "BySlug",
      partitionKey: { name: "slug", type: dynamodb.AttributeType.STRING },
    });

    // pool の業務データ（シングルテーブル設計、AP1〜AP7）。PK は必ず {tenantId}# で始める
    this.poolTable = table("PoolTenantData", "ReservoTenantData", this.poolKey, { timeToLiveAttribute: "expiresAt" });
    this.poolTable.addGlobalSecondaryIndex({
      indexName: "GSI1",
      partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
    });

    // 使用量台帳（AP8、ADR-005）。追記をStreamsで集計Lambdaに流す
    this.usageLedger = table("UsageLedger", "ReservoUsageLedger", this.platformKey, {
      stream: dynamodb.StreamViewType.NEW_IMAGE,
    });

    // 課金の読み取りモデル（AP9）
    this.billingView = table("BillingView", "ReservoBillingView", this.platformKey);
  }
}
