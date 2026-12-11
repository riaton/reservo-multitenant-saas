import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// 単体テストとCDKのアサーションテスト。AWSに接続する否定テストは tests/isolation で別に実行する
export default defineConfig({
  test: {
    testTimeout: 60_000,
    projects: [
      {
        test: {
          name: "server",
          include: ["packages/*/test/**/*.test.ts", "services/*/test/**/*.test.ts", "infra/test/**/*.test.ts"],
          environment: "node",
          testTimeout: 60_000,
        },
      },
      {
        plugins: [react()],
        define: { global: "globalThis" },
        test: {
          name: "web",
          include: ["web/test/**/*.test.{ts,tsx}"],
          environment: "jsdom",
          setupFiles: ["web/test/setup.ts"],
        },
      },
    ],
  },
});
