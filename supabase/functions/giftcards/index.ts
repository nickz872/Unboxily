// Isolated Hanabaranah test backend. Test cards use synthetic references only.
const secret = Deno.env.get("GIFT_HMAC_KEY");
const admin = Deno.env.get("ADMIN_SECRET");
const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const testMode = Deno.env.get("HANABARANAH_TEST_MODE") === "true";
// Stripe TEST credentials only. A live key (sk_live_/rk_live_) disables Stripe routes.
const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
const stripeWebhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
const appBaseUrl = Deno.env.get("APP_BASE_URL");
const stripeTestKey = stripeKey && /^(sk|rk)_test_/.test(stripeKey) ? stripeKey : null;

const roles = { gt: "giftee", gf: "gifter", mv: "merchant_view", mk: "merchant_redeem" } as const;
type Prefix = keyof typeof roles;
const enc = new TextEncoder();
const tokenPattern = /^(gt|gf|mv|mk)_[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const testReference = /^test_[A-Za-z0-9_-]{1,90}$/;
const requestKey = /^[A-Za-z0-9_-]{1,128}$/;
const hmacKey = secret && secret.length >= 32
  ? crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  : null;

function newToken(prefix: Prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `${prefix}_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

async function hashToken(token: string) {
  const role = roles[token.slice(0, 2) as Prefix];
  const signature = await crypto.subtle.sign("HMAC", await hmacKey!, enc.encode(`${role}:${token}`));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Email codes are bound to the signed-in account that requested them.
async function hashCode(userId: string, code: string) {
  const signature = await crypto.subtle.sign("HMAC", await hmacKey!, enc.encode(`email_code:${userId}:${code}`));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sixDigitCode() {
  const [n] = crypto.getRandomValues(new Uint32Array(1));
  return String(100000 + (n % 900000));
}

async function authorized(provided: string, expected: string) {
  const [a, b] = await Promise.all([provided, expected].map(value =>
    crypto.subtle.digest("SHA-256", enc.encode(value)).then(bytes => new Uint8Array(bytes))));
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

const json = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { "Cache-Control": "no-store" },
});
const databaseErrors = new Set([400, 401, 403, 404, 409]);

async function database(path: string, body: object) {
  const response = await fetch(`${url}/rest/v1/${path}`, {
    method: "POST",
    headers: {
      apikey: serviceKey!,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    if (data?.code === `PT${response.status}` && databaseErrors.has(response.status)) {
      return { error: json({ error: data.message }, response.status) };
    }
    throw new Error("Hanabaranah database operation failed");
  }
  return { data };
}

// The signed-in Supabase user behind a request, or null.
async function currentUser(req: Request): Promise<{ id: string; email?: string } | null> {
  const auth = req.headers.get("authorization") ?? "";
  if (!/^Bearer [A-Za-z0-9._-]{20,4096}$/.test(auth)) return null;
  const response = await fetch(`${url}/auth/v1/user`, { headers: { apikey: serviceKey!, Authorization: auth } });
  if (!response.ok) return null;
  const user = await response.json();
  return typeof user?.id === "string" && uuidPattern.test(user.id) ? user : null;
}

// Verify a Stripe webhook signature (v1 scheme, 5-minute tolerance) over the raw body.
async function stripeSignatureValid(raw: string, header: string | null) {
  if (!header || !stripeWebhookSecret) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(stripeWebhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${raw}`))),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signatures = header.split(",").filter((kv) => kv.startsWith("v1=")).map((kv) => kv.slice(3));
  const checks = await Promise.all(signatures.map((sig) => authorized(sig, expected)));
  return checks.includes(true);
}

async function stripe(path: string, form: Record<string, string>, idempotencyKey: string) {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${stripeTestKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": idempotencyKey,
    },
    body: new URLSearchParams(form),
  });
  const data = await response.json();
  if (!response.ok || data?.livemode === true) throw new Error("Stripe test request failed");
  return data;
}

// Refund calls must tell a definite rejection apart from an unknown outcome.
type StripeOutcome = { kind: "ok"; data: any } | { kind: "rejected"; status: number } | { kind: "unknown" };
async function stripeRefundCall(form: Record<string, string>, idempotencyKey: string): Promise<StripeOutcome> {
  try {
    const response = await fetch("https://api.stripe.com/v1/refunds", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stripeTestKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": idempotencyKey,
      },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.id) return { kind: "ok", data };
    // 400/402/404: Stripe refused and created no refund. Anything else (409, 429, 5xx) is unknown.
    if ([400, 402, 404].includes(response.status)) return { kind: "rejected", status: response.status };
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };   // timeout or network error: the refund may exist
  }
}

