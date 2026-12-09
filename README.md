# Unboxly — SaaS product and engineering blueprint

**Don't just send a message. Send a moment.**  
Version 0.1 • December 8, 2026 • Proposed design, not deployed software

## 1. Product thesis
Unboxly solves the problem of sending a meaningful, last-minute personal gift remotely. A mobile-first studio lets customers build an interactive box, preview it, pay to publish, and send a private link or QR code. The recipient unwraps the box in a browser without an account. Optional merchant rewards make the experience useful beyond the greeting itself.

Initial audiences: long-distance friends and couples, birthday shoppers, last-minute holiday shoppers; later, small businesses and employee recognition teams. Differentiate on a delightful mobile unboxing experience, not on the number of design tools. The name is provisional; verify trademark and domain availability before launch.

## 2. Scope and commercial model
| Tier | Proposed price (USD) | Deliverable |
|---|---:|---|
| Preview | Free | Build and preview without a published link |
| Basic | $4.99 | Box, message, standard themes, link and QR |
| Premium | $9.99 | Photos, premium themes, additional reveals |
| Deluxe | $14.99 | Multiple reveals and scheduled opening |
| Merchant pilot | Negotiated | Merchant-funded single-use offer in eligible gifts |
| Merchant Pro (later) | $29/month hypothesis | Branding, analytics, API access |

Prices are test hypotheses. Merchant discount offers are optional and can be funded by the merchant; no commission on free coupons unless contracted. Paid gift cards or other purchased rewards are a separate charge from the digital design; revenue is the design fee plus any agreed merchant margin or service fee, not the reward face value. No guaranteed sales or partners. At 300 orders/month and a $9.99 average design fee, gross design revenue is $2,997 before fees, refunds, marketing, taxes and operating costs.

## 3. User experience
- Landing: interactive sample, occasions, prices, clear CTA.
- Studio: choose theme, colors, ribbon, message, recipient display name, up to 3 photos for Premium; accessible preview and reset/undo. Save draft after email sign-in; allow local anonymous preview before signup.
- Checkout: calculate SKU and price on server, show reward terms and fees separately, confirm email and payment.
- Dashboard: draft, paid, published and revoked gifts; copy link, QR, delivery schedule and delete options. Do not imply an open is verified recipient identity.
- Recipient: mobile-first box animation, reduced-motion alternative, reveal card/photos, optional claim button, discreet create-your-own CTA. No required signup for ordinary gifts. Optional access PIN or verified recipient email for high-value gifts.
- Merchant portal (phase 2): apply, verify business, manage offers, inventory, API credentials and redemption history.
- Admin: suspend merchant/offers, moderate abuse reports, handle refunds, investigate issuance failures, inspect audit events without exposing secret codes.

## 4. Proposed architecture
React + TypeScript using Next.js on Vercel; CSS animations (no expensive rendering/AI dependency); Supabase Auth, PostgreSQL and private Storage; Stripe Checkout for digital design fees; server routes or Supabase Edge Functions for privileged operations. Keep integrations behind adapters. Choose Next.js as a proposed React framework to combine front end and server routes. No live infrastructure or keys provisioned in this blueprint.

```
Customer browser --> React studio --> authenticated API --> Supabase (RLS)
                       |                 |              --> private media
                       |                 --> Stripe Checkout
                       |                       |
Recipient browser --> reveal API <-- signed Stripe webhook
                       |                 |
                       --> claim API --> reward adapter --> merchant/provider
                                              |
Merchant portal/API --> scoped merchant auth --> offers / redemption ledger
```

Routes: `/`, `/studio`, `/studio/[id]`, `/checkout`, `/dashboard`, `/g/[token]`, `/merchant`, `/merchant/offers`, `/merchant/developers`, `/admin`. Publish and claim use server validation, not browser-controlled status. QR contains the same private URL, not a voucher secret. A gift link is a bearer capability and may be forwarded; disclose that. Avoid third-party trackers on reveal pages.

## 5. Data model (logical; migrations to be implemented)
| Entity | Key fields / constraints |
|---|---|
| profiles | auth user UUID, display_name, timestamps |
| gifts | UUID, owner_id, theme_id, recipient_name, message, customization JSON, status, scheduled_at UTC, token_digest unique, published_at, revoked_at |
| gift_media | gift_id, private object path, content type, bytes, position |
| themes | SKU, accessible styling configuration, active, tier |
| orders | gift_id, owner_id, SKU, integer cents, currency, unique payment reference, state |
| merchants | UUID, business name, verification status, settlement mode |
| merchant_members | merchant_id, user_id, role, unique membership |
| offers | merchant_id, title, terms, type, availability, currency, value_cents if relevant, starts/ends, stock, state |
| gift_rewards | gift_id, offer_id, state, provider_reference, encrypted redemption payload if necessary; unique issuance per purchased reward |
| redemptions | reward_id unique for single-use, merchant_id, status, reference, timestamps |
| merchant_api_keys | merchant_id, public key identifier, secret digest, scopes, environment, expires_at, revoked_at, last_used_at |
| webhook_events | provider + event_id unique, processing state, timestamps |
| audit_events | actor, action, entity, request_id, time; never raw tokens or codes |
| outbox_jobs | unique operation key, type, state, attempt count, next retry |

