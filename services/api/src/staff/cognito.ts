import {
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  type CognitoIdentityProviderClient,
  UsernameExistsException,
  UserNotFoundException,
} from "@aws-sdk/client-cognito-identity-provider";
import { EmailTakenError, type StaffIdentity } from "./identity.js";

/** Cognito のユーザープールを使う実装 */
export function cognitoStaffIdentity(client: CognitoIdentityProviderClient, userPoolId: string): StaffIdentity {
  return {
    async createUser({ email, displayName, tenantId, role }) {
      try {
        const { User } = await client.send(
          new AdminCreateUserCommand({
            UserPoolId: userPoolId,
            // メールアドレスがユーザー名になる設定。実際のユーザー名（sub）は結果から受け取る
            Username: email,
            DesiredDeliveryMediums: ["EMAIL"],
            UserAttributes: [
              { Name: "email", Value: email },
              { Name: "email_verified", Value: "true" },
              { Name: "name", Value: displayName },
              { Name: "custom:tenant_id", Value: tenantId },
              { Name: "custom:role", Value: role },
            ],
          }),
        );
        if (!User?.Username) throw new Error("作成したユーザーのIDが返りませんでした");
        return { userId: User.Username };
      } catch (error) {
        if (error instanceof UsernameExistsException) throw new EmailTakenError(email);
        throw error;
      }
    },

    async getUser(userId) {
      try {
        const user = await client.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: userId }));
        return {
          tenantId: user.UserAttributes?.find((a) => a.Name === "custom:tenant_id")?.Value,
          confirmed: user.UserStatus === "CONFIRMED",
        };
      } catch (error) {
        if (error instanceof UserNotFoundException) return undefined;
        throw error;
      }
    },

    async deleteUser(userId) {
      try {
        await client.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: userId }));
      } catch (error) {
        if (!(error instanceof UserNotFoundException)) throw error;
      }
    },
  };
}
