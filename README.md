# Cloudflare Photo Gallery

[繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

Cloudflare Photo Gallery is a self-hosted photo submission and moderation app. Visitors can submit photos without accounts, browse dated or location-based albums, and view published photos in a lightbox. Administrators can review safe previews, approve or reject submissions, hide and republish photos, and queue permanent deletion.

## Local quick start

Use Node.js 24 and npm. Run:

    npm ci
    npm run build
    npm run typecheck:server
    npm run build:functions
    npm run migrate:local
    npm test
    npm run dev

The Vite server provides the frontend. Galleries that read or write data also need configured Cloudflare bindings. The local migration command uses only the included local D1 configuration.

## Deploy and operate

- [Deployment and configuration](docs/DEPLOYMENT.md)
- [Required services and pricing](docs/RESOURCES.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Administrator guide](docs/ADMIN.md)
- [Troubleshooting and secure maintenance](docs/TROUBLESHOOTING.md)
- [Security and vulnerability reporting](SECURITY.md)
- [One-time isolated acceptance plan](docs/ISOLATED_ACCEPTANCE.md)

English is the default language. The interface also supports Traditional Chinese and Japanese. Edit the shared site profile in src/gallery/config.ts before building the frontend, Pages and Image Worker together. Original files remain in private R2. Only approved derivatives are made public. Anonymous uploads, image processing and scheduled cleanup are disabled in the initial deployment templates.

This is a 1.0.0 source-code release candidate. All 979 local functional and security tests passed, and installation, frontend build, and Pages Functions compilation passed from a clean archive extraction. The standalone edition has not undergone Cloudflare remote integration testing. To deploy it, create and configure your own Cloudflare resources using the deployment guide and templates. Public release requires separate approval. See [third-party notices](THIRD_PARTY_NOTICES.md).
