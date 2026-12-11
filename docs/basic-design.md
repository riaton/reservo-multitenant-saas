# Reservo 基本設計書

2026-11-25

## 1. 概要と決定事項

本書は要件定義書のフェーズ1・2を実装できる粒度まで落としたものです。設計の中心は「テナント境界をアプリのコードではなくIAMで強制する」ことで、第3章と第4章がその具体化です。

本書では、Reservoを提供して全テナントを管理する側を**プラットフォーム運営者**、Reservoを契約した店舗やクリニックの責任者を**店舗管理者**と呼びます。店舗管理者にはクリニックの事務長も含み、自分のテナントの中しか操作できません。

### 確定した設計判断

| ADR | 決定 | 主な理由 | 採用しなかった案 |
| --- | --- | --- | --- |
| ADR-001 | 言語はTypeScript、IaCはAWS CDK | アプリとインフラを同じ言語で書ける。siloの払い出しをコンストラクトとして部品化できる | Go + Terraform（チーム開発では有力だが、1人開発では2言語のコストが勝る） |
| ADR-002 | Cognitoのユーザープールは全テナントで共有し、テナントIDはカスタム属性で持つ | テナントごとのプールは上限数とログイン画面の振り分けが負担になる。分離はIAMで担保するので、認証層を分ける必要がない | テナントごとのユーザープール |
| ADR-003 | データストアはDynamoDBで統一する | 課金台帳がDynamoDB Streams前提であり、予約と使用量を同じトランザクションで書ける。`LeadingKeys`条件で行単位の分離をIAMだけで実現できる | Aurora Serverless v2＋行レベルセキュリティ（分離がDB内の設定に依存し、接続管理と常時課金も発生する） |
| ADR-004 | APIはAPI GatewayのREST APIを使う | 使用量プランとオーソライザー由来のAPIキーで、テナントごとのレート制限（FR-34）をマネージドで実現できる | HTTP API（安いが、使用量プランがない） |
| ADR-005 | 課金台帳はプラットフォーム運営者の共通テーブルに置き、siloには分けない | 台帳は会計記録であり、解約後も保存が必要。代わりに個人情報を一切含めない | siloごとの台帳 |
| ADR-006 | siloのリソースはテナントごとのCDKスタックとしてデプロイする | ドリフト検出と一括更新をIaCの仕組みに任せられる | 実行時にSDKでリソースを作る |
| ADR-007 | スタッフ管理は専用のLambdaに閉じ込め、対象の確認はテナントの名簿で行う | CognitoのIAMはユーザーの属性で対象を絞れない。名簿の読み取りを`LeadingKeys`で自テナントに限れば、他テナントのユーザーを対象にした時点でIAMが止める | テナントAPIのLambdaにCognitoの権限を足す |
| ADR-008 | 画面とAPIを CloudFront の1つのドメインで配信する | CORS が要らず、ID トークンを別のオリジンに送らない。予約確認メールのリンク先を同じスタックで決められる | 画面と API のドメインを分けて CORS を設定する |

各判断の背景、検討した選択肢、トレードオフは、リポジトリの`docs/adr/`にあるADRを参照してください。

## 2. システム構成

全体をサーバーレスで構成し、常時稼働の固定費をほぼKMSキーとWAFだけに抑えます。構成上の要点は、業務Lambdaの実行ロールにデータストアへの権限を一切持たせないことです。

