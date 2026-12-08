import { ScopedCredentialsProvider, withTenantContext } from "@reservo/tenant-context";
import { LogMailer, type Mailer, SesMailer } from "./lib/mailer.js";
import { guardUnknownShop } from "./public/guard.js";
import { publicApiRoutes } from "./public/routes.js";
import { createRouter } from "./router.js";
import { tenantApiRoutes } from "./routes.js";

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

/** テナントAPI（/v1）のすべての経路を受け持つLambda */
export const tenantApiHandler = withTenantContext(createRouter(tenantApiRoutes), options);

/** メールの送り方。検証環境の既定はログに出すだけ（MAIL_MODE=log） */
function mailerFromEnv(): Mailer {
  return process.env.MAIL_MODE === "ses" ? new SesMailer(env("MAIL_FROM")) : new LogMailer();
}

/** 公開API（/public/{slug}）のすべての経路を受け持つLambda */
export const publicApiHandler = guardUnknownShop(
  withTenantContext(
    createRouter(publicApiRoutes({ mailer: mailerFromEnv(), webBaseUrl: env("PUBLIC_WEB_BASE_URL") })),
    options,
  ),
);
