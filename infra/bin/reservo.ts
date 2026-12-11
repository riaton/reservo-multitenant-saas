import { App, Aws, Tags } from "aws-cdk-lib";
import { ApiStack } from "../lib/api-stack.js";
import { DataStack } from "../lib/data-stack.js";
import { GithubOidcStack, isolationTestRoleName } from "../lib/github-oidc-stack.js";
import { WebStack } from "../lib/web-stack.js";
import { fileURLToPath } from "node:url";

const app = new App();
const stage = String(app.node.tryGetContext("stage") ?? "dev");
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? "ap-northeast-1",
};

// GitHub Actions 用のロール。`-c githubRepository=owner/repo` を指定したときだけ作る（検証環境専用）
const githubRepository = app.node.tryGetContext("githubRepository") as string | undefined;
const existingProviderArn = app.node.tryGetContext("githubOidcProviderArn") as string | undefined;
// GitHubが sub に数値IDを含めて送ってくる場合（repo:owner@123/repo@456:...）に指定する
const githubOwnerId = app.node.tryGetContext("githubOwnerId") as string | number | undefined;
const githubRepositoryId = app.node.tryGetContext("githubRepositoryId") as string | number | undefined;
const github = githubRepository
  ? new GithubOidcStack(app, `Reservo-${stage}-GithubOidc`, {
      env,
      stage,
      githubRepository,
      ...(existingProviderArn ? { existingProviderArn } : {}),
      ...(githubOwnerId !== undefined ? { githubOwnerId: String(githubOwnerId) } : {}),
      ...(githubRepositoryId !== undefined ? { githubRepositoryId: String(githubRepositoryId) } : {}),
    })
  : undefined;

const data = new DataStack(app, `Reservo-${stage}-Data`, { env, stage });
const api = new ApiStack(app, `Reservo-${stage}-Api`, {
  env,
  stage,
  data,
  // 否定テスト用ロールを TenantScopedRole の信頼ポリシーに加える。ロールが先にできている必要がある
  ...(github
    ? { isolationTestRoleArn: `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/${isolationTestRoleName(stage)}` }
    : {}),
});
if (github) api.addStackDependency(github);

// 画面のファイル。web/dist が要る（pnpm --filter @reservo/web run build）
new WebStack(app, `Reservo-${stage}-Web`, {
  env,
  api,
  assetPath: fileURLToPath(new URL("../../web/dist", import.meta.url)),
});

Tags.of(app).add("project", "reservo");
Tags.of(app).add("stage", stage);
