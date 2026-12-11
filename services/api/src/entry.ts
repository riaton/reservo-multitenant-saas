import { withTenantContext } from "@reservo/tenant-context";
import { env, scopeOptions } from "./env.js";
import { LogMailer, type Mailer, SesMailer } from "./lib/mailer.js";
import { guardUnknownShop } from "./public/guard.js";
import { publicApiRoutes } from "./public/routes.js";
import { createRouter } from "./router.js";
import { tenantApiRoutes } from "./routes.js";

const options = scopeOptions();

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
