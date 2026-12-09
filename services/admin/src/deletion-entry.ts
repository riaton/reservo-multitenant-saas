import { APIGatewayClient, DeleteApiKeyCommand } from "@aws-sdk/client-api-gateway";
import {
  AdminDeleteUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  UserNotFoundException,
} from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createDeletionHandler } from "./deletion.js";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`環境変数 ${name} がありません`);
  return value;
}

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const apigw = new APIGatewayClient({});
const cognito = new CognitoIdentityProviderClient({});
const userPoolId = env("USER_POOL_ID");

/** テナントの削除処理（管理APIから非同期で起動される） */
export const deletionHandler = createDeletionHandler({
  db,
  registryTable: env("TENANT_REGISTRY_TABLE"),
  poolTable: env("POOL_TABLE"),
  async deleteApiKey(apiKeyId) {
    try {
      await apigw.send(new DeleteApiKeyCommand({ apiKey: apiKeyId }));
    } catch (error) {
      if (!(error instanceof Error && error.name === "NotFoundException")) throw error;
    }
  },
  async listUsernames(tenantId) {
    // Cognito の ListUsers はカスタム属性で絞り込めないため、全件を見て属性で選ぶ
    const usernames: string[] = [];
    let paginationToken: string | undefined;
    do {
      const page = await cognito.send(
        new ListUsersCommand({ UserPoolId: userPoolId, Limit: 60, PaginationToken: paginationToken }),
      );
      for (const user of page.Users ?? []) {
        const attr = user.Attributes?.find((a) => a.Name === "custom:tenant_id");
        if (attr?.Value === tenantId && user.Username) usernames.push(user.Username);
      }
      paginationToken = page.PaginationToken;
    } while (paginationToken);
    return usernames;
  },
  async deleteUser(username) {
    try {
      await cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }));
    } catch (error) {
      if (!(error instanceof UserNotFoundException)) throw error;
    }
  },
});