```mermaid
flowchart TB
    subgraph Users["利用者"]
        Customer["予約客"]
        Staff["店舗管理者・スタッフ"]
        Operator["プラットフォーム運営者"]
    end

    Edge["CloudFront ＋ WAF<br/>画面はS3から配信、/v1・/public はAPI Gatewayへ"]
    Customer --> Edge
    Staff --> Edge
    Operator --> Edge

    Cognito["Cognito<br/>全テナント共有のプール"]
    APIGW["API Gateway<br/>テナント別の使用量プラン"]
    S3["S3<br/>管理画面と予約ページ"]
    Edge --> APIGW
    Edge --> S3

    Authorizer["Lambdaオーソライザー<br/>JWT検証・テナント特定"]
    Biz["業務Lambda<br/>実行ロールにDB権限なし"]
    STS["STS<br/>tenant_idタグでロール引受"]
    Cognito -. JWKS .-> Authorizer
    APIGW --> Authorizer
    APIGW --> Biz
    Biz --> STS

    subgraph TenantData["テナントデータ"]
        Silo["silo（専用）<br/>テーブル＋専用キー"]
        Pool["pool（共有）<br/>1テーブルを共有"]
    end

    subgraph OperatorData["プラットフォーム運営者のデータ"]
        Registry["テナント台帳"]
        Ledger["使用量台帳"]
        BillView["課金ビュー"]
    end

    Biz --> TenantData
    Biz --> OperatorData

    Onboarding["オンボーディング<br/>Step Functions→CodeBuild"]
    Aggregator["集計Lambda<br/>Streamsで台帳を集計"]
    Close["月次締め<br/>Step Functions→Stripe"]
    Onboarding -- 払い出し --> Silo
    Ledger --> Aggregator
    Aggregator --> BillView
    BillView --> Close
```

業務Lambdaは、リクエストごとにSTSからそのテナント専用に絞った認証情報を受け取り、それだけでテナントデータと使用量台帳に書きます。仕組みの詳細は第3章です。

| 層 | 使うサービス | 補足 |
| --- | --- | --- |
| 入口 | CloudFront、WAF、S3 | 公開APIはWAFのレートベースルールでボットを抑える |
| API | API Gateway（REST）、Lambdaオーソライザー | オーソライザーがテナントのAPIキーを返し、使用量プランでレート制限をかける（FR-34） |
| アプリ | Lambda（Node.js、Powertools for AWS Lambda）、STS | ログ、メトリクス、トレースにテナントIDを自動で付ける |
| データ | DynamoDB、KMS | テーブルの内訳は第4章 |
| 非同期 | DynamoDB Streams、EventBridge Scheduler、Step Functions、CodeBuild | 通知はSESとSNS（フェーズ2） |
| 運用 | CloudWatch、X-Ray、AWS Budgets | テナント別のダッシュボードはフェーズ3 |

## 3. テナント分離と認可フロー

業務コードにテナントの条件分岐を書かせず、DynamoDBとKMSが「セッションタグのtenant_idと一致するものだけ」を許可する構造にします。アプリにバグがあっても、他テナントの行は読めません（FR-12）。

```mermaid
sequenceDiagram
    participant C as クライアント
    participant G as API Gateway
    participant A as オーソライザー
    participant L as 業務Lambda
    participant S as STS
    participant D as DynamoDB

    C->>G: ① JWTを付けて呼ぶ
    G->>A: ② 検証を依頼
    A-->>G: ③ tenant_id・ロール・プラン（context）
    G->>L: ④ 呼び出し（contextつき）
    L->>S: ⑤ AssumeRole（セッションタグ tenant_id）
    S-->>L: ⑥ テナントに絞った一時認証情報
    L->>D: ⑦ クエリ（LeadingKeys条件で自テナントの行だけ）
```

③でオーソライザーが返すtenant_idだけが、⑤のセッションタグの出どころになります。公開APIでは、オーソライザーがJWTの代わりにslugからテナント台帳を引いてtenant_idを決めます。④以降は同じです。

### 各ステップの責務

| ステップ | 担当 | すること |
| --- | --- | --- |
| ②③ | Lambdaオーソライザー | JWTの署名と有効期限を検証し、tenant_id、ロール、プランをcontextで返す。同時にテナントのAPIキーを返し、使用量プランを適用させる。停止中のテナントはここで拒否する |
| ⑤⑥ | 共通ミドルウェア | contextのtenant_idをセッションタグにして`TenantScopedRole`を引き受ける。得た認証情報はテナントごとにLambdaのメモリにキャッシュし、期限の数分前に更新する |
| ⑦ | リポジトリ層 | ミドルウェアから渡されたDynamoDBクライアントだけを使う。自分でクライアントを作ることはできない |

