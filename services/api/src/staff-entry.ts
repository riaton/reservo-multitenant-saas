import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { withTenantContext } from "@reservo/tenant-context";
import { env, scopeOptions } from "./env.js";
import { createRouter } from "./router.js";
import { cognitoStaffIdentity } from "./staff/cognito.js";
import { staffApiRoutes } from "./staff/routes.js";

/**
 * スタッフ管理（/v1/staff）のLambda。Cognito の権限は、このLambdaの実行ロールにだけ付ける（ADR-007）。
 * 名簿（DynamoDB）は、他のLambdaと同じくテナント専用の認証情報で読み書きする。
 */
export const staffApiHandler = withTenantContext(
  createRouter(staffApiRoutes(cognitoStaffIdentity(new CognitoIdentityProviderClient({}), env("USER_POOL_ID")))),
  scopeOptions(),
);
