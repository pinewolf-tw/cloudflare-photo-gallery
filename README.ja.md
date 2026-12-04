# Cloudflare Photo Gallery

[English](README.md) · [繁體中文](README.zh-TW.md) · 日本語

[リリース v1.0.0](https://github.com/pinewolf-tw/cloudflare-photo-gallery/releases/tag/v1.0.0) · [MIT ライセンス](LICENSE)

アカウント不要の写真投稿と管理者による審査に対応した、セルフホスト型のフォトギャラリーです。イベント写真の募集、コミュニティのアルバム、公開前の審査が必要な写真集に利用できます。

## 主な機能

- **写真投稿**：単体または一括でアップロードできます。撮影者、撮影日、撮影場所をまとめて設定し、写真ごとに上書きできます。投稿は Turnstile とレート制限で保護されます。
- **閲覧**：撮影日と場所で自動生成されるアルバム、すべての写真、場所別の表示を切り替え、ライトボックスで閲覧できます。公開一覧とアルバム内の一覧はカーソルページネーションに対応します。
- **管理**：安全なプレビューの生成、承認・却下、非公開・再公開、却下済み写真の審査待ちへの復帰、対象写真の完全削除の予約ができます。
- **メディアの保護**：原本は非公開の R2 に保持し、承認された公開用の派生画像だけを配信します。画像処理でメタデータを除去し、透かし入りの画像とサムネイルを生成します。
- **運用**：保持期限を設定し、スケジュールで削除を実行できます。画面は英語（既定）、繁体字中国語、日本語に対応します。

## アーキテクチャ

| コンポーネント | 役割 |
| --- | --- |
| React、TypeScript、Vite | 公開ギャラリー、投稿フォーム、管理画面 |
| Cloudflare Pages、Pages Functions | 静的サイトと Gallery API |
| D1、非公開 R2 | D1 に処理状態と監査記録、R2 に原本と派生画像を保存 |
| Image Worker、Cloudflare Images | 画像の検証、メタデータの除去、リサイズ、透かしの焼き込み |
| Rate Limit Worker、SQLite Durable Object | 投稿のレート制限の状態を管理 |
| Cleanup Worker、Cron Trigger | 期限切れや削除予約済みの写真を、対象リソースとオブジェクトの所属を確認して削除 |
| Cloudflare Access、Turnstile | 管理者ログイン後にアプリ側で JWT と許可リストを検証し、訪問者の投稿時にも検証を実施 |

## クイックスタート

Node.js 24 と npm を使用します。プロジェクトディレクトリで実行します。

```sh
npm ci
npm run dev
```

Vite はフロントエンドを起動します。実際の投稿と管理には Gallery API とバインディングの設定が必要です。サーバー側の型チェック、Pages Functions のコンパイル、同梱のローカル D1 設定へのマイグレーション適用は次のとおりです。

```sh
npm run typecheck:server
npm run build
npm run build:functions
npm run migrate:local
npm test
```

## Cloudflare へのデプロイ

[デプロイガイド](docs/DEPLOYMENT.md)に従い、ご自身の Pages プロジェクト、D1 データベース、非公開 R2 バケット、Workers を用意し、Access、Turnstile、必要なシークレットを設定します。[src/gallery/config.ts](src/gallery/config.ts) でサイトの設定を変更し、同じソースからフロントエンド、Pages Functions、Image Worker をビルドします。Direct Upload プロジェクトなどの設定が済んだら、ガイドに従って Pages をデプロイします。

```sh
npx wrangler pages deploy dist --project-name YOUR_PAGES
```

テンプレートでは匿名投稿、画像処理、自動削除が初期状態で無効になっています。有効化の前にバインディングとアクセス制御を確認してください。作成前に[必要なリソースと費用](docs/RESOURCES.md)を確認できます。

## 検証状況

V1.0.0 はローカルテスト 979 件に合格し、クリーンな状態でリリースアーカイブからのインストール、フロントエンドのビルド、Pages Functions のコンパイルに成功しました。独立版の Cloudflare リモート統合検証は未実施です。デプロイする際はご自身の Cloudflare リソースを設定し、動作を確認してください。[リリース検証記録](docs/RC_VALIDATION.md)を参照できます。

## ドキュメント

- [アーキテクチャ](docs/ARCHITECTURE.md)と[言語設定](docs/LOCALES.md)
- [デプロイと設定](docs/DEPLOYMENT.md)、[必要なリソースと費用](docs/RESOURCES.md)
- [管理者ガイド](docs/ADMIN.md)
- [トラブルシューティングと保守](docs/TROUBLESHOOTING.md)、[セキュリティ](SECURITY.md)
- [コントリビューション](CONTRIBUTING.md)と[変更履歴](CHANGELOG.md)

## ライセンス

プロジェクトのコードは [MIT ライセンス](LICENSE)で提供されます。依存パッケージと同梱フォントにはそれぞれのライセンスが適用されます。[サードパーティーのライセンス](THIRD_PARTY_NOTICES.md)を参照してください。
