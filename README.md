# Reservo

個人経営の店舗と医療機関向けの予約管理SaaSです。AWS上に、**テナント分離・使用量課金・検証済みのSLO**を備えたマルチテナント基盤を作ることを目的にした、技術ポートフォリオです。

業務機能は「予約枠を作り、予約を受け付ける」だけに絞り、設計判断の根拠と、それが成り立っていることの計測結果を示すことに重点を置いています。

> 現在の状態：**フェーズ1の実装を開始した段階**です。設計書、ADR、API仕様、リポジトリの骨組み、IAMの検証テストまでができています。

## 見どころ

- **テナント境界をアプリのコードではなくIAMで強制する**：業務Lambdaの実行ロールはDBの権限を持たず、リクエストごとに `tenant_id` タグ付きでロールを引き受けます。DynamoDBの `LeadingKeys` 条件で、自テナントの行にしか触れません（[基本設計書 第3章](docs/basic-design.md#3-テナント分離と認可フロー)）
- **その前提をテストで守る**：「業務Lambdaのロールに `dynamodb:*` が無い」「Scanを許可しない」「台帳は `PutItem` だけ」などを、CDKのテンプレートに対するテストで検証しています（[infra/test/stacks.test.ts](infra/test/stacks.test.ts)）
- **poolとsiloの使い分け**：個人店は共有テーブル（pool）、医療機関は専用テーブルと専用キー（silo）。解約時はキーを無効化して確実に消します
- **二重計上ゼロの課金台帳**：予約確定と使用量の記録を1つのトランザクションで書き、冪等キーで再送を吸収します（フェーズ2）

## ドキュメント

| ドキュメント | 内容 |
| --- | --- |
| [要件定義書](docs/requirements.md) | 目的、スコープ、機能要件、非機能要件（SLO）、検証計画 |
| [基本設計書](docs/basic-design.md) | 構成、テナント分離と認可フロー、テーブル設計、API設計、オンボーディング |
| [ADR](docs/adr/README.md) | 設計判断の記録（ADR-001〜006） |
| [API仕様](api/openapi.yaml) | OpenAPI 3.1。`pnpm run docs:api` でHTMLを生成できる |
| [用語集](docs/glossary.md) | pool、silo、slug、ABAC などの用語 |

## リポジトリの構成

```
reservo/
├── api/                    OpenAPI定義とlint設定
├── docs/                   要件定義書、基本設計書、用語集、ADR
├── infra/                  AWS CDK（データとAPIのスタック、IAMの検証テスト）
├── services/
│   ├── authorizer/         Lambdaオーソライザー（JWTまたはslugからテナントを特定）
│   └── api/                業務Lambda
├── packages/
│   ├── tenant-context/     テナントに絞った認証情報とDynamoDBクライアントを渡すミドルウェア
│   └── api-types/          OpenAPIから生成した型
├── tests/isolation/        越境アクセスの否定テスト（デプロイ済みの環境に対して実行）
├── scripts/                OpenAPIの権限表示と例の値を生成するスクリプト
└── .github/workflows/      CI（lint、型、テスト、synth）とデプロイ
```

## 必要なもの

- Node.js 22（`.nvmrc`）
- pnpm 10（`corepack enable` で有効になる）
- Python 3（`scripts/` のOpenAPI整形スクリプトを使う場合のみ。`pip install ruamel.yaml`）
- AWSへデプロイする場合は、AWSアカウントとAWS CLI

## よく使うコマンド

```bash
pnpm install

pnpm run check            # 下のすべてをまとめて実行する
pnpm run lint             # ESLint
pnpm run typecheck        # 全パッケージの型チェック
pnpm run test             # 単体テストとIAMの検証テスト（AWSへの接続は不要）
pnpm run lint:openapi     # OpenAPIのlint（Redocly、recommended-strict）
pnpm run synth            # CDKのテンプレートを合成する

pnpm run generate:api-types   # OpenAPIから型を生成し直す
pnpm run docs:api             # APIドキュメント（dist/api-docs.html）を生成する
```

OpenAPIの権限（`x-reservo-roles`）を変えたら、説明文と権限一覧を生成し直します。

```bash
python3 scripts/add_roles.py api/openapi.yaml
```

## テストの方針

| 種類 | 場所 | 確かめること | AWS |
| --- | --- | --- | --- |
| 単体テスト | `packages/*/test`、`services/*/test` | ミドルウェア、オーソライザー、ハンドラーのふるまい | 不要 |
| IAMの検証テスト | `infra/test` | テナント分離の前提がテンプレート上で崩れていないこと | 不要 |
| 越境アクセスの否定テスト | `tests/isolation` | テナントAの認証情報で、APIからもDynamoDBの直叩きからもテナントBに届かないこと | 必要 |

業務コードがDynamoDBのクライアントを自分で作ることは、ESLintのルールで禁止しています（`eslint.config.js`）。クライアントは必ず `@reservo/tenant-context` から受け取ります。

### 越境アクセスの否定テスト

フェーズ1の完了条件です。デプロイ済みの環境に対して、次の環境変数を設定して実行します。設定が無いテストはスキップされます。

| 環境変数 | 内容 |
| --- | --- |
| `TENANT_SCOPED_ROLE_ARN` | TenantScopedRole のARN |
| `TENANT_A_ID`、`TENANT_B_ID` | テスト用の2つのテナントのID |
| `ISOLATION_API_URL` | APIのベースURL（例：`https://xxxx.execute-api.ap-northeast-1.amazonaws.com/dev`） |
| `TENANT_A_ID_TOKEN` | テナントAの店舗管理者のIDトークン |
| `TENANT_B_RESERVATION_ID` | テナントBに作った予約のID |

```bash
pnpm run test:isolation
```

IAMの層のテストは、TenantScopedRole を直接引き受けます。テストを実行するロールのARNを、デプロイ時に `-c isolationTestRoleArn=...` で渡してください（本番環境では指定できません）。

## AWSへのデプロイ

1. CDKのブートストラップ（アカウントとリージョンごとに1回）

   ```bash
   cd infra
   pnpm exec cdk bootstrap aws://<アカウントID>/ap-northeast-1
   ```

2. GitHub ActionsからOIDCでデプロイするためのIAMロールを作る
   - IAMのIDプロバイダーに `token.actions.githubusercontent.com` を追加する
   - 信頼ポリシーで、このリポジトリの `main` ブランチ（`repo:<owner>/reservo:ref:refs/heads/main`）と `environment:dev` だけに引き受けを許可する
   - 権限は、CDKのブートストラップで作られたロール（`cdk-*-deploy-role` など）を引き受けられるようにする
3. GitHubのリポジトリの Variables に、`AWS_DEPLOY_ROLE_ARN` と `AWS_ISOLATION_TEST_ROLE_ARN` を設定する
4. `main` にマージすると、`.github/workflows/deploy.yml` が検証環境にデプロイする

手元から直接デプロイする場合：

```bash
cd infra
pnpm exec cdk deploy --all -c stage=dev
```

## 既知の制約と、やっていないこと

設計上、意図して対象外にしているものです。

- **予約客のアカウントと予約履歴は無い**：予約客はログインせず、確認メールのリンクで本人確認します。予約の控えはメールです。必要になったら、店舗ごとのマジックリンクで一覧を見せる方針です
- **1つのメールアドレスは1つのテナントにしか所属できない**：Cognitoのユーザープールを全テナントで共有しているためです（ADR-002）。複数店舗のオーナーは店舗ごとに別のアドレスを使います
- **チェーン本部のような、複数テナントを横断して管理する機能は無い**：1店舗が1テナントです
- **slugを変更したとき、古いURLの転送はしない**
- **poolとsiloをまたぐプラン変更（Standard⇔Enterprise）はフェーズ3まで未対応**
- **決済は扱わない**：メニューの価格は表示だけで、Stripeはテストモードでの請求書発行のみ（フェーズ2）
- **マルチリージョン構成ではない**：東京リージョンの複数AZ構成です
- **プラットフォーム運営者はAWSアカウントの所有者として、コンソールからデータを読めてしまう**：APIの設計では防げません。本番運用では、データを読める権限を普段は付けない運用（break-glass）とCloudTrailでの記録で補う想定です
- **公開APIで存在しないslugを指定したとき、仕様では404だが、現在は403を返す**（フェーズ1で修正予定）

## ライセンス

[MIT](LICENSE)
