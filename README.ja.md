# Cloudflare Photo Gallery

[English](README.md) · [繁體中文](README.zh-TW.md)

自分の Cloudflare アカウントで運用できる写真投稿・審査アプリです。アカウントなしで複数の写真を投稿でき、公開済み写真を撮影日や撮影地で閲覧できます。管理者は安全なプレビューを確認し、承認・却下・公開停止・再公開・完全削除の予約を行えます。

## ローカルで始める

Node.js 24 と npm が必要です。npm ci、npm run build、npm run typecheck:server、npm run build:functions、npm run migrate:local、npm test の順に実行してください。npm run dev はフロントエンドを起動します。クラウド側の機能には各リソースのバインディングが必要です。

- [デプロイと設定](docs/DEPLOYMENT.md)
- [必要なサービスと料金](docs/RESOURCES.md)
- [管理者向けガイド](docs/ADMIN.md)
- [トラブルシューティングと保守](docs/TROUBLESHOOTING.md)
- [セキュリティ報告](SECURITY.md)

既定の言語は英語です。繁体字中国語と日本語も利用できます。初回デプロイ用テンプレートでは、匿名投稿、画像処理、自動削除は無効です。元画像は非公開のままで、承認済みの加工画像のみ公開します。

バージョン 1.0.0 のソースコード公開候補です。ローカルの機能・セキュリティテスト 979 件に合格し、クリーンな環境からのインストール、フロントエンドのビルド、Pages Functions のコンパイルにも成功しました。独立版の Cloudflare リモート統合検証は未実施です。デプロイする場合は、ガイドとテンプレートに従ってご自身の Cloudflare リソースを作成・設定してください。公開には別途承認が必要です。[第三者ライセンス](THIRD_PARTY_NOTICES.md)
