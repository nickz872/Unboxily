# Hanabaranah Gifts

Hanabaranah offers free holiday cards and designs for gift cards redeemable across its merchant network.

- The browser prototype opens at `/hanabaranah`. It simulates payments, emails, identity checks, and the ledger. Use sample data.
- The test backend uses Supabase schema scripts and the Deno Edge Function at `supabase/functions/giftcards/index.ts`.
- The [workflow and database blueprint](https://claude.ai/artifact/DhnfLbMC8wFRUTkWioefv4) also covers merchant onboarding and payouts.

## Test network redemption

1. Link a dedicated test Supabase project and apply the migrations in `supabase/migrations/` via `supabase db push`. If it already ran the original schema scripts, reconcile the migration history first. The consumer studio tables, including `stripe_events`, install before the gift-card schema.
2. Set `HANABARANAH_TEST_MODE=true` on the Edge Function. Set independent high-entropy values for `GIFT_HMAC_KEY` and `ADMIN_SECRET` in Supabase secret storage. The hosted function uses Supabase's server credentials internally. For this test function, configure the gateway to allow capability-based requests and deploy with JWT verification disabled. The function checks the admin or merchant credentials itself. Keep this setup isolated from the production project.
3. Use a Vercel project with staging-only settings. For its Preview environment, set `HANABARANAH_TEST_FUNCTION_URL` to the full HTTPS `/functions/v1/giftcards` URL for that test project. Use `POST /api/hanabaranah/giftcards/view` or `POST /api/hanabaranah/giftcards/redeem` from the preview. Admin actions go directly to the Edge Function and require `x-admin-secret`.
4. For `POST /giftcards/merchant-key`, provide a merchant `name` and set `network_enabled` to `true` for each participating merchant. For `POST /giftcards/issue`, provide `amount_cents` and a unique `test_reference` beginning with `test_`. Omit `merchant_id` for a network card. Supply it to issue a test card limited to that merchant.
5. Pass `token`, `amount_cents`, and `idempotency_key` to redemption, with the merchant's credential in `x-merchant-key`. A replay with the same merchant, card, amount, and request key returns the original receipt. A changed payload with the same merchant and key returns a conflict. Keep credentials and card tokens out of logs and source control.

A network redemption adjusts the card balance and adds an append-only ledger entry for the redeeming merchant. These are test credits. Merchant verification, payouts, and Stripe-funded issuance are future work. When adding Stripe events, reuse the existing `stripe_events` table.

The private local demo at `/hanabaranah/test` uses one test card and two network-enabled merchants. For this demo, use the loopback Edge Function URL and set `HANABARANAH_LOCAL_DEMO_ORIGIN` to the exact browser origin. Set `HANABARANAH_LOCAL_DEMO` to a server-only JSON fixture with `gifter`, `recipient`, and a `merchants` array of two objects with `id`, `name`, and `key`. The demo can read the last 20 redemptions with the gifter token. The demo page and fixture endpoint are disabled on Vercel.

The local integration test in `supabase/tests/hanabaranah-network.mjs` expects Next.js on loopback port 3128, the Edge Function on 3129, and PostgREST on 54333. Set `HANABARANAH_TEST_ADMIN_SECRET` and `HANABARANAH_TEST_DB_KEY` for the disposable database and run the file with Node.

## Sandbox onboarding and Stripe test mode

Migrations `20261210020000_hanabaranah_merchant_onboarding.sql` and `20261210020100_hanabaranah_stripe_test_mode.sql` add these workflows. Real identity checks, email delivery, payments and payouts stay disabled.

- **Merchant onboarding** (Edge Function routes `join-start`, `join-confirm`, `join-accept`, `join-verify`, signed-in Supabase user required, also reachable at `/api/hanabaranah/giftcards/<route>` on previews):
  1. `join-start {business_name}` creates a self-service merchant, not yet in the network, with the user as owner, and issues a 6-digit code (10 minutes, at most 5 per hour). There is no email provider yet, so test mode returns the code as `sandbox_code`.
  2. `join-confirm {member_id, code}`: five wrong tries lock the code.
  3. `join-accept {member_id, version}` accepts only the terms version currently in effect (seeded `sample-v1`, sample text).
  4. `join-verify {member_id, identity_fixture: "test_verified" | "test_rejected", payout_last4}` records a test-mode result. Live results are refused. A verified owner gets the merchant's `mk_` key once and the merchant joins the network.
- **Server-side rules on every cash-out** (ledger trigger): a self-service merchant must have a verified owner who accepted the current terms. Cardholders cannot cash out at a merchant they own or belong to, matched by account id or by email. Each cash-out queues a `simulated` payout row; no money moves.
- **Stripe test-mode issuance:** `checkout {amount_cents (1000-100000), giftee_email?}` stores code hashes on a pending `hanabaranah_orders` row, creates a test Checkout Session, and returns the codes once. They stay inert until payment. The signed `checkout.session.completed` webhook (`stripe-webhook` route) issues the card through `fulfill_hanabaranah_order`. `stripe_events` makes a replayed event, or a second event for the same session, issue nothing new. Live keys, sessions and events are refused.
- **Refunds:** admin `refund {payment_intent, amount_cents?}` caps the Stripe refund at the unspent balance (`hanabaranah_refund_quote`). The signed `refund.created` webhook applies it once. A refund larger than the unspent balance, including one made in the Stripe dashboard, is not applied; it is logged to `audit_log` as `refund_exceeds_unspent`.
- Edge Function secrets: `GIFT_HMAC_KEY`, `ADMIN_SECRET`, `HANABARANAH_TEST_MODE=true`, `STRIPE_SECRET_KEY` (must be `sk_test_`/`rk_test_`), `STRIPE_WEBHOOK_SECRET`, `APP_BASE_URL`. Point the Stripe test webhook at `<project>/functions/v1/giftcards/stripe-webhook` for `checkout.session.completed` and `refund.created`.
- Regression: `supabase/tests/hanabaranah-onboarding-stripe.sql` (psql, disposable migrated database, rolls back).

## Before taking real money

Hanabaranah's proposed cards hold value redeemable across unaffiliated merchants. Work with a licensed payments partner and obtain processor approval, merchant terms, and legal review before enabling funded issuance or payouts.

## Staging limits

- Only synthetic card references and merchant keys provisioned by the test administrator are used. The prototype still simulates the onboarding UI. The membership, email verification, terms, payout, dispute, notification, and audit tables reserve storage for those workflows. Email delivery, identity verification, and automated payouts are pending.
- Self cash-out is blocked by matching known cardholder Auth IDs against merchant ownership or membership. An unclaimed bearer card has no verified recipient identity. Claimed identity and merchant verification are required before enabling funded issuance.
- The synthetic refund RPC debits only the remaining balance and records one immutable receipt. A refund never claws back a redemption. It uses `stripe_events` for event idempotency and rejects live-mode payloads. It is service-role only and does not initiate a Stripe refund or consume a Stripe refund webhook.
- The schema regression in `supabase/tests/hanabaranah-staging.sql` runs through `psql` with error stopping enabled on a disposable, migrated database and rolls back its fixtures.
