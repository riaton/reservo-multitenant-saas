import { Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

export interface WebEdgeProps {
  readonly stage: string;
  readonly api: apigateway.RestApi;
}

/** CloudFront から API Gateway に中継するパス（ADR-008）。/admin は IAM 署名が必要なので中継しない */
export const API_PATH_PATTERNS = ["/v1/*", "/public/*"] as const;

/**
 * 画面（S3）と API（API Gateway）を、CloudFront の1つのドメインで配信する（ADR-008）。
 *
 * - 同じオリジンなので CORS が要らず、ID トークンを別のオリジンに送らない
 * - 予約確認メールのリンク先（PUBLIC_WEB_BASE_URL）を、このドメインにできる
 * - API への経路はキャッシュしない。Host 以外のヘッダー（Authorization など）をそのまま渡す
 *
 * 画面のファイルの配置は WebStack が行う（画面をビルドしなくても API のスタックを合成できるように）。
 */
export class WebEdge extends Construct {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;
  /** 画面のURL（https://xxxx.cloudfront.net） */
  readonly url: string;

  constructor(scope: Construct, id: string, props: WebEdgeProps) {
    super(scope, id);
    const { region } = Stack.of(this);
    const prod = props.stage === "prod";

    this.bucket = new s3.Bucket(this, "Bucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // 画面は CI でいつでも作り直せるので、検証環境ではスタックと一緒に消す
      removalPolicy: prod ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !prod,
    });

    // /app/... や /r/... は1つの index.html で表示する（拡張子の無いパスを index.html に書き換える）
    const spaRewrite = new cloudfront.Function(this, "SpaRewrite", {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: "Rewrite extensionless paths to /index.html",
      code: cloudfront.FunctionCode.fromInline(
        [
          "function handler(event) {",
          "  var request = event.request;",
          "  if (!/\\.[a-zA-Z0-9]+$/.test(request.uri)) request.uri = '/index.html';",
          "  return request;",
          "}",
        ].join("\n"),
      ),
    });

    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, "SecurityHeaders", {
      comment: "Reservo security headers",
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          override: true,
          contentSecurityPolicy: [
            "default-src 'self'",
            // サインインはブラウザから Cognito を直接呼ぶ
            `connect-src 'self' https://cognito-idp.${region}.amazonaws.com`,
            "img-src 'self' data:",
            "style-src 'self'",
            "script-src 'self'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'",
          ].join("; "),
        },
        strictTransportSecurity: { override: true, accessControlMaxAge: Duration.days(365), includeSubdomains: true },
        contentTypeOptions: { override: true },
        frameOptions: { override: true, frameOption: cloudfront.HeadersFrameOption.DENY },
        // 確認メールのトークンはフラグメントにあるが、念のためリファラーも送らない
        referrerPolicy: { override: true, referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER },
      },
    });

    const apiOrigin = new origins.HttpOrigin(`${props.api.restApiId}.execute-api.${region}.amazonaws.com`, {
      originPath: `/${props.stage}`,
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
    });
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: apiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: securityHeaders,
    };

    this.distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: `Reservo ${props.stage}`,
      defaultRootObject: "index.html",
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: securityHeaders,
        functionAssociations: [{ function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: Object.fromEntries(API_PATH_PATTERNS.map((pattern) => [pattern, apiBehavior])),
    });

    this.url = `https://${this.distribution.distributionDomainName}`;
  }
}
