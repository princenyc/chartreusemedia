# chartreusemedia.com

Homepage for Chartreuse Media, the media brand of Chartreuse Explosives.

Static site with one page, `index.html`, deployed on Cloudflare Pages with no build step. The email signup runs on Pages Functions (Cloudflare Workers that deploy with the site).

## Email signup

```
form  ->  POST /api/subscribe  ->  1. D1 (the list of record)
                                   2. Buttondown (sends the email)
Buttondown  ->  POST /api/buttondown-webhook  ->  D1 status (confirmed, unsubscribed)
```

- `functions/api/subscribe.js` saves the address to D1 first, then creates the subscriber in Buttondown. If Buttondown fails, the address is still saved with `buttondown_sync = 'failed'`, and the visitor still sees a success message.
- Buttondown sends its double opt-in confirmation email. D1 marks the subscriber `pending` until they click it.
- `functions/api/buttondown-webhook.js` moves subscribers to `active` on confirm and `unsubscribed` on unsubscribe. Requests without a valid signature are rejected.
- `migrations/0001_init.sql` creates `subscribers` and `subscriptions`. `subscriptions` already allows the three paid products so trials can be added later without a schema rewrite.
- Spam protection: a hidden honeypot field, plus the visitor's IP passed to Buttondown's firewall. The IP itself is not stored, only the country code.

## Setup (one time)

1. **Create the database.** Cloudflare dashboard > Storage & Databases > D1 > Create. Name it `chartreusemedia`. Open its Console, paste the contents of `migrations/0001_init.sql` and run it.
2. **Connect the Pages project.** Framework preset: None. Build command: empty. Build output directory: `/`.
3. **Bind the database.** Pages project > Settings > Bindings > Add > D1 database. Variable name `DB`, database `chartreusemedia`. Do this for Production (and Preview if you test there).
4. **Buttondown API key.** Buttondown > Settings > API. In the Pages project > Settings > Variables and Secrets, add a secret `BUTTONDOWN_API_KEY`.
5. **Buttondown webhook.** Buttondown > Settings > Webhooks > Create. URL `https://chartreusemedia.com/api/buttondown-webhook`. Events: `subscriber.confirmed` and `subscriber.unsubscribed`. Set a signing key, and add the same value in Pages as a secret `BUTTONDOWN_WEBHOOK_SECRET`.
6. **Redeploy** so the bindings take effect (Deployments > Retry deployment, or push a commit).
7. **Test.** Sign up with your own address, click the confirmation email, then run in the D1 console:
   `SELECT email, status, buttondown_sync FROM subscribers;`
   You should see `active` and `ok`.

Optional variable: `BUTTONDOWN_TAG`, e.g. `sunday-roundup`. Leave it unset unless your Buttondown plan includes tags. On a plan without tags, Buttondown rejects every signup with `403 feature_disabled`.

Buttondown's API allows 100 new-subscriber requests per day by default. A bigger launch day than that leaves the extra signups as `failed` in D1. Ask Buttondown to raise the limit before you email the 1,700 list.

## Checking the list

```sql
-- Signups that did not reach Buttondown. Each one retries the next time that address submits the form.
SELECT email, buttondown_error, created_at FROM subscribers WHERE buttondown_sync = 'failed';

-- Confirmed subscribers.
SELECT COUNT(*) FROM subscribers WHERE status = 'active';
```

Never email anyone with `status = 'unsubscribed'`, including from an export.

## Local development

```
npx wrangler pages dev . --d1 DB=local
```

Put local secrets in `.dev.vars` (ignored by git). `BUTTONDOWN_API_URL` overrides the Buttondown endpoint for testing against a mock.

## Not wired yet

- Paid products and free trials (card on file). Waiting on pricing.
- Product, plans and footer links (`href="#"`).
