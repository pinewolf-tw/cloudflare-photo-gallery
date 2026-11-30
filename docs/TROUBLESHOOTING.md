# Troubleshooting and maintenance

| Symptom | Check |
| --- | --- |
| Upload unavailable | Confirm the intended Pages deployment, anonymous-upload gate, hostname, action and matching widget/secret. A missing secret or rate limit binding must fail closed. |
| Admin blocked | Confirm Access covers the exact host and both admin paths, then check issuer, app audience, unexpired JWT and the permitted email in private configuration. There is no development override. |
| Preview unavailable | Check the authorised photo state, Image Worker service binding, processing gate, Images allowance and HTTPS font URL. Reconcile an unknown outcome before retrying. |
| Cleanup skipped | Confirm current Worker version and environment, the explicit cleanup gate and identities in Worker, D1 and R2. Check cron time in UTC. Review retained unresolved records without forcibly releasing them. |
| Media missing after approval | Check eligibility, active version and private derivative availability. Keep originals private. |

Record deployment IDs privately before changes. Roll back Pages/Workers separately if compatible with the active D1 schema. Pause Cleanup before an investigation. Preserve current records when rolling back application code. A Worker rollback cannot restore deleted objects.

Review dependency and Cloudflare runtime updates, operational costs and permissions. Rotate confirmed exposed credentials through their provider after authorisation. Do not paste tokens, private media, database exports or full scanner logs into issues.