### TenantScopedRoleの権限ポリシー

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "TenantRows",
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem",
                 "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem"],
      "Resource": [
        "arn:aws:dynamodb:ap-northeast-1:ACCOUNT:table/ReservoTenantData",
        "arn:aws:dynamodb:ap-northeast-1:ACCOUNT:table/ReservoTenantData/index/*",
        "arn:aws:dynamodb:ap-northeast-1:ACCOUNT:table/ReservoTenantData-${aws:PrincipalTag/tenant_id}",
        "arn:aws:dynamodb:ap-northeast-1:ACCOUNT:table/ReservoTenantData-${aws:PrincipalTag/tenant_id}/index/*"
      ],
      "Condition": {
        "ForAllValues:StringLike": {
          "dynamodb:LeadingKeys": ["${aws:PrincipalTag/tenant_id}#*"]
        }
      }
    },
    {
      "Sid": "LedgerAppendOnly",
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem"],
      "Resource": "arn:aws:dynamodb:ap-northeast-1:ACCOUNT:table/ReservoUsageLedger",
      "Condition": {
        "ForAllValues:StringLike": {
          "dynamodb:LeadingKeys": ["${aws:PrincipalTag/tenant_id}#*"]
        }
      }
    },
    {
      "Sid": "OwnTenantKeyOnly",
      "Effect": "Allow",
      "Action": ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
      "Resource": "*",
      "Condition": {
        "StringEquals": {
          "aws:ResourceTag/tenant_id": "${aws:PrincipalTag/tenant_id}",
          "kms:ViaService": "dynamodb.ap-northeast-1.amazonaws.com"
        }
      }
    }
  ]
}
```

pool用とプラットフォーム運営者用のCMKへの権限は、キーをARNで指定した別のステートメントで与えます。

### このポリシーで意図していること

- **Scanを許可しない**：`ForAllValues`はキーが空のときに真になるため、パーティションキーを持たないScanを許すと条件がすり抜けます。Scanはプラットフォーム運営者のバッチ処理だけが使います
- **台帳は追記しかできない**：業務側には`PutItem`しか与えないため、「台帳は更新も削除もしない」（BL-01）をコードレビューではなくIAMで守れます
- **siloでも行の条件を外さない**：テーブル名での分離に加えて、同じ`LeadingKeys`条件をかける多層防御にします
- **他テナントのキーは使えない**：KMSはリソースタグとセッションタグの一致を要求するため、万一他テナントのテーブル名を指定できても復号できません

### 既知の限界と対策

- **タグに入れるtenant_idを間違えると防げない**：IAMが守るのは「タグと行の一致」までです。そのため、タグを設定するのは共通ミドルウェアの1か所だけにし、値はオーソライザーのcontext以外から取れないようにします。越境アクセスの否定テストはこのミドルウェアも含めて実行します
- **ロールの連鎖によるセッションの上限**：Lambdaの実行ロールからのAssumeRoleはロールの連鎖になり、セッションは最長1時間です。キャッシュはこの範囲で更新します
- **AssumeRoleの遅延と制限**：初回呼び出しの遅延とSTSのリクエスト制限が課題になります。キャッシュで大半を避け、影響は負荷試験で計測してADRに残します

## 4. DynamoDBテーブル設計

すべてのテナントデータのパーティションキーを`{tenantId}#`で始めます。この1つの規則で、IAMの`LeadingKeys`条件による行単位の分離が成り立ち、poolとsiloで同じコードを使えます。

### テーブル一覧

| テーブル | 所有 | 用途 | 暗号化キー |
| --- | --- | --- | --- |
| ReservoTenants | プラットフォーム運営者 | テナント台帳（slug、プラン、利用テーブル名、キーARN、状態） | プラットフォーム運営者のCMK |
| ReservoTenantData | poolで共有 | Free・Standardの業務データ | pool用のCMK |
| ReservoTenantData-{tenantId} | siloで専用 | Enterpriseの業務データ。キー構造はpoolと同じ | テナント専用のCMK |
| ReservoUsageLedger | プラットフォーム運営者 | 使用量台帳。個人情報を含まない（ADR-005） | プラットフォーム運営者のCMK |
| ReservoBillingView | プラットフォーム運営者 | 課金の読み取りモデルと、反映済みイベントの記録 | プラットフォーム運営者のCMK |

### アクセスパターンとキー設計

業務データはシングルテーブル設計にします。表の`{t}`はテナントIDです。

