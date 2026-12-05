import { Aws, CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";
import { tenantScopedRoleName } from "./tenant-scoped-role.js";

export interface GithubOidcStackProps extends StackProps {
  readonly stage: string;
  /** `owner/repo` の形式 */
  readonly githubRepository: string;
  /**
   * GitHubのアカウント（owner）とリポジトリの数値ID。
   * GitHubが sub に数値IDを含める形式（`repo:owner@123/repo@456:...`）で送ってくる場合に指定する。
   * IDは名前と違って変わらないため、リポジトリを削除して同じ名前で作り直されても引き受けられない
   */
  readonly githubOwnerId?: string;
  readonly githubRepositoryId?: string;
  /** アカウントに GitHub の OIDC プロバイダーが既にある場合はそのARN。無ければこのスタックで作る */
  readonly existingProviderArn?: string;
}

export const isolationTestRoleName = (stage: string) => `reservo-${stage}-github-isolation-test`;

/** GitHub の OIDC トークンの sub。数値IDがあれば、IDを含む形式にする */
export function githubSubject(repository: string, stage: string, ids?: { ownerId: string; repositoryId: string }) {
  if (!ids) return `repo:${repository}:environment:${stage}`;
  const [owner, repo] = repository.split("/");
  return `repo:${owner}@${ids.ownerId}/${repo}@${ids.repositoryId}:environment:${stage}`;
}

const GITHUB_OIDC_URL = "https://token.actions.githubusercontent.com";
const GITHUB_OIDC_HOST = "token.actions.githubusercontent.com";

/**
 * GitHub Actions から長期のアクセスキー無しでAWSを操作するためのロール。
 *
 * - DeployRole：CDKのブートストラップのロールを引き受けてデプロイする
 * - IsolationTestRole：テスト用テナントを作り、TenantScopedRole を引き受けて否定テストを実行する
 *
 * どちらも、指定したリポジトリの GitHub Environment（stage と同じ名前）からしか引き受けられない。
 * main 以外のブランチや pull request からは引き受けられない（Environment の保護ルールで main に限定する）。
 */
export class GithubOidcStack extends Stack {
  readonly deployRole: iam.Role;
  readonly isolationTestRole: iam.Role;

  constructor(scope: Construct, id: string, props: GithubOidcStackProps) {
    super(scope, id, props);

    if (!/^[\w.-]+\/[\w.-]+$/.test(props.githubRepository)) {
      throw new Error(`githubRepository は owner/repo の形式で指定してください: ${props.githubRepository}`);
    }
    const { githubOwnerId: ownerId, githubRepositoryId: repositoryId } = props;
    if ((ownerId === undefined) !== (repositoryId === undefined)) {
      throw new Error("githubOwnerId と githubRepositoryId は両方指定してください");
    }
    if ([ownerId, repositoryId].some((id) => id !== undefined && !/^\d+$/.test(id))) {
      throw new Error("githubOwnerId と githubRepositoryId は数字で指定してください");
    }
    const subject = githubSubject(
      props.githubRepository,
      props.stage,
      ownerId && repositoryId ? { ownerId, repositoryId } : undefined,
    );

    if (props.stage === "prod") {
      // 否定テスト用ロールは本番に作らない。本番のデプロイ用ロールは別途、承認フロー付きで用意する
      throw new Error("GithubOidcStack は検証環境専用です");
    }

    const providerArn =
      props.existingProviderArn ??
      new iam.OidcProviderNative(this, "GithubProvider", {
        url: GITHUB_OIDC_URL,
        clientIds: ["sts.amazonaws.com"],
      }).oidcProviderArn;

    const githubPrincipal = () =>
      new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          [`${GITHUB_OIDC_HOST}:aud`]: "sts.amazonaws.com",
          [`${GITHUB_OIDC_HOST}:sub`]: subject,
        },
      });

    // --- デプロイ用 --------------------------------------------------------
    this.deployRole = new iam.Role(this, "DeployRole", {
      roleName: `reservo-${props.stage}-github-deploy`,
      description: "GitHub Actions: deploy Reservo with CDK (assumes CDK bootstrap roles only)",
      assumedBy: githubPrincipal(),
      maxSessionDuration: Duration.hours(1),
    });
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "AssumeCdkBootstrapRoles",
        actions: ["sts:AssumeRole"],
        resources: [`arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/cdk-hnb659fds-*`],
      }),
    );

    // --- 否定テスト用 ------------------------------------------------------
    this.isolationTestRole = new iam.Role(this, "IsolationTestRole", {
      roleName: isolationTestRoleName(props.stage),
      description: "GitHub Actions: seed test tenants and run cross-tenant isolation tests",
      assumedBy: githubPrincipal(),
      maxSessionDuration: Duration.hours(1),
    });

    const arn = (service: string, resource: string) =>
      `arn:${Aws.PARTITION}:${service}:${Aws.REGION}:${Aws.ACCOUNT_ID}:${resource}`;

    const statements = [
      // 本命：業務Lambdaと同じ条件で TenantScopedRole を引き受け、IAMの拒否を直接確かめる
      new iam.PolicyStatement({
        sid: "AssumeTenantScopedRole",
        actions: ["sts:AssumeRole", "sts:TagSession"],
        resources: [`arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/${tenantScopedRoleName(props.stage)}`],
      }),
      // 以下はテスト用テナントの作成（scripts/seed-isolation.ts）に使う
      new iam.PolicyStatement({
        sid: "ReadStackOutputs",
        actions: ["cloudformation:DescribeStacks"],
        resources: [arn("cloudformation", `stack/Reservo-${props.stage}-*/*`)],
      }),
      new iam.PolicyStatement({
        sid: "SeedTables",
        actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query"],
        resources: [
          arn("dynamodb", "table/ReservoTenants"),
          arn("dynamodb", "table/ReservoTenants/index/BySlug"),
          arn("dynamodb", "table/ReservoTenantData"),
        ],
      }),
      new iam.PolicyStatement({
        sid: "SeedTablesKms",
        actions: ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
        resources: ["*"],
        // DynamoDB経由の利用に限る。検証環境専用のロールなので、キーの特定まではしない
        conditions: { StringEquals: { "kms:ViaService": `dynamodb.${Aws.REGION}.amazonaws.com` } },
      }),
      new iam.PolicyStatement({
        sid: "SeedCognitoUsers",
        actions: [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:AdminInitiateAuth",
        ],
        resources: [arn("cognito-idp", "userpool/*")],
      }),
      new iam.PolicyStatement({
        sid: "SeedApiKeys",
        actions: ["apigateway:GET", "apigateway:POST"],
        // API Gateway の管理操作のARNにはアカウントIDが入らない
        resources: ["/apikeys", "/apikeys/*", "/usageplans/*/keys"].map(
          (path) => `arn:${Aws.PARTITION}:apigateway:${Aws.REGION}::${path}`,
        ),
      }),
    ];
    for (const statement of statements) {
      this.isolationTestRole.addToPolicy(statement);
    }

    new CfnOutput(this, "DeployRoleArn", { value: this.deployRole.roleArn });
    new CfnOutput(this, "IsolationTestRoleArn", { value: this.isolationTestRole.roleArn });
  }
}
