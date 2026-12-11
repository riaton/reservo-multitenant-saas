# Reservo

店舗と医療機関向けの予約SaaSを題材にした、AWS上のマルチテナント基盤です。テナント分離をアプリのコードではなくIAM（ABAC）で強制します。

> フェーズ1の実装中です。

## ドキュメント

- [要件定義書](docs/requirements.md)
- [基本設計書](docs/basic-design.md)
- [ADR](docs/adr/README.md)
- [API仕様](api/openapi.yaml)
- [用語集](docs/glossary.md)
- [開発とデプロイ](docs/development.md)
- [既知の制約](docs/known-limitations.md)

## 使い方

Node.js 22 と pnpm 10 が必要です。

```bash
pnpm install
pnpm run check   # lint、型チェック、テスト、OpenAPIのlint、画面のビルド、cdk synth
pnpm web:dev     # 画面の開発サーバー（設定は docs/development.md）
```

## ライセンス

[MIT](LICENSE)
