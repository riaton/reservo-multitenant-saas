import { Stack, type StackProps } from "aws-cdk-lib";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import type { Construct } from "constructs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ApiStack } from "./api-stack.js";

export interface WebStackProps extends StackProps {
  readonly api: ApiStack;
  /** ビルドした画面（web/dist） */
  readonly assetPath: string;
}

/**
 * 画面のファイルを S3 に置く。配信の仕組み（CloudFront）は ApiStack にある（ADR-008）。
 * 画面を変えただけなら、このスタックだけをデプロイし直せばよい。
 */
export class WebStack extends Stack {
  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const { api } = props;
    if (!existsSync(join(props.assetPath, "index.html"))) {
      throw new Error(`${props.assetPath} に画面のビルドがありません。先に pnpm --filter @reservo/web run build を実行してください`);
    }
    const edge = api.webEdge;

    // ファイル名にハッシュが付くもの（assets/）は長くキャッシュする
    const assets = new s3deploy.BucketDeployment(this, "Assets", {
      sources: [s3deploy.Source.asset(props.assetPath, { exclude: ["index.html", "config.json"] })],
      destinationBucket: edge.bucket,
      cacheControl: [s3deploy.CacheControl.fromString("public, max-age=31536000, immutable")],
      prune: false,
    });

    // index.html と設定は毎回取り直させる。デプロイのたびに CloudFront のキャッシュも消す
    const entry = new s3deploy.BucketDeployment(this, "Entry", {
      sources: [
        s3deploy.Source.asset(props.assetPath, { exclude: ["*", "!index.html"] }),
        s3deploy.Source.jsonData("config.json", {
          region: this.region,
          userPoolId: api.userPool.userPoolId,
          userPoolClientId: api.userPoolClient.userPoolClientId,
        }),
      ],
      destinationBucket: edge.bucket,
      cacheControl: [s3deploy.CacheControl.fromString("no-cache")],
      prune: false,
      distribution: edge.distribution,
      distributionPaths: ["/index.html", "/config.json"],
    });
    // 新しい index.html が指すファイルを先に置く
    entry.node.addDependency(assets);
  }
}
