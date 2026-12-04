# Cloudflare Photo Gallery

[English](README.md) · 繁體中文 · [日本語](README.ja.md)

[版本 v1.0.0](https://github.com/pinewolf-tw/cloudflare-photo-gallery/releases/tag/v1.0.0) · [MIT 授權](LICENSE)

一套可自行部署的照片藝廊，訪客無須帳號即可投稿，由管理員審核後公開。適合活動照片募集、社群相簿，以及需要先審核再公開的照片集。

## 功能

- **照片投稿**：支援單張或批次上傳。可共用攝影者、日期及地點，並逐張覆寫。投稿受 Turnstile 與速率限制保護。
- **照片閱覽**：依拍攝日期與地點自動集結相簿，也可瀏覽所有照片或依地點篩選，並以 Lightbox 檢視照片。公開清單與相簿內容支援游標分頁。
- **內容管理**：可產生安全預覽、核准或拒絕照片、下架或重新公開、將已拒絕照片恢復待審，或將符合條件的照片排入永久刪除。
- **媒體保護**：原檔保留在私有 R2，訪客只能取得已核准的公開衍生圖。圖片處理流程會移除中繼資料，並產生帶永久浮水印的圖片及縮圖。
- **營運維護**：可配合排程清理管理保存期限。介面支援英文（預設）、繁體中文及日文。

## 技術架構

| 元件 | 用途 |
| --- | --- |
| React、TypeScript、Vite | 公開藝廊、投稿表單與管理介面 |
| Cloudflare Pages、Pages Functions | 靜態網站與 Gallery API |
| D1、私有 R2 | D1 儲存流程狀態與稽核紀錄，R2 儲存原檔及衍生圖 |
| Image Worker、Cloudflare Images | 圖片驗證、中繼資料移除、縮放與永久浮水印 |
| Rate Limit Worker、SQLite Durable Object | 管理投稿速率限制狀態 |
| Cleanup Worker、Cron Trigger | 清理到期及排入刪除的照片，核對目標資源和物件歸屬 |
| Cloudflare Access、Turnstile | 管理員登入由應用程式再次驗證 JWT 及允許名單，訪客投稿時進行驗證 |

## 快速開始

使用 Node.js 24 與 npm。在專案目錄執行：

```sh
npm ci
npm run dev
```

Vite 會啟動前端。實際投稿與管理需要 Gallery API 與正確的資源綁定。若要檢查伺服器端型別、編譯 Pages Functions，並對內附的本機 D1 設定套用 migration：

```sh
npm run typecheck:server
npm run build
npm run build:functions
npm run migrate:local
npm test
```

## 部署至 Cloudflare

依照[部署指南](docs/DEPLOYMENT.md)建立自己的 Pages 專案、D1 資料庫、私有 R2 bucket 與 Workers，並設定 Access、Turnstile 及必要的 Secret。在 [src/gallery/config.ts](src/gallery/config.ts) 調整網站設定，使用同一份原始碼建置前端、Pages Functions 與 Image Worker。完成 Direct Upload 專案及其他資源設定後，依指南部署 Pages：

```sh
npx wrangler pages deploy dist --project-name YOUR_PAGES
```

部署範本預設關閉匿名投稿、圖片處理與清理。啟用前請核對綁定及存取控制。建立資源前可查閱[資源需求與費用](docs/RESOURCES.md)。

## 驗證狀態

V1.0.0 已通過 979 項本機測試，並從乾淨的發布封裝完成安裝、前端建置及 Pages Functions 編譯。獨立專案尚未進行 Cloudflare 遠端整合驗收。部署者須自行設定及驗證 Cloudflare 資源。請參閱[發布驗證紀錄](docs/RC_VALIDATION.md)。

## 文件索引

- [技術架構](docs/ARCHITECTURE.md)與[語系](docs/LOCALES.md)
- [部署與設定](docs/DEPLOYMENT.md)及[資源需求與費用](docs/RESOURCES.md)
- [管理員指南](docs/ADMIN.md)
- [故障排除與維護](docs/TROUBLESHOOTING.md)及[安全說明](SECURITY.md)
- [貢獻指南](CONTRIBUTING.md)與[變更紀錄](CHANGELOG.md)

## 授權

專案程式碼採 [MIT 授權](LICENSE)。相依套件及隨附字型沿用各自授權。請參閱[第三方授權聲明](THIRD_PARTY_NOTICES.md)。
