# Security

Use private reporting with the repository owner during candidate review. A public security contact has not been designated. Do not include raw secrets or personal information in messages.

Protect the admin UI and API with Cloudflare Access. Pages additionally validates the JWT issuer, audience, expiration and allowlist. Upload requires Turnstile and a fingerprint HMAC key. Keep original media and safe review previews in a private R2 bucket and disable public Worker endpoints. Public media is restricted to eligible derivatives; private storage keys are never URLs.

Enable cleanup only after verifying the target database, bucket and initial candidate list. Unresolved writes are preserved. The OFF switch stops future scheduled cleanup; already deleted objects cannot be restored by rolling back a Worker.
