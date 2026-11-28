import { defineConfig } from "vitest/config";

// 単体テストとCDKのアサーションテスト。AWSに接続する否定テストは tests/isolation で別に実行する
export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "services/*/test/**/*.test.ts", "infra/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
  },
});
