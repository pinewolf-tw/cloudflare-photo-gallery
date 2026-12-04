# Security

Report suspected vulnerabilities through a private channel. If no private reporting option is available, use a GitHub issue to ask how to contact the maintainer privately. Keep vulnerability details, secrets, and personal information out of public issues.

Protect the admin UI and API with Cloudflare Access. Pages additionally validates the JWT issuer, audience, expiration and allowlist. Upload requires Turnstile and a fingerprint HMAC key. Keep original media and safe review previews in a private R2 bucket and disable public Worker endpoints. Public media is restricted to eligible derivatives; private storage keys are never URLs.

Enable cleanup only after verifying the target database, bucket and initial candidate list. Unresolved writes are preserved. The OFF switch stops future scheduled cleanup; already deleted objects cannot be restored by rolling back a Worker.
