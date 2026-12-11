import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { Schema } from "@reservo/api-types";
import type { TenantHandler } from "@reservo/tenant-context";
import { json } from "../http.js";
import { cancelledIndexes, nowIso } from "../lib/dynamo.js";
import { conflict, notFound } from "../lib/errors.js";
import { decodeCursor, encodeCursor } from "../lib/pagination.js";
import { jsonBody, pathParam, query, validate } from "../lib/request.js";
import { StaffCreate, StaffListQuery, userId as userIdSchema } from "../schemas.js";
import { EmailTakenError, type StaffIdentity } from "./identity.js";

type Staff = Schema<"Staff">;

/**
 * テナントの名簿（ADR-007）。PK = {tenantId}#TENANT, SK = STAFF#{userId}。
 * 店舗管理者の人数は SK = STAFFCOUNT の managers に持つ（最後の店舗管理者を消さないため）。
 * テナント専用の認証情報で読み書きするので、他テナントの名簿は IAM で読めない。
 */
const partition = (tenantId: string) => `${tenantId}#TENANT`;
const staffKey = (tenantId: string, userId: string) => ({ PK: partition(tenantId), SK: `STAFF#${userId}` });
const counterKey = (tenantId: string) => ({ PK: partition(tenantId), SK: "STAFFCOUNT" });

function toStaff(item: Record<string, unknown>): Staff {
  const { userId, email, displayName, role, status, createdAt } = item;
  return { userId, email, displayName, role, status, createdAt } as Staff;
}

const log = (level: "INFO" | "ERROR", message: string, extra: Record<string, unknown>) =>
  (level === "ERROR" ? console.error : console.info)(JSON.stringify({ level, message, ...extra }));

export function staffHandlers(identity: StaffIdentity) {
  /** GET /v1/staff（listStaff） */
  const listStaff: TenantHandler = async (event, { tenant, db, table }) => {
    const q = query(event, StaffListQuery);
    const pk = partition(tenant.tenantId);
    const { Items, LastEvaluatedKey } = await db.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: { ":pk": pk, ":prefix": "STAFF#" },
        Limit: q.limit ?? 50,
        ExclusiveStartKey: decodeCursor(q.cursor, { attribute: "PK", value: pk }),
      }),
    );

    const items = await Promise.all(
      (Items ?? []).map(async (item) => {
        if (item.status !== "invited") return toStaff(item);
        // 初回ログインを済ませたかは Cognito だけが知っている。invited のものだけ問い合わせて名簿を更新する
        const user = await identity.getUser(String(item.userId));
        if (!user?.confirmed) return toStaff(item);
        await db
          .send(
            new UpdateCommand({
              TableName: table,
              Key: staffKey(tenant.tenantId, String(item.userId)),
              UpdateExpression: "SET #status = :active",
              ConditionExpression: "#status = :invited",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: { ":active": "active", ":invited": "invited" },
            }),
          )
          .catch(() => undefined); // 名簿の更新は次の一覧でやり直せる
        return toStaff({ ...item, status: "active" });
      }),
    );

    const nextCursor = encodeCursor(LastEvaluatedKey);
    return json(200, { items, ...(nextCursor ? { nextCursor } : {}) });
  };

  /** POST /v1/staff（createStaff）。Cognito に作ってから名簿に載せる。名簿に載せられなければ Cognito から消す */
  const createStaff: TenantHandler = async (event, { tenant, db, table }) => {
    const input = jsonBody(event, StaffCreate);

    let userId: string;
    try {
      // テナントIDは入力からは受け取らない。オーソライザーが渡したものだけを使う
      ({ userId } = await identity.createUser({ ...input, tenantId: tenant.tenantId }));
    } catch (error) {
      if (error instanceof EmailTakenError) {
        throw conflict("email-taken", "このメールアドレスはすでに登録されています");
      }
      throw error;
    }

    const staff: Staff = { userId, ...input, status: "invited", createdAt: nowIso() };
    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: table,
                Item: { ...staffKey(tenant.tenantId, userId), ...staff },
                ConditionExpression: "attribute_not_exists(PK)",
              },
            },
            ...(input.role === "manager"
              ? [
                  {
                    Update: {
                      TableName: table,
                      Key: counterKey(tenant.tenantId),
                      UpdateExpression: "ADD managers :one",
                      ExpressionAttributeValues: { ":one": 1 },
                    },
                  },
                ]
              : []),
          ],
        }),
      );
    } catch (error) {
      await identity.deleteUser(userId).catch((undo: unknown) =>
        log("ERROR", "名簿とユーザーが食い違いました（ユーザーだけが残っています）", {
          tenantId: tenant.tenantId,
          userId,
          error: undo instanceof Error ? undo.message : String(undo),
        }),
      );
      throw error;
    }

    log("INFO", "スタッフを招待しました", { tenantId: tenant.tenantId, userId, role: input.role, by: tenant.userId });
    return json(201, staff, { location: `/v1/staff/${userId}` });
  };

  /**
   * DELETE /v1/staff/{userId}（deleteStaff）。
   * 名簿（IAMで自テナントに限られる）→ Cognito の属性、の順に自テナントのユーザーかを確かめてから消す。
   */
  const deleteStaff: TenantHandler = async (event, { tenant, db, table }) => {
    const userId = validate(userIdSchema, pathParam(event, "userId"));
    if (userId === tenant.userId) throw conflict("cannot-delete-self", "自分自身は削除できません");

    const key = staffKey(tenant.tenantId, userId);
    const { Item } = await db.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
    if (!Item) throw notFound();

    const user = await identity.getUser(userId);
    if (user && user.tenantId !== tenant.tenantId) {
      // 名簿とCognitoが食い違っている。他テナントのユーザーかもしれないので何もしない
      log("ERROR", "名簿にあるユーザーの所属テナントが一致しません", { tenantId: tenant.tenantId, userId });
      throw notFound();
    }

    const isManager = Item.role === "manager";
    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            { Delete: { TableName: table, Key: key, ConditionExpression: "attribute_exists(PK)" } },
            ...(isManager
              ? [
                  {
                    Update: {
                      TableName: table,
                      Key: counterKey(tenant.tenantId),
                      UpdateExpression: "SET managers = managers - :one",
                      // 同時に2人を消しても、店舗管理者が0人にならない
                      ConditionExpression: "managers > :one",
                      ExpressionAttributeValues: { ":one": 1 },
                    },
                  },
                ]
              : []),
          ],
        }),
      );
    } catch (error) {
      const failed = cancelledIndexes(error);
      if (failed?.some((f) => f.index === 1)) throw conflict("last-manager", "最後の店舗管理者は削除できません");
      if (failed?.some((f) => f.index === 0)) throw notFound();
      throw error;
    }

    if (user) {
      try {
        await identity.deleteUser(userId);
      } catch (error) {
        // ログインできるユーザーを名簿から消したままにしない。名簿を元に戻す
        await db.send(new PutCommand({ TableName: table, Item }));
        if (isManager) {
          await db.send(
            new UpdateCommand({
              TableName: table,
              Key: counterKey(tenant.tenantId),
              UpdateExpression: "ADD managers :one",
              ExpressionAttributeValues: { ":one": 1 },
            }),
          );
        }
        throw error;
      }
    }

    log("INFO", "スタッフを削除しました", { tenantId: tenant.tenantId, userId, by: tenant.userId });
    return { statusCode: 204, headers: {}, body: "" };
  };

  return { listStaff, createStaff, deleteStaff };
}