// True when a PaymentIntent belongs to a Hanabaranah order (set at checkout).
async function isHanabaranahPayment(paymentIntent: string) {
  const response = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntent)}`, {
    headers: { Authorization: `Bearer ${stripeTestKey}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Stripe lookup failed");
  const data = await response.json();
  return typeof data?.metadata?.hanabaranah_order === "string";
}

async function handleStripeWebhook(req: Request) {
  const raw = await req.text();
  if (!await stripeSignatureValid(raw, req.headers.get("stripe-signature"))) {
    return json({ error: "Invalid signature" }, 400);
  }
  const event = JSON.parse(raw);
  if (event?.livemode !== false) return json({ error: "Live-mode events are not accepted" }, 400);
  const object = event.data?.object ?? {};
  if (event.type === "checkout.session.completed" && object.metadata?.hanabaranah_order) {
    if (object.payment_status !== "paid") return json({ received: true, status: "not_paid" });
    const result = await database("rpc/fulfill_hanabaranah_order", {
      p_event: event.id, p_session: object.id, p_payment_intent: object.payment_intent,
      p_amount: object.amount_total, p_currency: object.currency, p_livemode: false,
    });
    return result.error ?? json({ received: true, ...result.data });
  }
  // Refund lifecycle (refunds from /refund and from the Stripe dashboard). The database
  // settles once on "succeeded", releases on "failed"/"canceled", keeps the hold otherwise,
  // and ignores replays (stripe_events) and stale events (event.created).
  if (["refund.created", "refund.updated", "refund.failed"].includes(event.type)
    && object.object === "refund" && typeof object.payment_intent === "string") {
    const reservation = typeof object.metadata?.hanabaranah_reservation === "string"
      && uuidPattern.test(object.metadata.hanabaranah_reservation) ? object.metadata.hanabaranah_reservation : null;
    const result = await database("rpc/record_hanabaranah_refund_event", {
      p_event: event.id, p_event_created: event.created, p_refund: object.id,
      p_payment_intent: object.payment_intent, p_amount: object.amount, p_status: object.status,
      p_reservation: reservation, p_livemode: false,
    });
    if (result.error?.status === 409 && !reservation && !await isHanabaranahPayment(object.payment_intent)) {
      return json({ received: true, ignored: "not a Hanabaranah payment" });
    }
    // A 409 for a Hanabaranah order that is not fulfilled yet makes Stripe retry later.
    return result.error ?? json({ received: true, ...result.data });
  }
  return json({ received: true, ignored: event.type });
}

