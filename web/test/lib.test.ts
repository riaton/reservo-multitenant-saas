import { describe, expect, it } from "vitest";
import { ApiError, errorMessage, unwrap } from "../src/api/client";
import { formatPhone, toE164 } from "../src/booking/phone";
import { addDays, dayOf, formatTime, todayIn, zonedIso } from "../src/lib/time";

describe("店舗のタイムゾーンでの日時", () => {
  it("店舗のタイムゾーンの日付と時刻を、オフセット付きの ISO 8601 にする", () => {
    expect(zonedIso("2026-12-05", "14:00", "Asia/Tokyo")).toBe("2026-12-05T14:00:00+09:00");
    expect(zonedIso("2026-12-05", "09:30", "UTC")).toBe("2026-12-05T09:30:00+00:00");
  });

  it("夏時間のあるタイムゾーンでも、その日のオフセットを使う", () => {
    expect(zonedIso("2026-07-01", "10:00", "America/New_York")).toBe("2026-07-01T10:00:00-04:00");
    expect(zonedIso("2026-12-01", "10:00", "America/New_York")).toBe("2026-12-01T10:00:00-05:00");
  });

  it("見ている端末ではなく、店舗のタイムゾーンで日付と時刻を出す", () => {
    // UTC では 12月4日 15:30 だが、東京では 12月5日 0:30
    const iso = "2026-12-04T15:30:00Z";
    expect(dayOf(iso, "Asia/Tokyo")).toBe("2026-12-05");
    expect(formatTime(iso, "Asia/Tokyo")).toBe("00:30");
    expect(todayIn("Asia/Tokyo", new Date(iso))).toBe("2026-12-05");
  });

  it("日付の足し算は暦の上で数える（月をまたぐ）", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});

describe("電話番号", () => {
  it.each([
    ["090-1234-5678", "+819012345678"],
    ["03 1234 5678", "+81312345678"],
    ["０９０１２３４５６７８", "+819012345678"],
    ["+1 415 555 0100", "+14155550100"],
  ])("%s → %s", (input, expected) => {
    expect(toE164(input)).toBe(expected);
  });

  it.each(["1234", "abc", "090-1234"])("%s は受け付けない", (input) => {
    expect(toE164(input)).toBeUndefined();
  });

  it("日本の番号は見慣れた形で表示する", () => {
    expect(formatPhone("+819012345678")).toBe("090-1234-5678");
    expect(formatPhone("+81312345678")).toBe("03-1234-5678");
    expect(formatPhone("+14155550100")).toBe("+14155550100");
  });
});

describe("API のエラー", () => {
  it("problem+json の type の末尾をコードにする", async () => {
    const error = await unwrap(
      Promise.resolve({
        error: { type: "https://docs.reservo.app/problems/slot-full", title: "満席です", status: 409 },
        response: new Response(null, { status: 409 }),
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: "slot-full", message: "満席です" });
  });

  it("入力の誤りは、項目ごとの理由も出す", () => {
    const error = new ApiError({
      status: 400,
      title: "入力内容に誤りがあります",
      errors: [{ pointer: "/customer/email", detail: "メールアドレスの形式ではありません" }],
    });
    expect(errorMessage(error)).toBe("入力内容に誤りがあります：メールアドレスの形式ではありません");
  });

  it("通信できなかったときの文言", () => {
    expect(errorMessage(new TypeError("Failed to fetch"))).toBe("通信できませんでした。ネットワークを確認してください");
  });
});
