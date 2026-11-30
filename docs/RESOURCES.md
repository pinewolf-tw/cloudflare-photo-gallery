# Cloudflare resources and costs

The application source can be self-hosted. Hosting charges depend on the account plan, traffic, storage and processing. Free allowances are account-wide where specified; they are not reservations for this project. Figures below were checked on 2026-11-30. Verify current terms before provisioning.

| Required service | What it does | Free allowance or cost risk |
| --- | --- | --- |
| Pages and Workers | Static frontend, API, three Workers and scheduled execution | Static Pages requests that do not invoke Functions are free. Functions share Workers request limits. Free Workers allow 100,000 requests/day with CPU limits; paid plan and usage charges may apply. [Pages](https://developers.cloudflare.com/pages/functions/pricing/) · [Workers](https://developers.cloudflare.com/workers/platform/pricing/) |
| D1 | State, pagination, audit and cleanup records | Workers Free currently includes 5 million reads/day, 100,000 writes/day and 5 GB total. Paid usage and database count have their own limits. [D1](https://developers.cloudflare.com/d1/platform/pricing/) |
| R2 Standard | Private originals and derivatives | Standard includes 10 GB-month of storage, 1 million Class A operations and 10 million Class B operations monthly, then charges for usage. Reads, writes and cleanup listings affect usage. [R2](https://developers.cloudflare.com/r2/pricing/) |
| Cloudflare Images | Validate, transform, watermark and build previews | Free offers 5,000 unique transformations/month. Past allowance, new transformations may fail on Free; paid usage can incur charges. [Images](https://developers.cloudflare.com/images/pricing/) |
| SQLite Durable Object | Rate limiting with isolated state | Available on Workers Free with limits. Requests, execution and storage impact usage. [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| Access and Turnstile | Admin authentication and bot checks | Account and user limits apply. Turnstile Free limits widgets and hostnames. Access entitlement and seats depend on the subscribed plan. [Access](https://www.cloudflare.com/plans/zero-trust-services/) · [Turnstile](https://developers.cloudflare.com/turnstile/plans/) |

Daily Cron Trigger execution consumes Worker and underlying storage operations. Custom domain registration and optional logging or paid support are separate. Monitor usage independently; limit upload sizes and confirm the processing and storage allowance before a public event.
