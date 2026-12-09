# Start Unboxily locally

Install a supported Node.js version (20.9+), then run `npm ci`, `npm run typecheck`, and `npm run build`. Run `npm run dev` and open localhost:3000 to use the studio and preview a gift.

## Test a paid gift in staging

1. Use a dedicated staging Supabase project with email sign-in. On a fresh database, apply `supabase/schema/consumer_mvp_security.sql`, `supabase/schema/atomic_payment_fulfillment.sql`, `supabase/schema/paid_gift_links.sql`, `supabase/schema/my_gifts.sql`, `supabase/schema/production_payments.sql`, and `supabase/schema/draft_deletion.sql` in that order. On an existing staging database, apply the scripts that are still pending.
2. Configure `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` before building. Set `SUPABASE_SECRET_KEY` and `STRIPE_SECRET_KEY` in server-side secret storage. Use a restricted Stripe sandbox key with Checkout Session read and write permissions. Set `STRIPE_BASIC_PRICE_ID` to your sandbox’s one-time 4.99 USD Price and configure Stripe Tax for your sandbox.
3. Set `APP_BASE_URL` to the HTTPS origin where the studio and recipient page run. The recipient must be able to reach that origin. Set `GIFT_LINK_SECRET` to a stable 32-byte hex secret generated with `openssl rand -hex 32`. Keep the same secret across instances and deployments so owners can retrieve links they already published.
4. Register `/api/stripe/webhook` with Stripe for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `charge.refunded`, and `charge.dispute.created`. Set the endpoint signing secret as `STRIPE_WEBHOOK_SECRET`.
5. Sign in, save a gift, and complete sandbox checkout in the same tab. Refresh the saved gifts list once Stripe has delivered the webhook. Use **Get gift link**, then open the link without a sender session. Confirm the message and wrapping match the saved gift.

Verify that sign-in survives a reload and sign-out clears the browser session. Check that an owner can reopen, update, or delete a draft before checkout and revoke the link after publishing. Confirm that the revoked link returns 404 and that another account can’t edit, check out, publish, or revoke the gift. Verify that an unpaid order can’t publish a link, and that Stripe webhook replay leaves one paid order. Check a taxable sandbox checkout with a total above 4.99 USD to confirm that fulfillment uses the pre-tax subtotal. Set `STRIPE_MODE=sandbox` for staging.

## Prepare the live release

- Use a separate Supabase project for live accounts and gifts. Apply the schema scripts above and configure a verified email sender for Supabase Auth. Test registration, email confirmation, and recovery with a real inbox in staging first.
- To enable password recovery, edit Supabase’s **Reset password** email template to show the code `{{ .Token }}` and instruct the recipient to enter it in Unboxily. Set `NEXT_PUBLIC_PASSWORD_RECOVERY_ENABLED=true` for deployments whose email template is configured. The app verifies the recovery code before accepting a new password.
- Use an HTTPS app origin reachable by the intended recipients and Stripe. Configure the production Supabase variables, a stable `GIFT_LINK_SECRET`, a restricted live Stripe key, the live webhook signing secret, and a one-time USD 4.99 Stripe Price in `STRIPE_BASIC_PRICE_ID`. Verify Stripe Tax settings and applicable registrations before enabling live checkout. The webhook uses Checkout Sessions read access and may read the Charge for a dispute.
- Set `STRIPE_MODE=live` in the production deployment when its payment environment is ready. Register the same webhook events listed above and verify delivery. Set `STRIPE_LIVE_CHECKOUT_ENABLED=true` when you are ready to accept payment. Turning this switch off pauses new checkouts while webhooks and existing gift links remain available.
- Confirm support contact, refund terms, and privacy notice before opening sales. A full refund or dispute blocks the recipient link. Review resolved disputes with your Stripe and support records before restoring access. Partial refunds leave access active.