RLS on exposed tables; owner predicates for gifts and media, membership checks for merchant records, admin roles assigned server-side. Orders, reward issuance, credentials and payment events are server-managed. Public reveal uses a narrow server projection; never allow anonymous table-wide reads. Private media, short-lived signed URLs, media MIME/size validation, image metadata removal where practical. Retention proposal: abandoned drafts 30 days, published gifts 12 months with clearly disclosed expiry and an extension option; financial records retained as required. Do not allow deletion to erase required financial records.

## 6. Merchant ecosystem and API
Launch with invited businesses offering fixed, clearly described promotional codes (e.g. a free coffee or 20% off). Merchants can use a portal without writing code. First pilot can manually confirm redemptions or use pre-issued single-use codes. Do not sell stored value, take custody of merchant funds, or promise gift card inventory until commercial agreements, processor approval, consumer protection/tax review, refund and settlement processes are in place. Later integrate approved gift-card providers or merchant APIs, and evaluate Stripe Connect only if suitable and approved. No real brand partnerships assumed.

Example: a $9.99 personalized birthday box can include an opt-in local cafe's complimentary coffee coupon, with location, expiry and exclusions shown before purchase. For paid rewards, design and face value must be disclosed separately.

### API v1 (proposed contract)
Base path `/api/v1/merchant`. TLS only. JSON responses; request ID on every response. Use `Authorization: Bearer <merchant-key>` with scoped, separate sandbox and production credentials. `Idempotency-Key` required for operations that change inventory or redemption. Store the request hash and replay response for the same operation; reject changed payloads with the same key. Return 400 invalid, 401 bad key, 403 insufficient scope, 404 unknown/not owned, 409 conflict, 429 rate limited, and 503 temporarily unavailable. Initial rate limit hypothesis 60 requests/min/key, adjusted for pilot needs.

| Method / path | Scope | Purpose |
|---|---|---|
| GET /offers | offers:read | List own offers |
| POST /offers | offers:write | Create pending offer for approval |
| PATCH /offers/{id} | offers:write | Edit/pause own offer; existing claims honored per terms |
| GET /redemptions | redemptions:read | Own redemption history |
| POST /redemptions/verify | redemptions:read | Check a claim code without consuming it |
| POST /redemptions/consume | redemptions:write | Atomically consume a valid single-use code |

Example offer creation (sandbox; no real token):
```http
POST /api/v1/merchant/offers
Authorization: Bearer ubx_test_EXAMPLE_NOT_A_REAL_KEY
Idempotency-Key: example-offer-001
Content-Type: application/json

{"title":"Complimentary coffee","type":"coupon","stock":100,"terms":"One per recipient at participating location; expires 2027-01-31","expires_at":"2027-02-01T05:00:00Z"}
```
Response `201` with offer ID, pending approval state and sanitized terms. Merchant cannot choose another merchant ID. The server derives tenant identity from the authenticated credential. Public catalog returns approved offers only, never credentials or claim codes.

### Credentials and callbacks
- Merchant keys: generate server-side with at least 256 random bits, show once, store only digest (or keyed HMAC), identifiable prefix, scopes, expiry and revocation. Portal supports rotation, revocation and last-used audit. Require MFA for sensitive admin/credential operations where supported.
- Provider credentials: obtain only through authorized accounts; store in server secret manager, encrypt tenant-specific secrets with managed keys if needed. Never place real keys in GitHub, frontend, public links or logs.
- Outbound merchant webhooks: `reward.issued`, `reward.redeemed`, `reward.cancelled`; signed HMAC over timestamp and raw payload, replay window, event ID, retry with backoff, dead-letter handling, HTTPS endpoint validation/SSRF protection. Minimal data; no personal messages or secret claim code in webhook.
- Provider integration interface: `listOffers`, `reserve`, `issue`, `getStatus`, `cancel` as supported. If a provider lacks idempotency, reconcile ambiguous requests before retrying to avoid duplicate charges.

