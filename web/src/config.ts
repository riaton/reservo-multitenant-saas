/**
 * 実行時の設定。本番はデプロイ時に置かれる /config.json から読む（ビルドを環境ごとに作り直さないため）。
 * 開発サーバーでは .env.local の VITE_* を使う。
 */
export interface AppConfig {
  readonly region: string;
  readonly userPoolId: string;
  readonly userPoolClientId: string;
}

let loaded: AppConfig | undefined;

export async function loadConfig(): Promise<AppConfig> {
  if (loaded) return loaded;
  if (import.meta.env.DEV && import.meta.env.VITE_USER_POOL_ID) {
    const userPoolId = String(import.meta.env.VITE_USER_POOL_ID);
    loaded = {
      region: userPoolId.split("_")[0] ?? "ap-northeast-1",
      userPoolId,
      userPoolClientId: String(import.meta.env.VITE_USER_POOL_CLIENT_ID ?? ""),
    };
    return loaded;
  }
  const response = await fetch("/config.json", { cache: "no-store" });
  if (!response.ok) throw new Error("設定ファイル（/config.json）を読み込めませんでした");
  loaded = (await response.json()) as AppConfig;
  return loaded;
}

export function config(): AppConfig {
  if (!loaded) throw new Error("設定がまだ読み込まれていません");
  return loaded;
}

/** テストで設定を差し込む */
export function setConfigForTest(value: AppConfig): void {
  loaded = value;
}
