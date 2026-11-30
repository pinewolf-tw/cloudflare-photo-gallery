# One-time hosted acceptance plan

Status: optional reference for self-hosters. This Cloudflare remote integration plan was not executed for the source-code release. Provisioning and cost approval are required before running it. Use a new account or an account containing no shared deployment resources for this test. No existing environments, credentials, accounts, datasets or bindings may be reused.

## Resource inventory

Assign a unique suffix to the run. Planned names:

| Object | Template name |
| --- | --- |
| Pages project | cpg-rc-pages-RUN |
| Gallery D1 | cpg-rc-db-RUN |
| Private R2 Standard bucket | cpg-rc-private-RUN |
| Image Worker | cpg-rc-image-RUN |
| Rate Limit Worker and its SQLite Durable Object | cpg-rc-limit-RUN / GalleryRateLimitDurableObject |
| Cleanup Worker with processing initially OFF | cpg-rc-cleanup-RUN / 0 18 * * * |
| Zero Trust Access application and policies | cpg-rc-admin-RUN |
| Turnstile widget | cpg-rc-submit-RUN |

Cost risks: see RESOURCES.md. Use a small synthetic dataset and confirm included allowance and approved spend first. Do not deliberately exhaust the provider's quota.

## Permissions and safety

Use account-scoped operators for Pages, Worker scripts and scheduling, D1 schema, and R2 storage. Grant Access application and policy management and Turnstile widget management only to the operators provisioning them. Binding and configuration reviewers can use read-only access. Use limited scope and lifetime with no deployment token in CI. Store the Turnstile secret and independent HMAC fingerprint key as Pages secrets; restrict app AUD, issuer and allowlist to the isolated Access application. Use the deployed hostname only. Record candidate D1 and R2 identities, private settings and binding IDs in a non-public record.

## Execute in order

1. Provision the new resources and initialize D1 with migrations 0001–0008. Verify private R2, no public Worker endpoints, Access routes and three OFF defaults. Check that missing or incorrect secrets reject with generic responses and no writes.
2. With safe configuration approved, enable image processing and anonymous upload for the isolated run. Submit a small synthetic JPEG/PNG/WebP batch. Check successful verification, missing/invalid Turnstile, rate limiting and replay outcomes. Check idempotent duplicate upload and conflict paths without stressing service quotas.
3. Verify Access issuer, AUD, expiration and allowlist, including unauthenticated and non-member attempts. Confirm safe preview, approval, rejection, hide, republish and restore. Confirm no public originals, only approved derivatives, no source metadata, expected watermark and thumbnail, and consistent album aliases and pagination.
4. Keep Cleanup OFF until reviewing the exact first candidate list. Register a new Cleanup ID on only the isolated target. Verify a deliberate mismatch yields no scan or delete. Set synthetic QA records due, enable only the isolated Worker, and observe one actual scheduled invocation. Confirm exact object removal and minimal D1 tombstone, retained unresolved work and no unrelated removal. Disable it again.
5. Record only scoped, redacted evidence. Obtain approval for destructive teardown, then disable uploads and cleanup, remove the cron, retire Pages and the three Workers, empty and remove only this test bucket, remove only this test D1, and remove the dedicated Access app, widget and temporary deployment permissions. Check the account for orphaned resources and costs after teardown.

Local test results are separate from hosted acceptance. Publishing or changing repository visibility requires separate owner authorization.
