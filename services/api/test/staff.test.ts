import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { Role } from "@reservo/tenant-context";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRouter } from "../src/router.js";
import { EmailTakenError, type StaffIdentity } from "../src/staff/identity.js";
import { staffApiRoutes } from "../src/staff/routes.js";
import { context, ddb, event, parse, scope, TENANT_A } from "./helpers.js";

const STAFF_ID = "2c4a230c-5085-4924-a3e1-25fb4fc5965b";
const OTHER_TENANT = "01JDQZZZZZZZZZZZZZZZZZZZZZ";

let identity: { [K in keyof StaffIdentity]: ReturnType<typeof vi.fn> };
let handler: ReturnType<typeof createRouter>;

const staffItem = (overrides: Record<string, unknown> = {}) => ({
  PK: `${TENANT_A}#TENANT`,
  SK: `STAFF#${STAFF_ID}`,
  userId: STAFF_ID,
  email: "misaki@salon-a.example",
  displayName: "田中 美咲",
  role: "staff",
  status: "active",
  createdAt: "2026-12-01T00:00:00.000Z",
  ...overrides,
});

const cancelled = (codes: string[]) =>
  new TransactionCanceledException({
    message: "cancelled",
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

beforeEach(() => {
  ddb.reset();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  identity = {
    createUser: vi.fn().mockResolvedValue({ userId: STAFF_ID }),
    getUser: vi.fn().mockResolvedValue({ tenantId: TENANT_A, confirmed: true }),
    deleteUser: vi.fn().mockResolvedValue(undefined),
  };
  handler = createRouter(staffApiRoutes(identity as unknown as StaffIdentity));
});

const call = (init: Parameters<typeof event>[0], role: Role = "manager") => handler(event(init), scope(role), context);

describe("権限", () => {
  it.each([
    ["GET", "/v1/staff"],
    ["POST", "/v1/staff"],
    ["DELETE", "/v1/staff/{userId}"],
  ])("スタッフは %s %s を呼べない（403）", async (method, resource) => {
    const res = await call({ method, resource, path: { userId: STAFF_ID }, body: {} }, "staff");
    expect(res.statusCode).toBe(403);
    expect(identity.createUser).not.toHaveBeenCalled();
    expect(identity.deleteUser).not.toHaveBeenCalled();
  });
});

describe("POST /v1/staff", () => {
  const create = (body: unknown) => call({ method: "POST", resource: "/v1/staff", body });

  it("Cognito にテナントIDを固定して作り、名簿に載せる", async () => {
    ddb.on(TransactWriteCommand).resolves({});

    const res = await create({ email: "misaki@salon-a.example", displayName: "田中 美咲" });

    expect(res.statusCode).toBe(201);
    expect(parse(res)).toMatchObject({ userId: STAFF_ID, role: "staff", status: "invited" });
    expect(res.headers?.location).toBe(`/v1/staff/${STAFF_ID}`);
    expect(identity.createUser).toHaveBeenCalledWith({
      email: "misaki@salon-a.example",
      displayName: "田中 美咲",
      role: "staff",
      tenantId: TENANT_A,
    });
    const tx = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(tx).toHaveLength(1); // スタッフなら店舗管理者の人数は変えない
    expect(tx[0]?.Put?.Item).toMatchObject({ PK: `${TENANT_A}#TENANT`, SK: `STAFF#${STAFF_ID}` });
  });

  it("店舗管理者を作ると、店舗管理者の人数を1増やす", async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await create({ email: "owner2@salon-a.example", displayName: "佐藤", role: "manager" });
    const tx = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(tx[1]?.Update).toMatchObject({ Key: { PK: `${TENANT_A}#TENANT`, SK: "STAFFCOUNT" }, UpdateExpression: "ADD managers :one" });
  });

  it("入力でテナントIDを指定させない（400）", async () => {
    const res = await create({ email: "x@example.com", displayName: "x", tenantId: OTHER_TENANT });
    expect(res.statusCode).toBe(400);
    expect(identity.createUser).not.toHaveBeenCalled();
  });

  it("使われているメールアドレスは 409 email-taken", async () => {
    identity.createUser.mockRejectedValue(new EmailTakenError("x"));
    const res = await create({ email: "taken@example.com", displayName: "x" });
    expect(res.statusCode).toBe(409);
    expect(parse(res).type).toBe("https://docs.reservo.app/problems/email-taken");
  });

  it("名簿に載せられなければ、作ったユーザーを消す", async () => {
    ddb.on(TransactWriteCommand).rejects(new Error("boom"));
    const res = await create({ email: "misaki@salon-a.example", displayName: "田中 美咲" });
    expect(res.statusCode).toBe(500);
    expect(identity.deleteUser).toHaveBeenCalledWith(STAFF_ID);
  });
});

describe("GET /v1/staff", () => {
  it("自テナントの名簿だけを読み、招待中のものは Cognito で状態を確かめる", async () => {
    ddb.on(QueryCommand).resolves({ Items: [staffItem({ status: "invited" }), staffItem({ userId: "u2", status: "active" })] });
    ddb.on(UpdateCommand).resolves({});

    const res = await call({ method: "GET", resource: "/v1/staff" });

    expect(res.statusCode).toBe(200);
    const items = (parse(res) as { items: Record<string, unknown>[] }).items;
    expect(items.map((i) => i.status)).toEqual(["active", "active"]);
    expect(items[0]).not.toHaveProperty("PK");
    expect(identity.getUser).toHaveBeenCalledTimes(1);
    const q = ddb.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(q?.ExpressionAttributeValues).toEqual({ ":pk": `${TENANT_A}#TENANT`, ":prefix": "STAFF#" });
  });

  it("他テナントのパーティションを指すカーソルは 400", async () => {
    const cursor = Buffer.from(JSON.stringify({ PK: `${OTHER_TENANT}#TENANT`, SK: "STAFF#x" })).toString("base64url");
    const res = await call({ method: "GET", resource: "/v1/staff", query: { cursor } });
    expect(res.statusCode).toBe(400);
  });
});

describe("DELETE /v1/staff/{userId}", () => {
  const del = (userId = STAFF_ID) => call({ method: "DELETE", resource: "/v1/staff/{userId}", path: { userId } });

  it("名簿と Cognito の両方から消す", async () => {
    ddb.on(GetCommand).resolves({ Item: staffItem() });
    ddb.on(TransactWriteCommand).resolves({});

    const res = await del();

    expect(res.statusCode).toBe(204);
    expect(identity.deleteUser).toHaveBeenCalledWith(STAFF_ID);
  });

  it("名簿に無いユーザー（他テナントのユーザーを含む）は、Cognito に問い合わせずに 404", async () => {
    ddb.on(GetCommand).resolves({});
    const res = await del();
    expect(res.statusCode).toBe(404);
    expect(identity.getUser).not.toHaveBeenCalled();
    expect(identity.deleteUser).not.toHaveBeenCalled();
  });

  it("Cognito の所属テナントが違えば、何も消さずに 404", async () => {
    ddb.on(GetCommand).resolves({ Item: staffItem() });
    identity.getUser.mockResolvedValue({ tenantId: OTHER_TENANT, confirmed: true });
    const res = await del();
    expect(res.statusCode).toBe(404);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(identity.deleteUser).not.toHaveBeenCalled();
  });

  it("自分自身は 409 cannot-delete-self", async () => {
    const self = "6a9b1c7e-0000-4000-8000-000000000001";
    const s = scope();
    const res = await handler(
      event({ method: "DELETE", resource: "/v1/staff/{userId}", path: { userId: self } }),
      { ...s, tenant: { ...s.tenant, userId: self } },
      context,
    );
    expect(res.statusCode).toBe(409);
    expect(parse(res).type).toBe("https://docs.reservo.app/problems/cannot-delete-self");
  });

  it("店舗管理者を消すときは、人数が2人以上であることを条件にする。最後の1人なら 409 last-manager", async () => {
    ddb.on(GetCommand).resolves({ Item: staffItem({ role: "manager" }) });
    ddb.on(TransactWriteCommand).rejects(cancelled(["None", "ConditionalCheckFailed"]));

    const res = await del();

    expect(res.statusCode).toBe(409);
    expect(parse(res).type).toBe("https://docs.reservo.app/problems/last-manager");
    const tx = ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];
    expect(tx[1]?.Update?.ConditionExpression).toBe("managers > :one");
    expect(identity.deleteUser).not.toHaveBeenCalled();
  });

  it("Cognito から消せなければ、名簿と人数を元に戻す", async () => {
    ddb.on(GetCommand).resolves({ Item: staffItem({ role: "manager" }) });
    ddb.on(TransactWriteCommand).resolves({});
    ddb.on(PutCommand).resolves({});
    ddb.on(UpdateCommand).resolves({});
    identity.deleteUser.mockRejectedValue(new Error("boom"));

    const res = await del();

    expect(res.statusCode).toBe(500);
    expect(ddb.commandCalls(PutCommand)[0]?.args[0].input.Item).toMatchObject({ SK: `STAFF#${STAFF_ID}` });
    expect(ddb.commandCalls(UpdateCommand)[0]?.args[0].input.UpdateExpression).toBe("ADD managers :one");
  });
});
