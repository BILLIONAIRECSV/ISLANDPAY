# Island Pay

Island Pay credits checkout running on Netlify (static frontend in `public/`, Netlify Functions,
Netlify Identity for customer accounts, Netlify Database for the ledger, Resend for email).

## Payments: NOWPayments
NOWPayments is the only payment provider. Customers pay a hosted NOWPayments invoice in the
cryptocurrency of their choice.

Flow:
1. `POST /api/deposits` validates the amount, calculates the 8.88% Island Pay fee / 91.12% credit
   split server-side, records a deposit and creates a NOWPayments invoice (`POST /v1/invoice`)
   with `order_id` = deposit id and a per-invoice IPN callback URL.
2. NOWPayments calls `POST /api/webhooks/nowpayments` (IPN). The `x-nowpayments-sig` HMAC-SHA512
   signature is verified with the IPN secret; the payment is then re-fetched from
   `GET /v1/payment/{payment_id}` and only that authoritative record is used.
3. Credits are added only when the payment status is `finished` and its invoice, order id, amount
   and currency match the deposit. Mismatches are held for review.

Duplicate protection: an idempotency key per checkout attempt, one invoice per deposit, IPN
de-duplication on `payment_id:status`, and a row lock + status check so a deposit is credited once.

### Configuration (Netlify environment variables)
- `NOWPAYMENTS_API_KEY` — server-side only.
- `NOWPAYMENTS_IPN_SECRET` — server-side only; must match the IPN secret in the NOWPayments dashboard.
- `NOWPAYMENTS_ENV` — optional, `sandbox` to use the NOWPayments sandbox (default: production).
- `SITE_URL` — optional public base URL used for IPN and redirect URLs (defaults to the Netlify site URL).
- `RESEND_API_KEY`, `EMAIL_FROM`, `ADMIN_EMAIL` — transactional email.
- `DEPOSIT_CURRENCY`, `MIN_DEPOSIT_MINOR`, `MAX_DEPOSIT_MINOR`, `ALERT_THRESHOLD_MINOR` — optional limits.

In the NOWPayments dashboard, set a payout wallet and generate the IPN secret. The IPN URL is sent
with every invoice, so no dashboard URL setting is required.

## Financial model
All values are integer minor units (e.g. USD cents). Island Pay fee: 888 basis points (8.88%,
half-up rounding); customer credits: the remainder (91.12%). Fee + credits always equal the
payment amount. Ledger and audit tables are append-only.
