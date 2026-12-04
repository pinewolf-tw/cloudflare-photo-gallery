# Cloudflare Photo Gallery

English · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

[Release v1.0.0](https://github.com/pinewolf-tw/cloudflare-photo-gallery/releases/tag/v1.0.0) · [MIT License](LICENSE)

A self-hosted photo gallery with account-free submissions and administrator moderation. Use it for event photo collections, community albums, or any gallery where submissions should be reviewed before publication.

## Features

- **Submit photos:** Visitors can upload a single photo or a batch, apply shared photographer, date, and location details, and override details per photo. Turnstile and rate limits protect submissions.
- **Browse:** View albums grouped by capture date and location, switch to all photos or browse by location, and open photos in a lightbox. Public lists and album contents support cursor pagination.
- **Moderate:** Generate safe previews, approve or reject submissions, hide or republish photos, restore rejected photos to pending review, or queue eligible photos for permanent deletion.
- **Protect media:** Originals stay in private R2. Only approved public derivatives are served to visitors. The image pipeline removes metadata and generates watermarked images and thumbnails.
- **Operate:** Manage retention with scheduled cleanup. The interface supports English (default), Traditional Chinese, and Japanese.

## Architecture

| Component | Role |
| --- | --- |
| React, TypeScript, and Vite | Public gallery, submission form, and admin UI |
| Cloudflare Pages and Pages Functions | Static site and Gallery APIs |
| D1 and private R2 | Workflow state and audit records in D1, originals and derivatives in R2 |
| Image Worker and Cloudflare Images | Image validation, metadata removal, resizing, and permanent watermarking |
| Rate Limit Worker and SQLite Durable Object | Submission rate-limit state |
| Cleanup Worker and Cron Trigger | Expired and queued photo cleanup, with checks on target and object ownership |
| Cloudflare Access and Turnstile | Admin sign-in backed by application-side JWT and allowlist checks, and visitor verification on submission |

## Quick start

Use Node.js 24 and npm. From the project directory:

```sh
npm ci
npm run dev
```

Vite starts the frontend. Live submission and moderation require the Gallery APIs and configured bindings. To check the server types, compile Pages Functions, and apply migrations to the included local D1 configuration:

```sh
npm run typecheck:server
npm run build
npm run build:functions
npm run migrate:local
npm test
```

## Deploy to Cloudflare

Follow the [deployment guide](docs/DEPLOYMENT.md) to provision your own Pages project, D1 database, private R2 bucket, and Workers. Configure Access, Turnstile, and the required secrets. Customize the site profile in [src/gallery/config.ts](src/gallery/config.ts) and build the frontend, Pages Functions, and Image Worker from the same source. After configuring your Direct Upload project and other resources, deploy Pages as described in the guide:

```sh
npx wrangler pages deploy dist --project-name YOUR_PAGES
```

The deployment templates start with anonymous uploads, image processing, and cleanup disabled. Verify bindings and access controls before enabling them. Check [resource requirements and costs](docs/RESOURCES.md) before provisioning.

## Validation

V1.0.0 passed 979 local tests and a clean-archive installation, frontend build, and Pages Functions build. The standalone project has not undergone Cloudflare remote integration testing. Deployers must configure and validate their own Cloudflare resources. See [release validation](docs/RC_VALIDATION.md).

## Documentation

- [Architecture](docs/ARCHITECTURE.md) and [locales](docs/LOCALES.md)
- [Deployment and configuration](docs/DEPLOYMENT.md) and [resource requirements and costs](docs/RESOURCES.md)
- [Administrator guide](docs/ADMIN.md)
- [Troubleshooting and maintenance](docs/TROUBLESHOOTING.md) and [security](SECURITY.md)
- [Contributing](CONTRIBUTING.md) and [changelog](CHANGELOG.md)

## License

Project code is available under the [MIT License](LICENSE). Dependencies and the bundled font retain their respective licenses. See [third-party notices](THIRD_PARTY_NOTICES.md).
