import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { ScopedCredentialsProvider, TenantContextError } from "../src/index.js";

const ROLE_ARN = "arn:aws:iam::123456789012:role/TenantScopedRole";
const TENANT_A = "01JDQ8K3ZB4X7M2N5P6R8S9T0V";
const TENANT_B = "01JDQ9M7AC5Y8N3P6Q7S9T0V1W";

const sts = mockClient(STSClient);
let clock = 0;

function credentialsExpiringIn(ms: number) {
  return {
    Credentials: {
      AccessKeyId: `AKIA${clock}`,
      SecretAccessKey: "secret",
      SessionToken: "token",
      Expiration: new Date(clock + ms),
    },
  };
}

function provider() {
  return new ScopedCredentialsProvider({
    roleArn: ROLE_ARN,
    sts: new STSClient({ region: "ap-northeast-1" }),
    now: () => clock,
  });
}

beforeEach(() => {
  sts.reset();
  clock = 1_700_000_000_000;
  sts.on(AssumeRoleCommand).callsFake(() => credentialsExpiringIn(15 * 60 * 1000));
});

describe("ScopedCredentialsProvider", () => {
  it("tenant_id のセッションタグを付けて TenantScopedRole を引き受ける", async () => {
    await provider().getCredentials(TENANT_A);

    const calls = sts.commandCalls(AssumeRoleCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0].input).toMatchObject({
      RoleArn: ROLE_ARN,
      RoleSessionName: `tenant-${TENANT_A}`,
      Tags: [{ Key: "tenant_id", Value: TENANT_A }],
    });
  });

  it("同じテナントの2回目はキャッシュを返し、STSを呼ばない", async () => {
    const p = provider();
    const first = await p.getCredentials(TENANT_A);
    const second = await p.getCredentials(TENANT_A);

    expect(second).toBe(first);
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(1);
  });

  it("別のテナントには別の認証情報を取り、キャッシュを共有しない", async () => {
    const p = provider();
    await p.getCredentials(TENANT_A);
    await p.getCredentials(TENANT_B);

    const tags = sts.commandCalls(AssumeRoleCommand).map((c) => c.args[0].input.Tags?.[0]?.Value);
    expect(tags).toEqual([TENANT_A, TENANT_B]);
  });

  it("期限の5分前を過ぎたら取り直す", async () => {
    const p = provider();
    await p.getCredentials(TENANT_A);

    clock += 9 * 60 * 1000; // 残り6分
    await p.getCredentials(TENANT_A);
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(1);

    clock += 2 * 60 * 1000; // 残り4分
    await p.getCredentials(TENANT_A);
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it("同時に来たリクエストは1回のAssumeRoleにまとめる", async () => {
    const p = provider();
    const results = await Promise.all([p.getCredentials(TENANT_A), p.getCredentials(TENANT_A), p.getCredentials(TENANT_A)]);

    expect(new Set(results).size).toBe(1);
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(1);
  });

  it.each(["", "tenant-a", "01JDQ8K3ZB4X7M2N5P6R8S9T0V*", "01jdq8k3zb4x7m2n5p6r8s9t0v"])(
    "不正なテナントID %j ではSTSを呼ばずに失敗する",
    async (tenantId) => {
      await expect(provider().getCredentials(tenantId)).rejects.toBeInstanceOf(TenantContextError);
      expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(0);
    },
  );

  it("STSの応答に認証情報が無ければ失敗し、キャッシュしない", async () => {
    sts.on(AssumeRoleCommand).resolvesOnce({}).callsFake(() => credentialsExpiringIn(15 * 60 * 1000));
    const p = provider();

    await expect(p.getCredentials(TENANT_A)).rejects.toThrow("STSから認証情報を受け取れませんでした");
    await expect(p.getCredentials(TENANT_A)).resolves.toMatchObject({ sessionToken: "token" });
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });
});
