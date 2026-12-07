import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/lib/errors.js";
import { createRouter } from "../src/router.js";
import { context, event, parse, scope } from "./helpers.js";

const ok = vi.fn(async () => ({ statusCode: 200, body: "{}" }));

const router = createRouter([
  { method: "GET", resource: "/v1/things", roles: ["manager", "staff"], handler: ok },
  { method: "POST", resource: "/v1/things", roles: ["manager"], handler: ok },
  {
    method: "GET",
    resource: "/v1/broken",
    roles: ["manager"],
    handler: async () => {
      throw new Error("secret internal detail");
    },
  },
  {
    method: "GET",
    resource: "/v1/conflict",
    roles: ["manager"],
    handler: async () => {
      throw new HttpError(409, "slot-full", "この枠は満席になりました");
    },
  },
]);

describe("createRouter", () => {
  it("店舗管理者だけの経路をスタッフが呼ぶと 403", async () => {
    const result = await router(event({ method: "POST", resource: "/v1/things" }), scope("staff"), context);
    expect(result.statusCode).toBe(403);
    expect(parse(result).type).toBe("https://docs.reservo.app/problems/forbidden");
  });

  it("公開API用の role（anyone）ではテナントAPIを呼べない", async () => {
    const result = await router(event({ method: "GET", resource: "/v1/things" }), scope("anyone"), context);
    expect(result.statusCode).toBe(403);
  });

  it("許可されたロールなら業務ハンドラーを呼ぶ", async () => {
    const result = await router(event({ method: "GET", resource: "/v1/things" }), scope("staff"), context);
    expect(result.statusCode).toBe(200);
  });

  it("未登録の経路は 404", async () => {
    const result = await router(event({ method: "DELETE", resource: "/v1/things" }), scope(), context);
    expect(result.statusCode).toBe(404);
  });

  it("HttpError は problem+json に変換する", async () => {
    const result = await router(event({ method: "GET", resource: "/v1/conflict" }), scope(), context);
    expect(result.statusCode).toBe(409);
    expect(result.headers?.["content-type"]).toBe("application/problem+json");
    expect(parse(result)).toMatchObject({ type: "https://docs.reservo.app/problems/slot-full", status: 409 });
  });

  it("想定外の例外は 500 にし、内部の詳細をレスポンスに含めない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await router(event({ method: "GET", resource: "/v1/broken" }), scope(), context);
    expect(result.statusCode).toBe(500);
    expect(result.body).not.toContain("secret internal detail");
    expect(parse(result).instance).toBe("req-1");
  });
});
