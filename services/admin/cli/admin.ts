/**
 * 管理API（/admin）を呼ぶ、プラットフォーム運営者向けのコマンド。
 * 手元のAWS認証情報で SigV4 署名する。呼ぶには、スタックの出力 AdminInvokePolicyArn のポリシーが必要。
 *
 *   pnpm admin list [--status active]
 *   pnpm admin create --slug salon-a --name ヘアサロンA --plan standard --email owner@example.com --manager 山田花子 [--timezone Asia/Tokyo]
 *   pnpm admin get <tenantId>
 *   pnpm admin wait <tenantId>             作成・削除が終わるまで待つ
 *   pnpm admin suspend <tenantId>
 *   pnpm admin resume <tenantId>
 *   pnpm admin plan <tenantId> <free|standard>
 *   pnpm admin delete <tenantId>
 *
 * 環境変数：STAGE（既定 dev）、AWS_REGION（既定 ap-northeast-1）、ADMIN_API_URL（省略時はスタックの出力から引く）
 */
import { Hash } from "@smithy/hash-node";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import { parseArgs } from "node:util";

const stage = process.env.STAGE ?? "dev";
const region = process.env.AWS_REGION ?? "ap-northeast-1";

async function apiUrl(): Promise<URL> {
  if (process.env.ADMIN_API_URL) return new URL(process.env.ADMIN_API_URL);
  const { Stacks } = await new CloudFormationClient({ region }).send(
    new DescribeStacksCommand({ StackName: `Reservo-${stage}-Api` }),
  );
  const url = Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === "ApiUrl")?.OutputValue;
  if (!url) throw new Error(`スタック Reservo-${stage}-Api の出力 ApiUrl が見つかりません`);
  return new URL(url);
}

const signer = new SignatureV4({ service: "execute-api", region, credentials: defaultProvider(), sha256: Hash.bind(null, "sha256") });

interface Response {
  status: number;
  etag?: string;
  body: Record<string, unknown>;
}

async function request(method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  const base = await apiUrl();
  const url = new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base);
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  const signed = await signer.sign({
    method,
    protocol: url.protocol,
    hostname: url.hostname,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    headers: {
      host: url.hostname,
      ...(body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    ...(body ? { body } : {}),
  });
  const response = await fetch(url, { method, headers: signed.headers, ...(body ? { body } : {}) });
  const etag = response.headers.get("etag") ?? undefined;
  return {
    status: response.status,
    ...(etag ? { etag } : {}),
    body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

function print(res: Response) {
  console.log(JSON.stringify(res.body, null, 2));
  if (res.status >= 400) process.exitCode = 1;
}

async function patch(tenantId: string, changes: Record<string, unknown>) {
  const current = await request("GET", `/admin/tenants/${tenantId}`);
  if (!current.etag) return print(current);
  print(await request("PATCH", `/admin/tenants/${tenantId}`, { body: changes, headers: { "if-match": current.etag } }));
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      status: { type: "string" },
      slug: { type: "string" },
      name: { type: "string" },
      plan: { type: "string" },
      email: { type: "string" },
      manager: { type: "string" },
      timezone: { type: "string" },
    },
  });
  const [command, id, arg] = positionals;
  const need = (value: string | undefined, label: string): string => {
    if (!value) throw new Error(`${label} を指定してください`);
    return value;
  };

  switch (command) {
    case "list":
      return print(await request("GET", `/admin/tenants${values.status ? `?status=${values.status}` : ""}`));
    case "create":
      return print(
        await request("POST", "/admin/tenants", {
          body: {
            slug: need(values.slug, "--slug"),
            name: need(values.name, "--name"),
            plan: need(values.plan, "--plan"),
            managerEmail: need(values.email, "--email"),
            managerName: need(values.manager, "--manager"),
            ...(values.timezone ? { timezone: values.timezone } : {}),
          },
        }),
      );
    case "get":
      return print(await request("GET", `/admin/tenants/${need(id, "tenantId")}`));
    case "wait": {
      for (;;) {
        const res = await request("GET", `/admin/tenants/${need(id, "tenantId")}`);
        const status = res.body.status as string | undefined;
        if (res.status >= 400 || (status !== "provisioning" && status !== "deleting")) return print(res);
        console.error(`状態：${status}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    case "suspend":
      return patch(need(id, "tenantId"), { status: "suspended" });
    case "resume":
      return patch(need(id, "tenantId"), { status: "active" });
    case "plan":
      return patch(need(id, "tenantId"), { plan: need(arg, "プラン") });
    case "delete": {
      const tenantId = need(id, "tenantId");
      const current = await request("GET", `/admin/tenants/${tenantId}`);
      if (!current.etag) return print(current);
      return print(await request("DELETE", `/admin/tenants/${tenantId}`, { headers: { "if-match": current.etag } }));
    }
    default:
      console.error("使い方は services/admin/cli/admin.ts の先頭を参照してください");
      process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
