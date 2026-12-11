# 開発とデプロイ

## リポジトリの構成

| パス | 内容 |
| --- | --- |
| `api/` | OpenAPI定義とlint設定 |
| `docs/` | 設計書、用語集、ADR |
| `infra/` | AWS CDK（スタックとIAMの検証テスト） |
| `web/` | 店舗管理画面と予約ページ（React、Vite） |
| `services/authorizer/` | Lambdaオーソライザー |
| `services/api/` | 業務Lambda（テナントAPI、スタッフ管理、公開API） |
| `services/admin/` | 管理APIとテナント削除のLambda、運営者用のコマンド（`cli/`） |
| `packages/tenant-context/` | テナントに絞った認証情報とDynamoDBクライアントを渡すミドルウェア |
| `packages/api-types/` | OpenAPIから生成した型 |
| `tests/isolation/` | 越境アクセスの否定テスト |
| `scripts/` | OpenAPIの整形スクリプト（Python、`pip install ruamel.yaml`） |

## コマンド

```bash
pnpm run check                # 以下をまとめて実行
pnpm run lint
pnpm run typecheck
pnpm run test                 # 単体テストとIAMの検証テスト（AWS不要）
pnpm run lint:openapi
pnpm run synth

pnpm run generate:api-types   # OpenAPIから型を生成し直す
pnpm run docs:api             # dist/api-docs.html を生成する
pnpm --silent seed:isolation  # 否定テスト用のテナントを用意し、環境変数を出力する（AWSが必要）
pnpm run test:isolation       # 越境アクセスの否定テスト（AWSが必要）

python3 scripts/add_roles.py api/openapi.yaml      # x-reservo-roles から権限の説明と一覧を生成し直す
python3 scripts/add_examples.py api/openapi.yaml   # 例の値を入れ直す
```

## 画面（web/）

| URL | 画面 | 使う人 |
| --- | --- | --- |
| `/login`、`/app` | 店舗管理画面（予約、予約枠、メニュー、スタッフ、店舗の設定） | 店舗管理者、スタッフ |
| `/r/{slug}` | 予約ページ | 予約客 |
| `/r/{slug}/{予約ID}/confirm#token=...` | 予約の確定（確認メールのリンク） | 予約客 |
| `/r/{slug}/{予約ID}/cancel#token=...` | 予約の取り消し（確定メールのリンク） | 予約客 |

デプロイすると、`Reservo-dev-Api` の出力 `WebUrl`（CloudFront）で画面と API の両方が開けます（ADR-008）。

手元で動かすときは、`web/.env.example` を `web/.env.local` にコピーし、`Reservo-dev-Api` の出力（`ApiUrl`、`UserPoolId`、`UserPoolClientId`）を入れてから起動します。開発サーバーが `/v1` と `/public` を API Gateway に中継するので、デプロイ済みの検証環境の API をそのまま使えます。

```bash
pnpm web:dev     # http://localhost:5173
pnpm web:build   # web/dist に出力（cdk synth の前に必要）
```

### デモの流れ

1. `pnpm admin create ...` でテナントを作る。店舗管理者に招待メールが届く
2. `WebUrl` の `/login` で、招待メールの仮パスワードでサインインし、新しいパスワードを決める
3. メニューと予約枠を登録し、「店舗の設定」にある予約ページを開いて予約する
4. 確認メールのリンクを開いて予約を確定する。検証環境はメールを送らずログに出すので、リンクは公開APIのログ（`Reservo-dev-Api` の出力 `PublicApiLogGroupName`）から取る

```bash
aws logs tail <PublicApiLogGroupName> --since 10m --format short | grep "mail (log mode)"
```

本物のメールを送るときは、SESで送信元アドレスを認証し、`-c mailFrom=<アドレス>` を付けてデプロイします（SESのサンドボックスの間は、認証したアドレスにしか届きません）。

## テナントの作成と管理（管理API）