| # | アクセスパターン | 操作 | PK | SK |
| --- | --- | --- | --- | --- |
| AP1 | テナント設定を取得 | GetItem | `{t}#TENANT` | `PROFILE` |
| AP2 | メニュー一覧 | Query | `{t}#MENU` | `{menuId}` |
| AP3 | スタッフ一覧（名簿） | Query（SKの前方一致） | `{t}#TENANT` | `STAFF#{userId}`（店舗管理者の人数は `STAFFCOUNT`） |
| AP4a | 予約枠をIDで取得・更新 | GetItem、UpdateItem | `{t}#SLOT#{slotId}` | `META` |
| AP4b | 期間を指定して予約枠を一覧 | Query（GSI1、SKのbetween） | `{t}#SLOTS` | `{開始日時(UTC)}#{slotId}` |
| AP5 | 予約をIDで取得 | GetItem | `{t}#RES#{resId}` | `META` |
| AP6 | 日付別の予約一覧（スタッフ画面） | Query（GSI1） | `{t}#RESDATE#{yyyy-mm-dd}` | `{hh:mm}#{resId}` |
| AP7 | 予約の再送を検出 | GetItem、条件付きPut | `{t}#IDEM#{Idempotency-Key}` | `META`（TTL 24時間） |
| AP8 | 月の使用量イベント（台帳） | Query | `{t}#{yyyy-mm}` | `{eventId}` |
| AP9 | 月の課金集計（読み取りモデル） | GetItem | `{t}#BILL` | `{yyyy-mm}` |

### 予約確定のトランザクション

予約確定は次の3つを`TransactWriteItems`で1回で書きます。どれか1つでも条件を満たさなければ、すべて取り消されます（BL-03、FR-22）。

1. 予約枠：`bookedCount < capacity`を条件に`bookedCount`を1増やす
2. 予約：`status = PENDING`を条件に`CONFIRMED`へ更新する
3. 台帳：`attribute_not_exists`を条件に使用量イベントを追加する。`eventId`は`RES_CONFIRMED#{resId}`で決定的に決まる

確定の再送では2が失敗します。その場合は予約を読み直し、`CONFIRMED`なら成功として返します。台帳に二重に入ることはありません。

### 設計上の判断

- **仮予約では枠を確保しない**：メール確認までの仮押さえをやめ、確定の瞬間に条件付きで枠を埋めます。仮押さえの解放をTTL削除（数日遅れうる）に頼らずに済むためです。代償として、確認中に満席になると「満席になりました」を返すことになります
- **予約枠の本体はIDで引き、期間の一覧はGSIで引く**：予約の確定や枠の移動は枠のIDで更新するため、本体のキーはIDにします。期間の一覧は GSI1 で、テナントごとに1つのパーティションを開始日時の順に並べます。当初は月ごとにパーティションを分ける案でしたが、予約枠の書き込みは店舗管理者の作成時だけで少なく、分散の効果より、月をまたぐ一覧のページングが複雑になる害のほうが大きいため、やめました
- **日時はUTCで保存し、店舗のタイムゾーンで返す**：保存はUTCの文字列にそろえ、並び順と範囲検索を単純にします。APIの応答では、店舗のタイムゾーン（`Asia/Tokyo`など）の時刻に変換します
- **個人情報は予約アイテムだけに置く**：氏名と連絡先は予約アイテムに限定します。台帳やイベントには予約IDしか渡しません
- **キャンセルしても課金は打ち消さない（暫定）**：課金単位を「確定した件数」と定義するためです。料金体系の決め方として第7章に残します

## 5. API設計

APIは認証方式の違う3つの面に分け、それぞれ別のAPI Gatewayステージに置きます。契約はすべてOpenAPIで定義し、型とバリデーションを生成します。

| 面 | 利用者 | 認証 | テナントの特定方法 |
| --- | --- | --- | --- |
| 管理API（`/admin`） | プラットフォーム運営者 | IAM（SigV4） | パスパラメータ。テナント横断の操作を許す唯一の面 |
| テナントAPI（`/v1`） | 店舗管理者、スタッフ | CognitoのJWT | トークンの`custom:tenant_id`。パスにはテナントIDを含めない |
| 公開API（`/public/{slug}`） | 予約客 | なし（確定とキャンセルはメールのトークン） | slugからテナント台帳を引く |

