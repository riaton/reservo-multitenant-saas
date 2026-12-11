# ADR（Architecture Decision Records）

Reservoの設計判断を、背景、検討した選択肢、決定、結果（トレードオフ）とともに記録します。

## 一覧

| ADR | タイトル | ステータス | 決定日 |
| --- | --- | --- | --- |
| [ADR-001](0001-typescript-and-cdk.md) | 言語にTypeScript、IaCにAWS CDKを採用する | 承認 | 2026-11-25 |
| [ADR-002](0002-shared-cognito-user-pool.md) | Cognitoのユーザープールを全テナントで共有する | 承認 | 2026-11-25 |
| [ADR-003](0003-dynamodb-as-single-datastore.md) | データストアをDynamoDBで統一する | 承認 | 2026-11-25 |
| [ADR-004](0004-api-gateway-rest-api.md) | APIにAPI GatewayのREST APIを使う | 承認 | 2026-11-28 |
| [ADR-005](0005-usage-ledger-in-platform-table.md) | 課金台帳はプラットフォーム運営者の共通テーブルに置き、siloに分けない | 承認 | 2026-11-28 |
| [ADR-006](0006-silo-as-per-tenant-cdk-stack.md) | siloのリソースをテナントごとのCDKスタックとしてデプロイする | 承認 | 2026-11-28 |
| [ADR-007](0007-staff-management-cognito-permissions.md) | スタッフ管理は専用のLambdaに閉じ込め、対象の確認はテナントの名簿で行う | 承認 | 2026-12-10 |
| [ADR-008](0008-same-origin-web-and-api.md) | 画面とAPIを CloudFront の1つのドメインで配信する | 承認 | 2026-12-10 |

## 運用ルール

- 1つのファイルに1つの判断を書く。ファイル名は`NNNN-短い英語の説明.md`
- 新しいADRは[template.md](template.md)をコピーして作る
- 承認したADRの本文は書き換えない。判断を変えるときは新しいADRを作り、古いADRのステータスを「ADR-NNNNにより置き換え」に変える
- 「採用しなかった案」と「見直す条件」は必ず書く。判断の価値は、何を捨てたかと、いつ見直すかにある

## ステータス

| ステータス | 意味 |
| --- | --- |
| 提案 | 検討中。まだ実装の前提にしない |
| 承認 | 決定済み。実装の前提にする |
| 廃止 | 前提にしなくなった |
| ADR-NNNNにより置き換え | 新しいADRで判断を変えた |
