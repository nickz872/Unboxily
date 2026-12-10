// TEST MODE ONLY. Local end-to-end check of the giftcards Edge Function's refund flow.
// Runs the real function code in Node with:
//   - Deno.env / Deno.serve shimmed,
//   - PostgREST calls answered by a DISPOSABLE local Postgres via psql (as service_role),
//   - Stripe replaced by an in-process MOCK (no network, no real Stripe account).
// Usage: PSQL_ARGS="-h /tmp -p 5544 -U postgres -d hana" node supabase/tests/hanabaranah-refund-edge-mock.mjs
// Needs Node 22.13+ (node:module stripTypeScriptTypes) and psql.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const psqlArgs = (process.env.PSQL_ARGS ?? "-h /tmp -p 5544 -U postgres -d hana").split(" ");
const env = {
  GIFT_HMAC_KEY: "local-test-hmac-key-0123456789abcdef", ADMIN_SECRET: "local-test-admin-secret-0123456789abcdef",
  SUPABASE_URL: "http://db.local", SUPABASE_SERVICE_ROLE_KEY: "local-service-key", HANABARANAH_TEST_MODE: "true",
  STRIPE_SECRET_KEY: "sk_test_mock", STRIPE_WEBHOOK_SECRET: "whsec_mock", APP_BASE_URL: "https://preview.local",
};

// ---------- local "PostgREST" over psql ----------
const lit = (v) => v === null || v === undefined ? "null"
  : typeof v === "number" || typeof v === "boolean" ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
