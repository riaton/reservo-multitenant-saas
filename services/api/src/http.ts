import type { APIGatewayProxyResult } from "aws-lambda";

const PROBLEM_BASE = "https://docs.reservo.app/problems/";

export function json(statusCode: number, body: unknown, headers: Record<string, string> = {}): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

/** RFC 9457 Problem Details。type の一覧は api/openapi.yaml の Problem スキーマ */
export function problem(status: number, type: string, title: string, detail?: string): APIGatewayProxyResult {
  return {
    statusCode: status,
    headers: { "content-type": "application/problem+json" },
    body: JSON.stringify({ type: `${PROBLEM_BASE}${type}`, title, status, ...(detail ? { detail } : {}) }),
  };
}

export function etag(version: number): string {
  return `"v${version}"`;
}
