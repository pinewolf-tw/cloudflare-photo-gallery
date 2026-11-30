# Cloudflare Photo Gallery

[English](README.md) · [日本語](README.ja.md)

可自行部署的照片投稿及管理系統。訪客可匿名批次投稿，依日期或地點瀏覽相簿，並以燈箱檢視已公開照片。管理員可檢視安全預覽、核准或拒絕、下架、重新公開，並將照片排入永久刪除。

## 本機開始

使用 Node.js 24 及 npm。執行 npm ci、npm run build、npm run typecheck:server、npm run build:functions、npm run migrate:local 及 npm test。npm run dev 啟動前端。本機 D1 遷移使用本機專用設定，Cloudflare 功能仍需綁定對應服務。

- [部署及設定](docs/DEPLOYMENT.md)
- [資源需求與費用](docs/RESOURCES.md)
- [管理員指南](docs/ADMIN.md)
- [故障排除及安全維護](docs/TROUBLESHOOTING.md)
- [安全通報](SECURITY.md)

介面預設英文，也支援繁體中文及日文。匿名投稿、圖片處理及自動清理在初始範本均為關閉。原圖維持私有，只有核准的衍生圖會公開。

目前為 1.0.0 原始碼發布候選版本。979 項本機功能及安全測試已通過，乾淨環境的安裝、前端建置及 Pages Functions 編譯也已通過。獨立版本尚未進行 Cloudflare 遠端整合驗收。若要部署，請依指南與範本自行建立及設定 Cloudflare 資源。公開發布須另行核准。[第三方授權](THIRD_PARTY_NOTICES.md)
