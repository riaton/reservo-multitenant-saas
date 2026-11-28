import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import type { AwsCredentialIdentity } from "@smithy/types";
import { TenantContextError, ULID_PATTERN } from "./context.js";

export interface ScopedCredentialsProviderOptions {
  /** 引き受けるロール（TenantScopedRole）のARN */
  readonly roleArn: string;
  readonly sts?: STSClient;
  /** 一時認証情報の有効期間（秒）。ロールの連鎖の上限は1時間 */
  readonly durationSeconds?: number;
  /** 期限のこの時間前になったら取り直す（ミリ秒） */
  readonly refreshBeforeMs?: number;
  readonly now?: () => number;
}

interface CacheEntry {
  readonly credentials: AwsCredentialIdentity;
  readonly expiresAt: number;
}

/**
 * tenant_id のセッションタグを付けて TenantScopedRole を引き受け、
 * そのテナントの行しか触れない一時認証情報を返す。
 *
 * 認証情報はテナントごとにLambdaのメモリへキャッシュし、同時に来たリクエストは1回のAssumeRoleにまとめる。
 */
export class ScopedCredentialsProvider {
  readonly #roleArn: string;
  readonly #sts: STSClient;
  readonly #durationSeconds: number;
  readonly #refreshBeforeMs: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #inflight = new Map<string, Promise<AwsCredentialIdentity>>();

  constructor(options: ScopedCredentialsProviderOptions) {
    this.#roleArn = options.roleArn;
    this.#sts = options.sts ?? new STSClient({});
    this.#durationSeconds = options.durationSeconds ?? 900;
    this.#refreshBeforeMs = options.refreshBeforeMs ?? 5 * 60 * 1000;
    this.#now = options.now ?? Date.now;
  }

  async getCredentials(tenantId: string): Promise<AwsCredentialIdentity> {
    if (!ULID_PATTERN.test(tenantId)) {
      throw new TenantContextError("tenantId の形式が不正です");
    }

    const cached = this.#cache.get(tenantId);
    if (cached && cached.expiresAt - this.#refreshBeforeMs > this.#now()) {
      return cached.credentials;
    }

    const pending = this.#inflight.get(tenantId);
    if (pending) {
      return pending;
    }

    const request = this.#assume(tenantId).finally(() => this.#inflight.delete(tenantId));
    this.#inflight.set(tenantId, request);
    return request;
  }

  async #assume(tenantId: string): Promise<AwsCredentialIdentity> {
    const { Credentials } = await this.#sts.send(
      new AssumeRoleCommand({
        RoleArn: this.#roleArn,
        RoleSessionName: `tenant-${tenantId}`,
        DurationSeconds: this.#durationSeconds,
        Tags: [{ Key: "tenant_id", Value: tenantId }],
      }),
    );

    if (!Credentials?.AccessKeyId || !Credentials.SecretAccessKey || !Credentials.SessionToken || !Credentials.Expiration) {
      throw new Error("STSから認証情報を受け取れませんでした");
    }

    const credentials: AwsCredentialIdentity = {
      accessKeyId: Credentials.AccessKeyId,
      secretAccessKey: Credentials.SecretAccessKey,
      sessionToken: Credentials.SessionToken,
      expiration: Credentials.Expiration,
    };
    this.#cache.set(tenantId, { credentials, expiresAt: Credentials.Expiration.getTime() });
    return credentials;
  }
}