function sql(statement) {
  try {
    const out = execFileSync("psql", [...psqlArgs, "-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", "\\set VERBOSITY verbose",
      "-c", `set role service_role; ${statement}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const lines = out.trim().split("\n");
    return { ok: true, value: lines.at(-1) ?? "" };
  } catch (e) {
    const m = /ERROR:\s+(\w{5}):\s+(.*)/.exec(String(e.stderr));
    return { ok: false, code: m?.[1] ?? "XX000", message: m?.[2] ?? String(e.stderr) };
  }
}
function rest(path, body) {
  const [name, query] = path.split("?");
  let r;
  if (name.startsWith("rpc/")) {
    const args = Object.entries(body).map(([k, v]) => `${k} => ${lit(v)}`).join(", ");
    r = sql(`select coalesce(to_json(public.${name.slice(4)}(${args}))::text, 'null');`);
    if (!r.ok && /void/.test(r.message)) {   // functions returning void
      r = sql(`select public.${name.slice(4)}(${args});`);
      if (r.ok) r.value = "null";
    }
  } else {
    const cols = Object.keys(body), vals = Object.values(body).map(lit);
    r = sql(`with t as (insert into public.${name} (${cols.join(",")}) values (${vals.join(",")}) returning ${query?.replace("select=", "") ?? "*"}) select json_agg(t)::text from t;`);
  }
  if (r.ok) return new Response(r.value === "" ? "null" : r.value, { status: 200 });
  const status = /^PT(\d{3})$/.test(r.code) ? Number(r.code.slice(2)) : 500;
  return Response.json({ code: r.code, message: r.message }, { status });
}

// ---------- mock Stripe ----------
const stripe = { refundMode: "ok", idempotencyKeys: [], refundCount: 0, hanabaranahPIs: new Set() };
async function mockStripe(url, init) {
  const u = new URL(url);
  if (u.pathname === "/v1/checkout/sessions") {
    const id = `cs_test_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const form = new URLSearchParams(init.body);
    stripe.lastSession = { id, order: form.get("metadata[hanabaranah_order]"), amount: Number(form.get("line_items[0][price_data][unit_amount]")) };
    return Response.json({ id, url: `https://checkout.stripe.mock/${id}`, livemode: false });
  }
  if (u.pathname === "/v1/refunds") {
    stripe.idempotencyKeys.push(init.headers["Idempotency-Key"]);
    if (stripe.refundMode === "timeout") throw new DOMException("timed out", "TimeoutError");
    if (stripe.refundMode === "reject") return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    stripe.refundCount++;
    return Response.json({ id: `re_mock${stripe.refundCount}`, status: "pending", amount: Number(new URLSearchParams(init.body).get("amount")) });
  }
  if (u.pathname.startsWith("/v1/payment_intents/")) {
    const pi = decodeURIComponent(u.pathname.split("/").pop());
    return Response.json({ id: pi, metadata: stripe.hanabaranahPIs.has(pi) ? { hanabaranah_order: "x" } : {} });
  }
  throw new Error(`Unexpected Stripe call ${url}`);
}
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (s.startsWith("https://api.stripe.com/")) return mockStripe(s, init);
  if (s.startsWith(`${env.SUPABASE_URL}/rest/v1/`)) return rest(s.slice(`${env.SUPABASE_URL}/rest/v1/`.length), JSON.parse(init.body));
  throw new Error(`Unexpected fetch ${s}`);
};

// ---------- load the real Edge Function ----------
let handler;
globalThis.Deno = { env: { get: (k) => env[k] }, serve: (fn) => { handler = fn; } };
const source = stripTypeScriptTypes(readFileSync(new URL("../functions/giftcards/index.ts", import.meta.url), "utf8"));
writeFileSync("/tmp/giftcards-under-test.mjs", source);
await import("/tmp/giftcards-under-test.mjs");
const call = async (route, body, headers = {}) => {
  const res = await handler(new Request(`https://fn.local/functions/v1/giftcards/${route}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
};
const admin = { "x-admin-secret": env.ADMIN_SECRET };
let created = 1_000_000;
const webhook = (type, object, { livemode = false, secret = env.STRIPE_WEBHOOK_SECRET, id } = {}) => {
  const raw = JSON.stringify({ id: id ?? `evt_${randomUUID().replaceAll("-", "")}`, type, created: created++, livemode, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return handler(new Request("https://fn.local/functions/v1/giftcards/stripe-webhook", {
    method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body: raw,
  })).then(async (r) => ({ status: r.status, body: await r.json() }));
};
const card = (pi) => JSON.parse(sql(`select row_to_json(c) from public.gift_cards c join public.hanabaranah_orders o on o.card_id = c.id where o.stripe_payment_intent = '${pi}';`).value);

// ---------- fixtures through the real routes ----------
const shop = await call("merchant-key", { name: `Mock shop ${randomUUID()}`, network_enabled: true }, admin);
assert.equal(shop.status, 201, JSON.stringify(shop.body));
async function buy(amount, pi) {
  const checkout = await call("checkout", { amount_cents: amount });
  assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
  stripe.hanabaranahPIs.add(pi);
  const paid = await webhook("checkout.session.completed", { id: stripe.lastSession.id, object: "checkout.session",
    payment_status: "paid", payment_intent: pi, amount_total: amount, currency: "usd", metadata: { hanabaranah_order: checkout.body.order_id } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  return checkout.body.tokens;
}
const spend = (tokens, cents, key) => call("redeem", { token: tokens.giftee, amount_cents: cents, idempotency_key: key }, { "x-merchant-key": shop.body.redeem_key });

// 1. Partial cash-out, then a refund capped at the rest; cash-out blocked while reserved; webhook settles once.
const t1 = await buy(5000, "pi_mock1");
assert.equal((await spend(t1, 2000, "m1-spend")).status, 200);
stripe.refundMode = "ok";
const r1 = await call("refund", { payment_intent: "pi_mock1", amount_cents: 5000, request_key: "mock-1" }, admin);
assert.equal(r1.status, 202, JSON.stringify(r1.body));
assert.equal(r1.body.amount_cents, 3000); assert.equal(r1.body.capped, true);
assert.equal((await spend(t1, 1, "m1-during")).status, 409);
const refundObj = (re, status, amount, pi, reservation) => ({ id: re, object: "refund", status, amount, payment_intent: pi,
  metadata: reservation ? { hanabaranah_reservation: reservation } : {} });
const settled = await webhook("refund.updated", refundObj(r1.body.refund_id, "succeeded", 3000, "pi_mock1", r1.body.reservation_id), { id: "evt_mock1_ok" });
assert.equal(settled.body.status, "settled", JSON.stringify(settled.body));
assert.equal((await webhook("refund.updated", refundObj(r1.body.refund_id, "succeeded", 3000, "pi_mock1", r1.body.reservation_id), { id: "evt_mock1_ok" })).body.status, "duplicate");
assert.deepEqual([card("pi_mock1").balance_cents, card("pi_mock1").reserved_cents, card("pi_mock1").status], [0, 0, "void"]);
assert.equal(sql(`select public.verify_chain('${card("pi_mock1").id}');`).value, "t");
console.log("PASS edge 1: partial cash-out, capped reserve, blocked cash-out, settle once, verify_chain");

// 2. Stripe definitely rejects: the hold is released.
const t2 = await buy(4000, "pi_mock2");
stripe.refundMode = "reject";
const r2 = await call("refund", { payment_intent: "pi_mock2", request_key: "mock-2" }, admin);
assert.equal(r2.status, 409); assert.equal(r2.body.state, "released");
assert.equal(card("pi_mock2").reserved_cents, 0);
assert.equal((await spend(t2, 4000, "m2-spend")).status, 200);
console.log("PASS edge 2: Stripe rejection released the hold; the full balance could be spent");

// 3. Unknown outcome (timeout): hold kept; retry with the same request_key reuses reservation and idempotency key.
await buy(3000, "pi_mock3");
stripe.refundMode = "timeout";
const r3a = await call("refund", { payment_intent: "pi_mock3", request_key: "mock-3" }, admin);
assert.equal(r3a.status, 502); assert.equal(card("pi_mock3").reserved_cents, 3000);
stripe.refundMode = "ok";
const r3b = await call("refund", { payment_intent: "pi_mock3", request_key: "mock-3" }, admin);
assert.equal(r3b.status, 202); assert.equal(r3b.body.reservation_id, r3a.body.reservation_id);
assert.equal(stripe.idempotencyKeys.at(-1), stripe.idempotencyKeys.at(-2));
assert.equal(card("pi_mock3").reserved_cents, 3000);
// A failed refund event releases it.
assert.equal((await webhook("refund.failed", refundObj(r3b.body.refund_id, "failed", 3000, "pi_mock3", r3b.body.reservation_id))).body.status, "released");
assert.equal(card("pi_mock3").reserved_cents, 0);
console.log("PASS edge 3: timeout kept the hold; retry reused reservation + Stripe idempotency key; refund.failed released");

// 4. Webhook guards.
assert.equal((await webhook("refund.updated", refundObj("re_x", "succeeded", 1, "pi_mock3"), { secret: "whsec_wrong" })).status, 400);
assert.equal((await webhook("refund.updated", refundObj("re_x", "succeeded", 1, "pi_mock3"), { livemode: true })).status, 400);
assert.equal((await webhook("refund.updated", refundObj("re_other", "succeeded", 500, "pi_not_ours"))).body.ignored, "not a Hanabaranah payment");
stripe.hanabaranahPIs.add("pi_unfulfilled");
assert.equal((await webhook("refund.updated", refundObj("re_early", "succeeded", 500, "pi_unfulfilled"))).status, 409);
console.log("PASS edge 4: bad signature and live events refused; foreign refunds ignored; early Hanabaranah refund returns 409 for Stripe to retry");
console.log(`Stripe mock: ${stripe.refundCount} refunds created; no network calls were made.`);
