import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { GithubOidcStack } from "../lib/github-oidc-stack.js";

const REPO = "example-owner/reservo-multitenant-saas";

function synth(props: Partial<ConstructorParameters<typeof GithubOidcStack>[2]> = {}) {
  const app = new App();
  const stack = new GithubOidcStack(app, "GithubOidc", {
    env: { region: "ap-northeast-1" },
    stage: "dev",
    githubRepository: REPO,
    ...props,
  });
  return Template.fromStack(stack);
}

type Statement = { Sid?: string; Action: string | string[] };
const actionsOf = (s: Statement) => (Array.isArray(s.Action) ? s.Action : [s.Action]);

function inlineStatements(template: Template, roleNamePart: string): Statement[] {
  const roles = template.findResources("AWS::IAM::Role");
  const roleId = Object.entries(roles).find(([, r]) =>
    JSON.stringify((r as { Properties: { RoleName: unknown } }).Properties.RoleName).includes(roleNamePart),
  )?.[0];
  const policies = template.findResources("AWS::IAM::Policy");
  return Object.values(policies)
    .filter((p) => JSON.stringify((p as { Properties: { Roles: unknown } }).Properties.Roles).includes(roleId ?? "?"))
    .flatMap((p) => (p as { Properties: { PolicyDocument: { Statement: Statement[] } } }).Properties.PolicyDocument.Statement);
}

describe("GithubOidcStack", () => {
  it("指定したリポジトリの dev 環境からだけ引き受けられる", () => {
    const template = synth();
    const roles = template.findResources("AWS::IAM::Role", {
      Properties: {
        AssumeRolePolicyDocument: {
          Statement: [
            Match.objectLike({
              Action: "sts:AssumeRoleWithWebIdentity",
              Condition: {
                StringEquals: {
                  "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
                  "token.actions.githubusercontent.com:sub": `repo:${REPO}:environment:dev`,
                },
              },
            }),
          ],
        },
      },
    });
    expect(Object.keys(roles)).toHaveLength(2);
  });

  it("数値IDを指定すると、IDを含む sub だけを許可する", () => {
    const template = synth({ githubOwnerId: "161033689", githubRepositoryId: "1475602176" });
    const roles = template.findResources("AWS::IAM::Role", {
      Properties: {
        AssumeRolePolicyDocument: {
          Statement: [
            Match.objectLike({
              Condition: {
                StringEquals: Match.objectLike({
                  "token.actions.githubusercontent.com:sub":
                    "repo:example-owner@161033689/reservo-multitenant-saas@1475602176:environment:dev",
                }),
              },
            }),
          ],
        },
      },
    });
    expect(Object.keys(roles)).toHaveLength(2);
  });

  it.each([
    ["片方だけ", { githubOwnerId: "161033689" }, "両方指定"],
    ["数字でない", { githubOwnerId: "abc", githubRepositoryId: "1475602176" }, "数字で指定"],
  ])("数値IDが%s場合は失敗する", (_, props, message) => {
    expect(() => synth(props)).toThrow(message);
  });

  it("デプロイ用ロールにできるのは、CDKのブートストラップのロールの引き受けだけ", () => {
    const statements = inlineStatements(synth(), "github-deploy");
    expect(statements.flatMap(actionsOf)).toEqual(["sts:AssumeRole"]);
    expect(JSON.stringify(statements)).toContain("role/cdk-hnb659fds-*");
  });

  it("否定テスト用ロールは、データの削除とScanができない", () => {
    const actions = inlineStatements(synth(), "github-isolation-test").flatMap(actionsOf);
    expect(actions).toContain("sts:AssumeRole");
    expect(actions.filter((a) => /^dynamodb:(Scan|DeleteItem|BatchWriteItem|UpdateItem|\*)$/.test(a))).toEqual([]);
  });

  it("否定テスト用ロールが引き受けられるのは TenantScopedRole だけ", () => {
    const assume = inlineStatements(synth(), "github-isolation-test").find((s) => s.Sid === "AssumeTenantScopedRole");
    expect(JSON.stringify(assume)).toContain("role/reservo-dev-tenant-scoped");
  });

  it("既存のOIDCプロバイダーを指定すると、新しくは作らない", () => {
    const template = synth({ existingProviderArn: "arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com" });
    template.resourceCountIs("AWS::IAM::OIDCProvider", 0);
    expect(Object.keys(synth().findResources("AWS::IAM::OIDCProvider"))).toHaveLength(1);
  });

  it("本番環境には作れない", () => {
    expect(() => synth({ stage: "prod" })).toThrow("検証環境専用");
  });

  it("リポジトリ名が owner/repo の形式でなければ失敗する", () => {
    expect(() => synth({ githubRepository: "reservo" })).toThrow("owner/repo");
  });
});
