import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { beforeEach, describe, expect, it } from "vitest";
import { createMenu, getMenu, listMenus, updateMenu } from "../src/handlers/menus.js";
import { getTenant, updateTenant } from "../src/handlers/tenant.js";
import { context, ddb, event, MENU_ID, parse, problemOf, scope, TENANT_A } from "./helpers.js";

beforeEach(() => ddb.reset());

const conditionFailed = (item?: Record<string, unknown>) =>
  new ConditionalCheckFailedException({
    message: "The conditional request failed",
    $metadata: {},
    ...(item ? { Item: marshall(item) } : {}),
  });

describe("テナントの設定", () => {
  it("GET は {tenantId}#TENANT / PROFILE を読み、内部のキーを返さない", async () => {
    ddb.on(GetCommand).resolves({ Item: { PK: `${TENANT_A}#TENANT`, SK: "PROFILE", name: "A", plan: "free", version: 3 } });
    const result = await getTenant(event(), scope("staff"), context);

    expect(ddb.commandCalls(GetCommand)[0]?.args[0].input.Key).toEqual({ PK: `${TENANT_A}#TENANT`, SK: "PROFILE" });
    expect(result.headers?.etag).toBe('"v3"');
    // プランは台帳（オーソライザーの context）の値を返す。設定のアイテムに残る古い値は使わない
    expect(parse(result)).toEqual({ tenantId: TENANT_A, name: "A", plan: "standard", version: 3 });
  });

  it("PATCH は If-Match が無ければ 428", async () => {
    const error = await problemOf(updateTenant(event({ body: { name: "B" } }), scope(), context));
    expect(error).toMatchObject({ status: 428, type: "precondition-required" });
  });

  it("PATCH はバージョンを条件に更新し、上げたバージョンを ETag で返す", async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { PK: "x", SK: "PROFILE", name: "B", version: 4 } });
    const result = await updateTenant(
      event({ headers: { "If-Match": '"v3"' }, body: { name: "B" } }),
      scope(),
      context,
    );

    const input = ddb.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(input?.ConditionExpression).toBe("attribute_exists(PK) AND #version = :expected");
    expect(input?.ExpressionAttributeValues?.[":expected"]).toBe(3);
    expect(result.headers?.etag).toBe('"v4"');
  });

  it("PATCH でバージョンが合わなければ 412", async () => {
    ddb.on(UpdateCommand).rejects(conditionFailed({ version: 5 }));
    const error = await problemOf(
      updateTenant(event({ headers: { "if-match": '"v3"' }, body: { name: "B" } }), scope(), context),
    );
    expect(error).toMatchObject({ status: 412, type: "version-mismatch" });
  });

  it("PATCH で slug や plan は変えられない（未知の項目は 400）", async () => {
    const error = await problemOf(
      updateTenant(event({ headers: { "If-Match": '"v1"' }, body: { plan: "enterprise" } }), scope(), context),
    );
    expect(error).toMatchObject({ status: 400, type: "validation-error" });
  });
});

describe("メニュー", () => {
  it("一覧は既定で受付中のものだけを返す", async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ PK: `${TENANT_A}#MENU`, SK: MENU_ID, menuId: MENU_ID, active: true }] });
    const result = await listMenus(event(), scope("staff"), context);

    const input = ddb.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(input?.ExpressionAttributeValues).toMatchObject({ ":pk": `${TENANT_A}#MENU`, ":true": true });
    expect(input?.FilterExpression).toBe("active = :true");
    expect(parse(result)).toEqual({ items: [{ menuId: MENU_ID, active: true }] });
  });

  it("他テナントのキーを入れたカーソルは 400", async () => {
    const forged = Buffer.from(JSON.stringify({ PK: "01JDQ9M7AC5Y8N3P6Q7S9T0V1W#MENU", SK: "x" })).toString("base64url");
    const error = await problemOf(listMenus(event({ query: { cursor: forged } }), scope(), context));
    expect(error).toMatchObject({ status: 400, type: "validation-error" });
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(0);
  });

  it("作成すると 201、Location と ETag を返す", async () => {
    ddb.on(PutCommand).resolves({});
    const result = await createMenu(
      event({ body: { name: "カット", durationMinutes: 60, priceJpy: 5500 } }),
      scope(),
      context,
    );

    const body = parse(result);
    expect(result.statusCode).toBe(201);
    expect(result.headers?.location).toBe(`/v1/menus/${String(body.menuId)}`);
    expect(result.headers?.etag).toBe('"v1"');
    expect(body).toMatchObject({ name: "カット", active: true, version: 1 });
    expect(ddb.commandCalls(PutCommand)[0]?.args[0].input.Item).toMatchObject({ PK: `${TENANT_A}#MENU`, SK: body.menuId });
  });

  it.each([
    ["所要時間が5分単位でない", { name: "カット", durationMinutes: 62, priceJpy: 5500 }],
    ["価格が負", { name: "カット", durationMinutes: 60, priceJpy: -1 }],
    ["名前が空", { name: " ", durationMinutes: 60, priceJpy: 0 }],
  ])("%sと 400", async (_, body) => {
    const error = await problemOf(createMenu(event({ body }), scope(), context));
    expect(error).toMatchObject({ status: 400 });
  });

  it("存在しないメニューは 404", async () => {
    ddb.on(GetCommand).resolves({});
    const error = await problemOf(getMenu(event({ path: { menuId: MENU_ID } }), scope(), context));
    expect(error).toMatchObject({ status: 404 });
  });

  it("IDの形式が違えば 400", async () => {
    const error = await problemOf(getMenu(event({ path: { menuId: "abc" } }), scope(), context));
    expect(error).toMatchObject({ status: 400 });
  });

  it("更新対象が無ければ 404", async () => {
    ddb.on(UpdateCommand).rejects(conditionFailed());
    const error = await problemOf(
      updateMenu(event({ path: { menuId: MENU_ID }, headers: { "If-Match": '"v1"' }, body: { active: false } }), scope(), context),
    );
    expect(error).toMatchObject({ status: 404 });
  });
});
