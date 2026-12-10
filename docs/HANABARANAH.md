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

## Before taking real money

Hanabaranah's proposed cards hold value redeemable across unaffiliated merchants. Work with a licensed payments partner and obtain processor approval, merchant terms, and legal review before enabling funded issuance or payouts.

## Staging limits

- Only synthetic card references and merchant keys provisioned by the test administrator are used. The prototype still simulates the onboarding UI. The membership, email verification, terms, payout, dispute, notification, and audit tables reserve storage for those workflows. Email delivery, identity verification, and automated payouts are pending.
- Self cash-out is blocked by matching known cardholder Auth IDs against merchant ownership or membership. An unclaimed bearer card has no verified recipient identity. Claimed identity and merchant verification are required before enabling funded issuance.
- The synthetic refund RPC debits only the remaining balance and records one immutable receipt. A refund never claws back a redemption. It uses `stripe_events` for event idempotency and rejects live-mode payloads. It is service-role only and does not initiate a Stripe refund or consume a Stripe refund webhook.
- The schema regression in `supabase/tests/hanabaranah-staging.sql` runs through `psql` with error stopping enabled on a disposable, migrated database and rolls back its fixtures.
