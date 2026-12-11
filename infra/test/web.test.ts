import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiStack } from "../lib/api-stack.js";
import { DataStack } from "../lib/data-stack.js";
import { API_PATH_PATTERNS } from "../lib/web-edge.js";
import { WebStack } from "../lib/web-stack.js";

const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
const env = { region: "ap-northeast-1" };
const data = new DataStack(app, "Data", { env, stage: "test" });
const apiStack = new ApiStack(app, "Api", { env, stage: "test", data });
// 合成の前に、すべてのスタックを作っておく
const dist = mkdtempSync(join(tmpdir(), "reservo-web-"));
writeFileSync(join(dist, "index.html"), "<!doctype html>");
const webStack = new WebStack(app, "Web", { env, api: apiStack, assetPath: dist });
const api = Template.fromStack(apiStack);

type Behavior = { PathPattern?: string; CachePolicyId: string; OriginRequestPolicyId?: string; AllowedMethods?: string[]; TargetOriginId: string };
const distributionConfig = () =>
  (Object.values(api.findResources("AWS::CloudFront::Distribution"))[0] as {
    Properties: { DistributionConfig: { CacheBehaviors: Behavior[]; DefaultCacheBehavior: Behavior; Origins: { Id: string; OriginPath?: string; DomainName: unknown }[] } };
  }).Properties.DistributionConfig;

// AWS の管理ポリシーのID（CachingDisabled、AllViewerExceptHostHeader）
const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
const ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac";

describe("CloudFront（ADR-008）", () => {
  it("/v1 と /public だけを API Gateway に中継し、キャッシュせず、Host 以外のヘッダーを渡す", () => {
    const config = distributionConfig();
    expect(config.CacheBehaviors.map((b) => b.PathPattern).sort()).toEqual([...API_PATH_PATTERNS].sort());
    const apiOrigin = config.Origins.find((o) => o.OriginPath === "/test");
    expect(apiOrigin).toBeDefined();
    for (const behavior of config.CacheBehaviors) {
      expect(behavior.TargetOriginId).toBe(apiOrigin?.Id);
      expect(behavior.CachePolicyId).toBe(CACHING_DISABLED);
      expect(behavior.OriginRequestPolicyId).toBe(ALL_VIEWER_EXCEPT_HOST);
      expect(behavior.AllowedMethods).toEqual(expect.arrayContaining(["POST", "PATCH", "DELETE"]));
    }
  });

  it("/admin（IAM署名）は中継しない", () => {
    expect(distributionConfig().CacheBehaviors.some((b) => b.PathPattern?.startsWith("/admin"))).toBe(false);
  });

  it("画面のバケットは公開せず、CloudFront（OAC）からだけ読める", () => {
    api.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    });
    api.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
  });

  it("CSP で、スクリプトは自分のドメインだけ、通信は自分のドメインと Cognito だけに限る", () => {
    api.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: {
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: {
            Override: true,
            ContentSecurityPolicy: Match.stringLikeRegexp(
              "script-src 'self'.*|connect-src 'self' https://cognito-idp\\.ap-northeast-1\\.amazonaws\\.com",
            ),
          },
          FrameOptions: { FrameOption: "DENY", Override: true },
        }),
      },
    });
    const csp = JSON.stringify(api.findResources("AWS::CloudFront::ResponseHeadersPolicy"));
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self' https://cognito-idp.ap-northeast-1.amazonaws.com");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("予約確認メールのリンクは CloudFront のドメインを指す", () => {
    const fn = Object.entries(api.findResources("AWS::Lambda::Function")).find(([id]) => id.startsWith("PublicApiFunction"));
    const url = (fn?.[1] as { Properties: { Environment: { Variables: Record<string, unknown> } } }).Properties.Environment.Variables
      .PUBLIC_WEB_BASE_URL;
    expect(JSON.stringify(url)).toContain("DomainName");
  });
});

describe("画面の配置", () => {
  it("assets は長くキャッシュし、index.html と config.json は毎回取り直させて CloudFront のキャッシュも消す", () => {
    const web = Template.fromStack(webStack);

    const deployments = Object.values(web.findResources("Custom::CDKBucketDeployment")) as {
      Properties: { SystemMetadata?: { "cache-control"?: string }; DistributionPaths?: string[] };
    }[];
    expect(deployments).toHaveLength(2);
    const cache = deployments.map((d) => d.Properties.SystemMetadata?.["cache-control"]).sort();
    expect(cache).toEqual(["no-cache", "public, max-age=31536000, immutable"]);
    const entry = deployments.find((d) => d.Properties.SystemMetadata?.["cache-control"] === "no-cache");
    expect(entry?.Properties.DistributionPaths).toEqual(["/index.html", "/config.json"]);
  });

  it("画面のビルドが無ければ、分かるエラーにする", () => {
    const empty = mkdtempSync(join(tmpdir(), "reservo-web-empty-"));
    const other = new App({ context: { "aws:cdk:bundling-stacks": [] } });
    const otherApi = new ApiStack(other, "Api", { env, stage: "test", data: new DataStack(other, "Data", { env, stage: "test" }) });
    expect(() => new WebStack(other, "Web", { env, api: otherApi, assetPath: empty })).toThrow(/画面のビルドがありません/);
  });
});
