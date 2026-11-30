# Deployment and configuration

Use your own Cloudflare account. Create all resources for this installation and keep stage and production bindings separate. The examples contain inert placeholders. Review [resource usage and costs](RESOURCES.md) before provisioning.

## 1. Configure the source and build

Use Node.js 24 and npm. Run npm ci. In src/gallery/config.ts set site name, watermark suffix, default locale, location aliases, bounded upload limits and rejected retention. Build the frontend, Pages and Image Worker from the same source so that credits and watermark verification agree. Set VITE_TURNSTILE_SITE_KEY at build time. It is the public widget key. Keep the widget secret server-side.

## 2. Create and bind resources

Create one new D1 and a private R2 bucket. Disable the bucket public development URL and custom domains. Copy wrangler.pages.example.jsonc to a private wrangler.jsonc, enter the actual Pages name, database name and ID, bucket and Worker names. Keep private configuration files out of commits. Use the same account for the Pages project and bound Workers.

Apply migrations 0001–0008 to that D1 only. For example, from the directory with your private Pages Wrangler configuration:

    npx wrangler d1 migrations list YOUR_DATABASE --remote --config wrangler.jsonc
    npx wrangler d1 migrations apply YOUR_DATABASE --remote --config wrangler.jsonc

Pending retention defaults to 30 days. To change future deadlines use an integer from 1 to 3650 in gallery_retention_settings.pending_days. Existing deadlines are not recalculated by a configuration change.

For each Worker, copy its example to an ignored wrangler.jsonc in its directory. Deploy the Rate Limit Worker with the SQLite Durable Object export, then the Image Worker with IMAGES, then Cleanup with scheduled-only delivery. Use your selected names as the Pages binding targets. From the project root, use your filled, ignored configurations:

    npx wrangler deploy --config gallery-rate-limit-worker/wrangler.jsonc
    npx wrangler deploy --config gallery-image-worker/wrangler.jsonc
    npx wrangler deploy --config gallery-cleanup-worker/wrangler.jsonc

None of the Workers needs a public route, workers.dev or version preview URLs. The Image Worker requires a public HTTPS font URL using the provided OFL font or your compatible licensed replacement. Host the font as a static asset; keep R2 private. Leave image processing OFF until the static font endpoint is available and the binding is verified.

## 3. Configure identities and secrets

Create the Access application and permitted users before making admin routes available. Protect /admin and /api/admin/gallery, including descendants and all enabled deployment hosts. Set GALLERY_ACCESS_TEAM_DOMAIN to the Access team issuer, GALLERY_ACCESS_AUD to the app audience and GALLERY_ACCESS_ADMIN_EMAILS to a comma-separated allowlist. These are server runtime settings. Do not expose the allowlist to the frontend.

Create a Turnstile widget for the intended hostname and use action gallery_submit_init. Set TURNSTILE_EXPECTED_HOSTNAMES to the approved hostname and store TURNSTILE_SECRET_KEY as a Pages secret. Generate an independent cryptographically random GALLERY_RATE_LIMIT_FINGERPRINT_SECRET of 32–256 printable non-space ASCII characters. Use a Pages secret binding for it. For example, use Wrangler's interactive stdin prompt and enter values privately:

    npx wrangler pages secret put TURNSTILE_SECRET_KEY --project-name YOUR_PAGES
    npx wrangler pages secret put GALLERY_RATE_LIMIT_FINGERPRINT_SECRET --project-name YOUR_PAGES

There is no local admin bypass or default password.

## 4. Build, deploy and verify

Run npm run build and npm run build:functions. Deploy the built dist directory from the directory with the Pages Wrangler configuration, using the intended account and project. For an existing Direct Upload project:

    npx wrangler pages deploy dist --project-name YOUR_PAGES

 Start with anonymous uploads, image processing and cleanup OFF. Verify the target, public read routes, private bucket, admin Access and both Worker bindings. Then enable image processing and uploads only after the synthetic smoke test is authorized.

## 5. Register the Cleanup target before enabling

Keep GALLERY_CLEANUP_ENABLED=false while provisioning. Generate a unique lowercase UUIDv4 for this deployment. Set it as GALLERY_CLEANUP_TARGET_ID on the Cleanup Worker. On the exact D1 to be cleaned, insert row singleton=1 with that value in gallery_cleanup_target.target_id. In the exact private R2, upload a marker named gallery-system/cleanup-target whose body is exactly the same UUID, with no whitespace or newline. Use a different ID for every deployment; never copy a marker between buckets.

Verify the D1 and R2 independent identities, exact scheduled handler, first due list, and absence of public routes. Enable Cleanup only after approving the list. The default cron is 18:00 UTC daily. If any identity is missing or mismatched, the worker stops before reading candidates. To stop cleanup, turn its flag OFF and verify the active version. Do not reuse approval records from another deployment.
