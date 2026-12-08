import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from "aws-lambda";
import { problem } from "../http.js";

type ProxyHandler = (event: APIGatewayProxyEvent, context: Context) => Promise<APIGatewayProxyResult>;

/**
 * 存在しない（または利用できない）店舗のslugなら、テナントの処理に入る前に 404 を返す。
 * オーソライザーは拒否せず、shopNotFound の印を付けて通している（基本設計書 第5章）。
 */
export function guardUnknownShop(inner: ProxyHandler): ProxyHandler {
  return async (event, context) => {
    const authorizer = event.requestContext.authorizer;
    if (authorizer?.shopNotFound === "true") {
      return problem(404, "not-found", "見つかりません");
    }
    return inner(event, context);
  };
}