## 7. Payment and reward lifecycle
Gift: `draft -> checkout_pending -> paid -> published -> revoked/expired`. Order: `pending -> paid -> refunded/disputed` (also failed or canceled). Reward: `reserved -> issuing -> issued -> redeemed` or `expired/canceled/failed`; unresolved issuance requires reconciliation. Reserve stock atomically before promising availability, expire unpaid reservations, and reconcile concurrent claims with conditional updates or transactions. Never issue rewards from a redirect URL or client assertion.

1. Server validates tier, currency, availability and price. Create order and checkout session with idempotency key.
2. Verified Stripe webhook records event exactly once, confirms correct order, amount, currency and final payment state. Acknowledge after durable recording; outbox processes fulfillment.
3. Publish digital gift only after verified payment and required validation. For paid rewards, coordinate issuance with provider and show pending state; do not silently substitute. Send notification only once; scheduled time gates server-side reveal.
4. Recipient uses secure claim flow; atomic redemption prevents double use. Merchant sees only necessary claim data. For valuable rewards, require verified recipient identity before exposing claim code.
5. Refunds: revoke unused link/reward where permitted, handle irreversible redeemed rewards and chargebacks per disclosed terms and merchant agreements; human support for mismatches. Never promise automatic reversal of external rewards.

## 8. Environment variables (names only)
```dotenv
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=
SUPABASE_SECRET_KEY=
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
APP_BASE_URL=
MERCHANT_KEY_PEPPER=
REWARD_ENCRYPTION_KEY_REFERENCE=
# Optional phase 2/3 provider variables
REWARD_PROVIDER_API_KEY=
MERCHANT_WEBHOOK_SIGNING_KEY_REFERENCE=
```
Frontend may receive only the Supabase publishable key and public URL, with RLS enforced. Use distinct dev/staging/prod credentials, `.env.example` only in source control, `.env*` ignored except example. Use a managed encryption key service for sensitive payloads. Never use raw secrets as placeholders. Enforce CSP, secure cookies, CSRF protection where applicable, output escaping, rate limits and logging redaction; prohibit arbitrary user HTML/scripts. Generate gift tokens with cryptographically secure randomness (at least 128 bits), store digests, use noindex and no-referrer, allow revocation. Optional PIN hashed with password KDF plus brute-force throttling.

## 9. Delivery plan and acceptance criteria
**Phase 1 — consumer MVP:** responsive studio, three themes, message, preview animation, auth, private media, payment test mode, verified webhook, paid gift publishing, recipient route, QR and dashboard. Start with one paid tier if needed. No merchant payments or real rewards required. Acceptance: a mobile user creates, pays in sandbox, receives a working link; unauthorized users cannot edit or read drafts; unpaid gift is not public; repeated webhook does not duplicate fulfillment; reduced motion and keyboard interaction work.

**Phase 2 — invited merchant pilot:** manual onboarding, portal, approved free offers, stock and redemption, scoped API keys, sandbox docs, audit and merchant support. Acceptance: cross-tenant access denied, duplicate claims rejected, revoked keys fail, inventory never negative, merchant can honor a valid reward.

**Phase 3 — commercial marketplace:** approved paid-reward provider, merchant onboarding/settlement, verified legal/processor requirements, reconciliation, chargebacks, fraud controls, support SLA and monitoring. Acceptance: successful payment-to-issuance-to-redemption test, timeout reconciliation, refund and dispute drills; commercial approval before live sales.

Suggested repo: `unboxly` with README, `app/`, `components/`, `lib/`, `supabase/migrations/`, `tests/`, `docs/merchant-api.md`, `.env.example`, `.gitignore`. Commit lockfile when implementation begins. CI: lint, typecheck, unit tests, build, RLS/tenant tests, payment webhook fixtures and mobile end-to-end checks. Deploy preview and staging before production; configure backups, alerting, secret scans and incident response. No code or production readiness claimed by this document.

## 10. Validation and open decisions
Track preview-to-checkout conversion, completed purchases, cost per acquisition, refund rate, recipient opens (approximate), recipient-to-creator conversion, reward claim success, support burden and contribution margin. Test three occasions and price points with a small audience; do not scale ads until contribution margin is positive. Initial merchant recruitment target: three independent businesses, one offer each; proposed, not commitments.

Confirm final brand, target launch country, pricing, retention policy, processor account, refund terms, and first merchant categories before production. This blueprint assumes a US-first pilot, React/Next.js, free promotional rewards before paid gift cards, and no stored-value wallet.

References for implementation: https://supabase.com/docs/guides/getting-started/api-keys ; https://supabase.com/docs/guides/database/postgres/row-level-security ; https://docs.stripe.com/checkout ; https://docs.stripe.com/webhooks ; https://docs.stripe.com/connect . Verify current requirements before implementation.
