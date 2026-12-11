# ADR-008: 画面とAPIを CloudFront の1つのドメインで配信する

- ステータス：承認
- 決定日：2026-12-10
- 関連：FR-20、NFR-06、ADR-004、基本設計書 第2章

## 背景

店舗管理画面と予約ページを React で作り、S3 に置く。API は API Gateway の REST API にある。そのままだと画面（`*.cloudfront.net`）と API（`*.execute-api.*.amazonaws.com`）のドメインが分かれる。

ドメインが分かれると、次のことが必要になる。

- API に CORS を設定する。プリフライト（OPTIONS）の経路、Lambda の応答のヘッダー、API Gateway が返すエラー（403、429 など）のヘッダーを、すべてそろえる必要がある
- 予約確認メールのリンク先（画面のURL）を、API のスタックが知る必要がある。画面のスタックは API のURLを知る必要があるので、互いに参照し合う

## 検討した選択肢

| 選択肢 | 良い点 | 悪い点 |
| --- | --- | --- |
| **A. CloudFront で画面と API を1つのドメインにまとめる**（`/v1/*`、`/public/*` を API Gateway に中継） | CORS が要らない。ID トークンを別のオリジンに送らない。メールのリンク先を同じスタックで決められる | API の前に CloudFront が1段増える。API の経路はキャッシュを切り、ヘッダーを中継する設定が要る |
| B. ドメインを分けて CORS を設定する | API Gateway の直接の呼び出しと同じ形のまま | CORS の設定漏れがエラー応答で起きやすい。メールのリンク先を決めるのに2回のデプロイか手での設定が要る |
| C. API Gateway のカスタムドメインと、画面のカスタムドメインを同じ親ドメインで持つ | 見た目のURLがそろう | ドメインの取得と証明書が要る。オリジンは別のままなので CORS は残る |

## 決定

**A** を採る。

- 配信の仕組み（S3 のバケットと CloudFront）は ApiStack に置く。CloudFront の API への中継先は REST API の ID だけを参照するので、API Gateway のデプロイと循環しない。公開APIの Lambda には CloudFront のドメインを `PUBLIC_WEB_BASE_URL` として渡す
- 画面のファイルの配置は WebStack に分ける。API だけを変えるときに、画面のビルドを要らなくするため
- `/v1/*` と `/public/*` は、キャッシュを切り（CachingDisabled）、Host 以外のヘッダーをそのまま渡す（AllViewerExceptHostHeader）
- `/admin/*` は中継しない。IAM の署名には Host が含まれるので、運営者は API Gateway を直接呼ぶ
- CSP で、スクリプトの読み込みは自分のドメインだけ、通信は自分のドメインと Cognito だけに限る
- 拡張子の無いパス（`/app/...`、`/r/...`）は、CloudFront Functions で `index.html` に書き換える。CloudFront のエラー応答の差し替えは使わない（API の 403 や 404 まで `index.html` に置き換わってしまうため）

## 結果

### 良い影響

- CORS の設定と、その設定漏れによる障害が無くなる
- ID トークンを付けた通信が、画面と同じオリジンの中で完結する
- 予約確認メールのリンクが、デプロイ1回で正しいドメインを指す

### 悪い影響とトレードオフ

- API の応答に CloudFront の分の遅延が加わる（API の経路はキャッシュしないので、速くはならない）
- API Gateway を直接呼ぶこともできる。直接呼ばれても困らないよう、認証と流量制限は API Gateway の側で完結させたままにする
- CloudFront の料金がかかる（検証環境の通信量なら無料枠に収まる見込み）

### 見直す条件

- 独自ドメインを使うとき。そのときは CloudFront に証明書を付け、`-c publicWebBaseUrl` でメールのリンク先を上書きする
