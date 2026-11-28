import { ScopedCredentialsProvider, withTenantContext } from "@reservo/tenant-context";
import { getTenant } from "./handlers/get-tenant.js";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`環境変数 ${name} がありません`);
  return value;
}

// 業務Lambdaの実行ロールにはDBの権限が無い。DBに触れるのは、ここで引き受けるテナント専用の認証情報だけ
const options = {
  credentials: new ScopedCredentialsProvider({ roleArn: env("TENANT_SCOPED_ROLE_ARN") }),
  tables: {
    pool: env("POOL_TABLE"),
    siloPrefix: env("SILO_TABLE_PREFIX"),
    ledger: env("LEDGER_TABLE"),
  },
};

export const getTenantHandler = withTenantContext(getTenant, options);
