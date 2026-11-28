import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from "aws-lambda";
import type { TenantContext } from "./context.js";
import { TenantContextError, tenantContextFromAuthorizer } from "./context.js";
import type { ScopedCredentialsProvider } from "./credentials.js";

export interface TableNames {
  /** Free・Standard が共有するテーブル */
  readonly pool: string;
  /** silo のテーブル名の接頭辞。実際の名前は `${siloPrefix}${tenantId}` */
  readonly siloPrefix: string;
  /** 使用量台帳（全テナント共通、ADR-005） */
  readonly ledger: string;
}

/** 業務ハンドラーが受け取るもの。DynamoDBのクライアントはここからだけ手に入る */
export interface TenantScope {
  readonly tenant: TenantContext;
  /** テナントに絞った認証情報で作ったクライアント。他テナントの行には触れない */
  readonly db: DynamoDBDocumentClient;
  /** このテナントの業務データのテーブル名 */
  readonly table: string;
  readonly ledgerTable: string;
}

export type TenantHandler = (
  event: APIGatewayProxyEvent,
  scope: TenantScope,
  context: Context,
) => Promise<APIGatewayProxyResult>;

export interface WithTenantContextOptions {
  readonly credentials: ScopedCredentialsProvider;
  readonly tables: TableNames;
  readonly region?: string;
}

export function tableNameFor(tenant: TenantContext, tables: TableNames): string {
  return tenant.isolation === "silo" ? `${tables.siloPrefix}${tenant.tenantId}` : tables.pool;
}

/**
 * 業務ハンドラーを包み、テナントに絞ったDynamoDBクライアントを渡す。
 *
 * - テナントIDはオーソライザーの context からだけ取る
 * - 実行ロールの認証情報でクライアントを作る経路を、業務コードに一切渡さない
 */
export function withTenantContext(handler: TenantHandler, options: WithTenantContextOptions) {
  return async (event: APIGatewayProxyEvent, context: Context): Promise<APIGatewayProxyResult> => {
    let tenant: TenantContext;
    try {
      tenant = tenantContextFromAuthorizer(event);
    } catch (error) {
      if (error instanceof TenantContextError) {
        // オーソライザーを通っていれば起きない。設定ミスか、直接呼び出しの可能性
        console.error(JSON.stringify({ level: "ERROR", message: error.message }));
        return {
          statusCode: 403,
          headers: { "content-type": "application/problem+json" },
          body: JSON.stringify({
            type: "https://docs.reservo.app/problems/forbidden",
            title: "この操作を行う権限がありません",
            status: 403,
          }),
        };
      }
      throw error;
    }

    const credentials = await options.credentials.getCredentials(tenant.tenantId);
    const db = DynamoDBDocumentClient.from(
      new DynamoDBClient({ credentials, ...(options.region ? { region: options.region } : {}) }),
      { marshallOptions: { removeUndefinedValues: true } },
    );

    return handler(
      event,
      { tenant, db, table: tableNameFor(tenant, options.tables), ledgerTable: options.tables.ledger },
      context,
    );
  };
}
