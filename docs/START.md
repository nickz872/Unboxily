# Start Unboxily locally

The repository name is Unboxily; README.md preserves the original Unboxly blueprint.

## First milestone
A React/Next.js TypeScript mobile-first customization studio, three themes, color controls, message, occasion, sender, recipient, reset, sample nonredeemable reward and animated preview. All state lives in memory. No real orders, accounts, secret keys, publishing, tracking or merchant claims.

## Run and verify
Install a supported Node.js version (20.9+; prefer supported LTS).
Run `npm install` to resolve current stable dependencies; review advisories, pin exact versions and commit the generated package-lock.json before deployment. Then `npm run typecheck`, `npm run build`, and `npm run dev`. Visit localhost:3000. The initial source commit has not been built in CI.

## Next milestones
1. Test desktop/mobile, keyboard controls, reduced motion and long messages.
2. Provision a dedicated staging Supabase project and implement migrations plus RLS and tenant tests.
3. Implement authenticated drafts and private media.
4. Add Stripe test checkout and verified idempotent webhook before publishing paid gifts.
5. Implement private reveal URLs and QR, revocation, expiry, abuse reporting and deletion.
6. Pilot merchant promotional offers, scoped credentials, and atomic single-use redemption; no real stored value before agreements and approval.

Never copy actual secrets into this public repository. Use deployment environment variables and keep merchant/provider credentials server-side. Brand and prices are provisional.
