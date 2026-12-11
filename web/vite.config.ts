import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// 本番は CloudFront が画面と API を同じドメインで配信する（ADR-008）。
// 開発中は Vite が /v1 と /public を API Gateway に中継して、同じ形にそろえる
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiUrl = env.RESERVO_API_URL?.replace(/\/$/, "");
  const proxy = apiUrl
    ? Object.fromEntries(
        ["/v1", "/public"].map((path) => [path, { target: apiUrl, changeOrigin: true, rewrite: (p: string) => `${new URL(apiUrl).pathname}${p}` }]),
      )
    : undefined;
  return {
    plugins: [react()],
    // amazon-cognito-identity-js が Node の global を参照する
    define: { global: "globalThis" },
    server: { port: 5173, ...(proxy ? { proxy } : {}) },
    build: { sourcemap: true },
  };
});
