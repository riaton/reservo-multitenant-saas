import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeletionHandler, type DeletionDeps } from "../src/deletion.js";

const ddb = mockClient(DynamoDBDocumentClient);
const TENANT = "01JDQ8K3ZB4X7M2N5P6R8S9T0V";

const tenant = (status = "deleting", isolation = "pool") => ({
  PK: `TENANT#${TENANT}`,
  SK: "META",
  tenantId: TENANT,
  slug: "salon-a",
  status,
  isolation,
  apiKeyId: "key-1",
  version: 4,
});

let deps: DeletionDeps & {
  deleteApiKey: ReturnType<typeof vi.fn>;
  listUsernames: ReturnType<typeof vi.fn>;
  deleteUser: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  ddb.reset();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  deps = {
    db: DynamoDBDocumentClient.from(new DynamoDBClient({ region: "ap-northeast-1" })),
    registryTable: "ReservoTenants",
    poolTable: "ReservoTenantData",
    deleteApiKey: vi.fn().mockResolvedValue(undefined),
    listUsernames: vi.fn().mockResolvedValue(["user-1", "user-2"]),
    deleteUser: vi.fn().mockResolvedValue(undefined),
    scanSegments: 1,
  };
});

describe("テナントの削除", () => {
  it("そのテナントのアイテム、APIキー、ユーザー、slugのロックを消し、台帳を deleted にする", async () => {
    ddb.on(GetCommand).resolves({ Item: tenant() });
    const keys = Array.from({ length: 30 }, (_, i) => ({ PK: `${TENANT}#MENU`, SK: String(i) }));
    ddb.on(ScanCommand).resolves({ Items: keys });
    ddb.on(BatchWriteCommand).resolves({});
    ddb.on(TransactWriteCommand).resolves({});

    await createDeletionHandler(deps)({ tenantId: TENANT });

    const scan = ddb.commandCalls(ScanCommand)[0]?.args[0].input;
    // 区切り文字まで含めて絞る（あるテナントIDが別のテナントIDの先頭と一致しても巻き込まない）
    expect(scan?.ExpressionAttributeValues).toEqual({ ":prefix": `${TENANT}#` });
    expect(ddb.commandCalls(BatchWriteCommand)).toHaveLength(2); // 25件ずつ
    expect(deps.deleteApiKey).toHaveBeenCalledWith("key-1");
    expect(deps.deleteUser).toHaveBeenCalledTimes(2);

    const tx = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(tx[0]?.Delete?.Key).toEqual({ PK: "SLUG#salon-a", SK: "META" });
    expect(tx[1]?.Update?.UpdateExpression).toContain("REMOVE slug, apiKeyValue");
    expect(tx[1]?.Update?.ExpressionAttributeValues?.[":deleted"]).toBe("deleted");
  });

  it("処理されなかった項目は再試行する", async () => {
    ddb.on(GetCommand).resolves({ Item: tenant() });
    ddb.on(ScanCommand).resolves({ Items: [{ PK: `${TENANT}#MENU`, SK: "1" }] });
    ddb
      .on(BatchWriteCommand)
      .resolvesOnce({ UnprocessedItems: { ReservoTenantData: [{ DeleteRequest: { Key: { PK: `${TENANT}#MENU`, SK: "1" } } }] } })
      .resolves({});
    ddb.on(TransactWriteCommand).resolves({});

    await createDeletionHandler(deps)({ tenantId: TENANT });

    expect(ddb.commandCalls(BatchWriteCommand)).toHaveLength(2);
  });

  it("deleting でなければ何もしない（二重起動しても安全）", async () => {
    ddb.on(GetCommand).resolves({ Item: tenant("active") });
    await createDeletionHandler(deps)({ tenantId: TENANT });
    expect(ddb.commandCalls(ScanCommand)).toHaveLength(0);
    expect(deps.deleteApiKey).not.toHaveBeenCalled();
  });

  it("途中で失敗したら failed にして、例外を投げる", async () => {
    ddb.on(GetCommand).resolves({ Item: tenant() });
    ddb.on(ScanCommand).resolves({ Items: [] });
    ddb.on(UpdateCommand).resolves({});
    deps.deleteApiKey.mockRejectedValue(new Error("boom"));

    await expect(createDeletionHandler(deps)({ tenantId: TENANT })).rejects.toThrow("boom");
    expect(ddb.commandCalls(UpdateCommand)[0]?.args[0].input.ExpressionAttributeValues?.[":failed"]).toBe("failed");
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("silo はまだ削除できない（failed にする）", async () => {
    ddb.on(GetCommand).resolves({ Item: tenant("deleting", "silo") });
    ddb.on(UpdateCommand).resolves({});
    await expect(createDeletionHandler(deps)({ tenantId: TENANT })).rejects.toThrow();
    expect(ddb.commandCalls(ScanCommand)).toHaveLength(0);
  });
});
