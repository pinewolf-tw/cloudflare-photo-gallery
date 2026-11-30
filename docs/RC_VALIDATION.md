# Release candidate validation

This source-only candidate is ready for owner review. Publishing is not authorised.

- Local checks cover TypeScript, Vite, Pages Functions compilation, dry-run packaging of the three Workers, all Gallery migrations on empty local D1, core regressions and multilingual frontend smoke tests.
- Security tests check disabled defaults, missing Access/Turnstile/HMAC settings, fixed public error output, private media access, and cleanup target binding verification. The cleanup role requires independent D1 and R2 target markers and leaves unconfirmed writes blocked.
- Secret checks cover the source allowlist and local artifacts using Gitleaks with redaction, TruffleHog without online verification, and local deployment/private-identity patterns. The source-only manifest excludes all build output and source maps. Detailed evidence stays outside the candidate.
- The candidate uses independent Git history. Scan the commit and reachable objects and verify the source archive before publication.
- The source-code release does not include a hosted deployment. A clean archive extraction passed lockfile installation, the frontend build, and Pages Functions compilation. Standalone Cloudflare remote integration was not performed. Mock and emulator results are local evidence only. Deployers must provision and configure their own Cloudflare resources. ISOLATED_ACCEPTANCE.md is an optional hosted test plan for self-hosters.