テナントAPIのパスにテナントIDを含めないのは、「パスのIDとトークンのIDが食い違う」という種類のバグを構造的に作れなくするためです。

### エンドポイント一覧

| メソッドとパス | 内容 | 権限 | 要件 | フェーズ |
| --- | --- | --- | --- | --- |
| `POST /admin/tenants` | テナントを作成し、オンボーディングを開始する（202を返す） | プラットフォーム運営者 | FR-01 | 1 |
| `GET /admin/tenants` | テナント一覧と状態 | プラットフォーム運営者 | FR-01 | 1 |
| `PATCH /admin/tenants/{id}` | 停止、再開、プラン変更 | プラットフォーム運営者 | FR-02、FR-33 | 1 |
| `DELETE /admin/tenants/{id}` | テナントの削除（非同期） | プラットフォーム運営者 | FR-02、FR-05 | 1 |
| `GET /v1/tenant` ・ `PATCH /v1/tenant` | 自テナントの設定 | 参照は全員、更新は店舗管理者 | FR-20 | 1 |
| `GET /v1/staff` ・ `POST /v1/staff` ・ `DELETE /v1/staff/{userId}` | スタッフの管理 | 店舗管理者 | FR-11 | 1 |
| `GET /v1/menus` ・ `POST /v1/menus` ・ `PATCH /v1/menus/{id}` | メニューの管理 | 参照は全員、更新は店舗管理者 | FR-20 | 1 |
| `GET /v1/slots?from&to` ・ `POST /v1/slots` ・ `PATCH /v1/slots/{id}` | 予約枠の管理 | 参照は全員、更新は店舗管理者 | FR-20 | 1 |
| `GET /v1/reservations?date` | 日付別の予約一覧 | 全員 | FR-23 | 1 |
| `PATCH /v1/reservations/{id}` ・ `POST /v1/reservations/{id}/cancel` | 予約の変更とキャンセル | 全員 | FR-23 | 1 |
| `GET /v1/usage?month` | 当月の使用量と請求見込み | 店舗管理者 | FR-31 | 2 |
| `GET /v1/invoices` | 確定済みの請求書一覧 | 店舗管理者 | FR-32 | 2 |
| `GET /v1/audit-logs/export` | 監査ログの書き出し | 店舗管理者（Enterprise） | FR-06 | 3 |
| `GET /public/{slug}/slots?from&to` | 空き枠の一覧 | なし | FR-21 | 1 |
| `POST /public/{slug}/reservations` | 仮予約を作り、確認メールを送る。`Idempotency-Key`ヘッダー必須 | なし | FR-21 | 1 |
| `POST /public/{slug}/reservations/{id}/confirm` | メールのトークンで確定する | トークン | FR-21、FR-22 | 1 |
| `POST /public/{slug}/reservations/{id}/cancel` | 予約客によるキャンセル | トークン | FR-23 | 1 |

### 共通仕様

- 他テナントのリソースIDを指定された場合は、存在しない場合と同じ404を返す（存在の有無を漏らさない）
- エラーはRFC 9457（Problem Details）の形式で返す
- 更新系は`If-Match`ヘッダーのETagで楽観ロックをかける
- レート制限にかかった場合は429と`Retry-After`を返す
- 予約客へのメールのトークンはハッシュだけを保存し、有効期限は30分

### 公開API（予約客の流れ）

予約客はログインしないため、本人確認はメールのリンクで行います。トークンはすべて32バイトの乱数で、DBにはハッシュだけを保存します。

1. **仮予約**（`POST /public/{slug}/reservations`）：予約を `pending` で作り、確認メールを送ります。この時点では枠を確保しません。確定の期限は30分です
2. **確定**（`.../confirm`）：枠の消費、予約の確定、使用量台帳への記録を1つのトランザクションで行います（第4章）。取り消し用のトークンを新しく発行し、確定メールで送ります
3. **取り消し**（`.../cancel`）：取り消し用のトークンで、予約の取り消しと枠の解放を1つのトランザクションで行います

設計上の判断は次のとおりです。