Deno.serve(async (req) => {
  if (!testMode || !hmacKey || !admin || admin.length < 32 || !url || !serviceKey) {
    return json({ error: "Test gift-card service is unavailable" }, 503);
  }
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const route = new URL(req.url).pathname.split("/").pop();
  if (route === "stripe-webhook") {
    if (!stripeTestKey || !stripeWebhookSecret) return json({ error: "Stripe test mode is not configured" }, 503);
    try {
      return await handleStripeWebhook(req);
    } catch {
      return json({ error: "Webhook could not be processed" }, 500);
    }
  }
  if (route === "issue" || route === "merchant-key" || route === "refund") {
    if (!await authorized(req.headers.get("x-admin-secret") ?? "", admin)) {
      return json({ error: "Forbidden" }, 403);
    }
  }

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "A JSON object is required" }, 400);

  try {
    if (route === "merchant-key") {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 120 || (body.network_enabled !== undefined && typeof body.network_enabled !== "boolean")) {
        return json({ error: "Invalid merchant details" }, 400);
      }
      const key = newToken("mk");
      const result = await database("merchants?select=id", {
        name, network_enabled: body.network_enabled === true, redeem_key_hash: await hashToken(key),
      });
      return result.error ?? json({ merchant_id: result.data[0].id, redeem_key: key }, 201);
    }

    if (route === "issue") {
      if (typeof body.test_reference !== "string" || !testReference.test(body.test_reference)
        || !Number.isInteger(body.amount_cents) || body.amount_cents < 1 || body.amount_cents > 200000
        || (body.merchant_id != null && (typeof body.merchant_id !== "string" || !uuidPattern.test(body.merchant_id)))) {
        return json({ error: "Invalid test card details" }, 400);
      }
      const tokens = { giftee: newToken("gt"), gifter: newToken("gf"), merchant_view: newToken("mv") };
      const result = await database("rpc/issue_test_card", {
        p_reference: body.test_reference,
        p_cents: body.amount_cents,
        p_merchant: body.merchant_id ?? null,
        p_giftee_hash: await hashToken(tokens.giftee),
        p_gifter_hash: await hashToken(tokens.gifter),
        p_view_hash: await hashToken(tokens.merchant_view),
      });
      return result.error ?? json({ ...result.data, tokens }, 201);
    }

    // ---------- Stripe test-mode checkout (signed-in buyer optional) ----------
    if (route === "checkout") {
      if (!stripeTestKey || !appBaseUrl || !URL.canParse(appBaseUrl)) {
        return json({ error: "Stripe test mode is not configured" }, 503);
      }
      const amount = body.amount_cents;
      const email = typeof body.giftee_email === "string" ? body.giftee_email.trim() : "";
      if (!Number.isInteger(amount) || amount < 1000 || amount > 100000
        || (email && (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)))) {
        return json({ error: "Amount must be $10 to $1,000 and the email valid" }, 400);
      }
      const buyer = await currentUser(req);
      const tokens = { giftee: newToken("gt"), gifter: newToken("gf"), merchant_view: newToken("mv") };
      const order = await database("hanabaranah_orders?select=id", {
        amount_cents: amount, gifter_id: buyer?.id ?? null, giftee_email: email || null,
        giftee_hash: await hashToken(tokens.giftee), gifter_hash: await hashToken(tokens.gifter),
        view_hash: await hashToken(tokens.merchant_view),
      });
      if (order.error) return order.error;
      const orderId = order.data[0].id as string;
      const back = new URL("/hanabaranah", appBaseUrl).toString();
      const session = await stripe("checkout/sessions", {
        mode: "payment",
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": String(amount),
        "line_items[0][price_data][product_data][name]": "Hanabaranah gift card (test mode)",
        success_url: `${back}?checkout=success`,
        cancel_url: `${back}?checkout=cancelled`,
        client_reference_id: orderId,
        "metadata[hanabaranah_order]": orderId,
        "payment_intent_data[metadata][hanabaranah_order]": orderId,
      }, `hanabaranah-checkout-${orderId}`);
      const attached = await database("rpc/attach_hanabaranah_session", { p_order: orderId, p_session: session.id });
      if (attached.error) return attached.error;
      // Codes are inert until the webhook confirms payment; show them to the buyer once.
      return json({ order_id: orderId, checkout_url: session.url, tokens }, 201);
    }

    // ---------- admin: refund only the unspent balance ----------
    if (route === "refund") {
      if (!stripeTestKey) return json({ error: "Stripe test mode is not configured" }, 503);
      const pi = body.payment_intent;
      const requestKey = body.request_key;
      if (typeof pi !== "string" || !/^pi_[A-Za-z0-9_]{1,200}$/.test(pi)
        || typeof requestKey !== "string" || !/^[A-Za-z0-9_:-]{1,160}$/.test(requestKey)
        || (body.amount_cents !== undefined && (!Number.isInteger(body.amount_cents) || body.amount_cents < 1))) {
        return json({ error: "Invalid refund request: payment_intent and request_key are required" }, 400);
      }
      // 1. Reserve the refundable amount under the card lock. Retries with the same request_key reuse it.
      const reserved = await database("rpc/reserve_hanabaranah_refund", {
        p_payment_intent: pi, p_requested: body.amount_cents ?? null, p_request_key: requestKey,
      });
      if (reserved.error) return reserved.error;
      const r = reserved.data;
      if (r.state !== "reserved") return json({ reservation_id: r.reservation_id, state: r.state, amount_cents: r.amount_cents });

      // 2. Ask Stripe. The reservation id is the idempotency key, so a retry never refunds twice.
      const outcome = await stripeRefundCall({
        payment_intent: pi, amount: String(r.amount_cents),
        "metadata[hanabaranah_card]": r.card_id, "metadata[hanabaranah_reservation]": r.reservation_id,
      }, `hanabaranah-refund-${r.reservation_id}`);

      if (outcome.kind === "ok") {
        const attached = await database("rpc/attach_hanabaranah_refund", { p_reservation: r.reservation_id, p_refund: outcome.data.id });
        if (attached.error) return attached.error;
        // 3a. The hold settles or releases when the signed refund webhook reports the outcome.
        return json({ reservation_id: r.reservation_id, refund_id: outcome.data.id, amount_cents: r.amount_cents,
          capped: r.capped === true, state: "reserved", stripe_status: outcome.data.status }, 202);
      }
      if (outcome.kind === "rejected") {
        // 3b. Stripe definitely created no refund: give the money back to the card.
        const released = await database("rpc/release_hanabaranah_refund", { p_reservation: r.reservation_id });
        if (released.error) return released.error;
        return json({ error: "Stripe rejected the refund", reservation_id: r.reservation_id, state: "released" }, 409);
      }
      // 3c. Unknown outcome: keep the hold. Retry with the same request_key, or wait for the webhook.
      return json({ error: "Refund outcome unknown; the amount stays reserved. Retry with the same request_key.",
        reservation_id: r.reservation_id, state: "reserved" }, 502);
    }

    // ---------- sandbox merchant onboarding (signed-in user) ----------
    if (route === "join-start" || route === "join-confirm" || route === "join-accept" || route === "join-verify") {
      const user = await currentUser(req);
      if (!user) return json({ error: "Sign in to join the network" }, 401);
      const memberId = body.member_id;
      if (route !== "join-start" && (typeof memberId !== "string" || !uuidPattern.test(memberId))) {
        return json({ error: "Invalid membership" }, 400);
      }

      if (route === "join-start") {
        const name = typeof body.business_name === "string" ? body.business_name.trim() : "";
        if (!name || name.length > 120) return json({ error: "Add your business name" }, 400);
        const code = sixDigitCode();
        // Start with an unusable placeholder key; the real key is issued after verification.
        const placeholder = await hashToken(newToken("mk"));
        const started = await database("rpc/start_member_onboarding", {
          p_user: user.id, p_business_name: name, p_placeholder_key_hash: placeholder,
          p_code_hash: await hashCode(user.id, code),
        });
        if (started.error) return started.error;
        // Sandbox: no email provider yet, so the code is returned in test mode only.
        return json({ ...started.data, email: user.email ?? null, sandbox_code: code });
      }

      if (route === "join-confirm") {
        if (typeof body.code !== "string" || !/^[0-9]{6}$/.test(body.code)) return json({ error: "Enter the 6-digit code" }, 400);
        const result = await database("rpc/confirm_member_email", {
          p_user: user.id, p_member: memberId, p_code_hash: await hashCode(user.id, body.code),
        });
        return result.error ?? json(result.data);
      }

      if (route === "join-accept") {
        if (typeof body.version !== "string" || body.version.length > 40) return json({ error: "Invalid terms version" }, 400);
        const result = await database("rpc/accept_member_terms", { p_user: user.id, p_member: memberId, p_version: body.version });
        return result.error ?? json(result.data);
      }

      // join-verify: identity and payout check from a TEST fixture ("test_verified" or "test_rejected").
      const fixture = body.identity_fixture;
      if ((fixture !== "test_verified" && fixture !== "test_rejected")
        || typeof body.payout_last4 !== "string" || !/^[0-9]{4}$/.test(body.payout_last4)) {
        return json({ error: "Use a test identity fixture and a 4-digit payout account ending" }, 400);
      }
      const key = newToken("mk");
      const result = await database("rpc/record_member_verification", {
        p_user: user.id, p_member: memberId, p_outcome: fixture === "test_verified" ? "verified" : "rejected",
        p_identity_ref: `test_${crypto.randomUUID().replaceAll("-", "")}`, p_payout_last4: body.payout_last4,
        p_livemode: false, p_redeem_key_hash: await hashToken(key),
      });
      if (result.error) return result.error;
      return json(result.data.key_issued ? { ...result.data, redeem_key: key } : result.data);
    }

    if (route !== "view" && route !== "redeem") return json({ error: "Unknown route" }, 404);
    const token = body.token;
    if (typeof token !== "string" || !tokenPattern.test(token) || token.startsWith("mk_")) {
      return json({ error: "Invalid card token" }, 400);
    }

    if (route === "view") {
      const result = await database("rpc/view_card", { p_token_hash: await hashToken(token) });
      return result.error ?? (result.data?.test_mode ? json(result.data) : json({ error: "Test card not found" }, 404));
    }

    const key = req.headers.get("x-merchant-key") ?? "";
    if (!token.startsWith("gt_")) return json({ error: "A recipient token is required" }, 400);
    if (!key.startsWith("mk_") || !tokenPattern.test(key)) return json({ error: "Merchant key required" }, 401);
    if (!Number.isInteger(body.amount_cents) || body.amount_cents < 1 || body.amount_cents > 200000
      || typeof body.idempotency_key !== "string" || !requestKey.test(body.idempotency_key)) {
      return json({ error: "Invalid redemption amount or request key" }, 400);
    }
    const result = await database("rpc/redeem_test_card", {
      p_token_hash: await hashToken(token),
      p_merchant_key_hash: await hashToken(key),
      p_amount: body.amount_cents,
      p_idem: body.idempotency_key,
    });
    return result.error ?? json(result.data);
  } catch {
    return json({ error: "Test gift-card service could not complete the request" }, 502);
  }
});
