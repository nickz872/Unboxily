# Hanabaranah Gifts

Free holiday cards plus gift cards that can be cashed out at any member of the Hanabaranah Network of Merchants.

- Prototype: `public/hanabaranah/index.html`, open it at `/hanabaranah`. Payments, emails, identity checks and the ledger are simulated in the browser. Use sample data for the demo.
- Database (first draft): `supabase/schema/hanabaranah_giftcards.sql`. Written for single-shop cards; the network version (members, payouts, terms, email codes) is specified in the workflow and database blueprint and still needs to be written as SQL. When it is, reuse the existing `stripe_events` table instead of adding `webhook_events`.
- Server function (first draft): `supabase/functions/giftcards/index.ts`. It targets the Supabase Edge runtime, which uses Deno and its own type checker.

Use an isolated test project for the SQL and function drafts. The browser prototype runs independently of those drafts.
- Blueprint: https://claude.ai/artifact/DhnfLbMC8wFRUTkWioefv4

## Change of direction from README section 6

The original Unboxily plan says not to sell stored value or hold merchant funds before agreements, processor approval and legal review. Hanabaranah cards are stored value cashable across unaffiliated merchants, which is likely regulated money transmission. Before taking real money: a licensed payments partner (or licences), processor approval, real merchant terms, and a payments lawyer's review.