管理APIはIAM認証です。呼ぶ人のIAMユーザーかロールに、`Reservo-dev-Api` の出力 `AdminInvokePolicyArn` のポリシーを付けてから、手元の認証情報で実行します。

```bash
pnpm admin create --slug salon-a --name ヘアサロンA --plan standard --email owner@example.com --manager 山田花子
pnpm admin wait <tenantId>      # provisioning → active（失敗したら failed と理由）
pnpm admin list
pnpm admin suspend <tenantId>   # resume で再開。反映は最大5分遅れる
pnpm admin plan <tenantId> free
pnpm admin delete <tenantId>
```

店舗管理者には Cognito から仮パスワード付きの招待メールが届きます（Cognito の既定の送信元は1日50通まで）。

業務コード（`services/api/src`）でDynamoDBのクライアントを直接作ると、ESLintでエラーになります。クライアントは `@reservo/tenant-context` から受け取ります。

## テスト

| 種類 | 場所 | AWS |
| --- | --- | --- |
| 単体テスト | `packages/*/test`、`services/*/test` | 不要 |
| 画面のテスト（jsdom） | `web/test` | 不要 |
| IAMの検証テスト | `infra/test` | 不要 |
| 越境アクセスの否定テスト | `tests/isolation` | 必要 |

否定テストは、環境変数が無いとスキップされます。環境変数はテスト用テナントの作成スクリプトが出力します。

```bash
eval "$(pnpm --silent seed:isolation)"   # テナントA・Bを用意し、環境変数を設定する（何度実行してもよい）
pnpm run test:isolation
```

## デプロイ

初回だけ、管理者の認証情報で手元から実行します。GitHub Actions 用のロール（`Reservo-dev-GithubOidc`）も一緒に作られます。

```bash
cd infra
pnpm exec cdk bootstrap aws://<アカウントID>/ap-northeast-1
pnpm exec cdk deploy --all -c stage=dev -c githubRepository=<owner>/<repo>
```

アカウントに GitHub の OIDC プロバイダーが既にある場合は（`OIDCProvider ... already exists` で失敗する）、既存のものを使うよう `-c githubOidcProviderArn=arn:aws:iam::<アカウントID>:oidc-provider/token.actions.githubusercontent.com` も付けます。そのプロバイダーの `ClientIDList` に `sts.amazonaws.com` が含まれている必要があります。

GitHub Actions が `Not authorized to perform sts:AssumeRoleWithWebIdentity` で失敗する場合は、GitHub が OIDC トークンの `sub` にアカウントとリポジトリの数値IDを含めて送っている可能性があります（`repo:owner@123/repo@456:environment:dev`）。その場合は数値IDも指定して、GitHub用のスタックをデプロイし直します。数値IDは `gh api repos/<owner>/<repo> --jq '.owner.id, .id'` で確認できます。

```bash
pnpm exec cdk deploy Reservo-dev-GithubOidc -c stage=dev -c githubRepository=<owner>/<repo> \
  -c githubOwnerId=<ownerのID> -c githubRepositoryId=<リポジトリのID>
```

続けて GitHub 側を設定します。

1. リポジトリの Settings → Environments に `dev` を作り、デプロイできるブランチを `main` に限定する
2. Settings → Variables に、デプロイの出力にある2つのARNを登録する
   - `AWS_DEPLOY_ROLE_ARN`：`Reservo-dev-GithubOidc.DeployRoleArn`
   - `AWS_ISOLATION_TEST_ROLE_ARN`：`Reservo-dev-GithubOidc.IsolationTestRoleArn`

以後は `main` にマージするたびに、`.github/workflows/deploy.yml` がデプロイと否定テストを実行します。Variables が未設定のあいだは、このワークフローは何もしません。

GitHub Actions 用のロールは、`dev` 環境の `main` ブランチからしか引き受けられません。本番環境には作れないようにしています。