- **トークンはURLのフラグメントで渡す**：メールのリンクは `https://<予約ページ>/r/{slug}/{reservationId}/confirm#token=...` の形にします。`#` 以降はブラウザからサーバーに送られないので、アクセスログやCDNのログにトークンが残りません。予約ページがトークンを読み取り、ボディに入れてAPIに送ります
- **冪等性の記録は仮予約と同じトランザクションで書く**：`{t}#IDEM#{Idempotency-Key}` に、リクエスト本文のハッシュとレスポンスを24時間保存します。同じキーで本文が違えば `422` を返します
- **TTLで後片付けする**：仮予約と冪等性の記録には、TTL用の `expiresAt`（エポック秒）を付けて自動で消します。確定したときに `expiresAt` を取り除き、確定済みの予約が消えないようにします。APIで返す確定期限は、別の項目（`confirmDeadline`）に持ちます
- **メールの送り方を切り替えられるようにする**：検証環境の既定は「送らずにログに出す」です。SESは最初、認証済みのアドレスにしか送れない（サンドボックス）ため、開発の妨げになるからです。SESを使う場合だけ、業務Lambdaのロールに送信元アドレスを固定した `ses:SendEmail` を付けます
- **存在しないslugも 404 で返す**：オーソライザーは拒否せず、「店舗が無い」という印と、存在しないslug専用のAPIキーを返します。公開APIのLambdaは印を見て `404` を返します。専用のキーはFreeプランの使用量プランに紐付けるので、slugの総当たりにも流量制限が効きます

### スタッフ管理（ADR-007）

- **専用のLambdaが受け持つ**：`/v1/staff` の3本だけを、Cognitoのユーザー操作（作成・取得・削除）の権限を持つLambdaに分けます。テナントAPIと公開APIのロールには、Cognitoの権限を付けません
- **対象の確認は名簿で行う**：名簿（AP3）はテナント専用の認証情報で読むので、他テナントのユーザーIDを指定しても名簿に無く、Cognitoに問い合わせる前に `404` になります。そのうえでCognitoの `custom:tenant_id` が一致するかも確かめます
- **最後の店舗管理者は消さない**：名簿に店舗管理者の人数を持ち、削除と同じトランザクションで「2人以上なら1減らす」と条件付きで更新します。自分自身も削除できません
- **書く順番と取り消し**：作成は「Cognito → 名簿」、削除は「名簿 → Cognito」の順で、後の手順が失敗したら前の手順を取り消します
- **招待中かどうか**：初回ログインを済ませたかはCognitoだけが知っているので、一覧を返すときに `invited` のものだけ問い合わせて名簿を更新します

## 6. テナントのオンボーディングと削除

オンボーディングはStep Functionsのワークフロー1本で行い、poolとsiloの違いは「専用スタックをデプロイするかどうか」の1分岐だけにします。

```mermaid
flowchart LR
    S1["1. 台帳に登録<br/>状態はPROVISIONING"] --> S2["2. APIキー発行<br/>プラン別の上限"]
    S2 --> S3["3. 店舗管理者作成<br/>招待メールも送信"]
    S3 --> D{"プランは？"}
    D -- Enterprise --> S4["4. 専用スタック<br/>CodeBuildでCDK"]
    D -- その他 --> S5["5. 店舗の設定<br/>プロフィールを作成"]
    S4 --> S5
    S5 --> S6["6. ACTIVEに更新<br/>予約受付を開始"]
```

どの手順で失敗しても、完了した手順を逆順に取り消します（Saga）。

各手順は冪等に作り、ワークフローを再実行しても二重にリソースができないようにします。siloの場合、CloudFormationのデプロイ完了まで待つため、管理APIは202を返して状態はテナント台帳で確認します。

### 管理APIとオンボーディングの実装方針

- **管理APIはIAM認証で、専用のLambdaとロールを使う**：管理用のLambdaにできるのは、テナント台帳の読み書き、オンボーディングの開始、削除処理の起動、APIキーの使用量プランの付け替えだけです。テナントの業務データ（予約など）には触れません
- **slugの一意性は台帳のロック項目で守る**：テナントの登録と同じトランザクションで、台帳に `SLUG#{slug}` の項目を条件付きで書きます。slugの索引（BySlug）は一意性を保証しないためです
- **ワークフローはLambdaを使わずにSDK連携で組む**：Step Functions から API Gateway、Cognito、DynamoDB を直接呼びます。招待メールは Cognito の `AdminCreateUser` が送ります。店舗の設定（プロフィール）と、最初の店舗管理者の名簿を書く権限は、`{tenantId}#TENANT` のパーティションだけに絞ります
- **失敗したら逆順に取り消す**：作ったAPIキーと店舗管理者を消し、台帳を `failed` にして理由を残します
- **Enterpriseはフェーズ3**：それまでは `plan: enterprise` での作成を `409`（`plan-not-available`）で断ります
- **プランの正は台帳**：プラン変更は、台帳の更新とAPIキーの使用量プランの付け替えで行います。`GET /v1/tenant` は、オーソライザーが台帳から渡したプランを返します
- **停止は台帳の状態で行う**：オーソライザーの結果のキャッシュ（最大5分）が切れるまで、停止の反映は遅れます
- **削除は非同期のLambdaで行う**：処理は「列挙して消す」の繰り返しで、分岐や待ちが無いため、Step Functions ではなく削除用のLambdaを非同期で起動します。台帳の項目は `deleted` として記録に残し、slugのロックは外します。slug は `deletedSlug` に移して索引から外すので、同じ slug で新しいテナントを作れます
- **使用量プランは名前からIDを引く**：管理用のLambdaに使用量プランのIDを渡すと、「メソッド → Lambda → 使用量プラン → ステージ → デプロイ → メソッド」と依存が循環するため、`reservo-{stage}-{plan}` の名前で実行時に引きます
- **運営者はコマンドから呼ぶ**：`pnpm admin` が手元のAWS認証情報で SigV4 署名します。呼ぶ権限は管理ポリシー（`reservo-{stage}-admin-api-invoke`）として用意し、運営者のIAMユーザーかロールに付けます

### siloの専用スタックの中身

- 業務データのテーブル`ReservoTenantData-{tenantId}`（ポイントインタイムリカバリ有効）
- テナント専用のCMK。`tenant_id`タグを付け、第3章のポリシーでそのテナントの認証情報からしか使えないようにする
- スタックは共通のCDKコンストラクトから生成し、全siloテナントへの一括更新はパイプラインで順に適用する

### 削除（FR-02、FR-05）

| 対象 | 手順 | データが読めなくなる時点 |
| --- | --- | --- |
| pool | テナントを停止し、`{tenantId}#`で始まるアイテムを並列スキャンで列挙して削除する | 削除完了時。ポイントインタイムリカバリの保持期間（最大35日）は復元可能な状態が残る |
| silo | 専用キーを無効化し、削除を予約する。その後スタックを削除する | キーを無効化した時点。バックアップも含めて復号できなくなる |

この差が、要件定義書で述べた「確実な削除」の中身です。使用量台帳はプラットフォーム運営者の会計記録なので削除しません（ADR-005）。poolのスキャンによる削除はテーブル全体を読むため、大規模化したときの課題として第7章に残します。

## 7. 未決事項と次の作業

実装に入る前に決めるのは上の2つだけで、残りはフェーズ1の途中で決めて構いません。

### 未決事項

- [ ] フロントエンド：ReactとViteを暫定とし、S3とCloudFrontで配信する。公開予約ページの形式（サブドメインかパスか）
- [ ] キャンセル時の課金の扱い（確定件数課金のままでよいか）
- [ ] poolのテナント削除をスキャンに頼らずに行う方法（テナント別のGSIなど）
- [ ] スコープ付き認証情報のキャッシュ時間（第3章、負荷試験の結果で決める）

### フェーズ1の実装順

1. CDKのプロジェクト構成とCI（GitHub ActionsからOIDCでAWSにデプロイ）
2. 越境アクセスの否定テストを先に書く（この時点では失敗する）
3. テナント台帳、Lambdaオーソライザー、スコープ付き認証情報のミドルウェア
4. 予約枠と予約のAPI
5. オンボーディングのワークフロー（この段階ではpoolのみ）
6. 公開予約ページと管理画面、デモの公開
