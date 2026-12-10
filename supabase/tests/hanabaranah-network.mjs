import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const front = "http://127.0.0.1:3128/api/hanabaranah/giftcards";
const edge = "http://127.0.0.1:3129/functions/v1/giftcards";
const rest = "http://127.0.0.1:54333";
const admin = process.env.HANABARANAH_TEST_ADMIN_SECRET;
const dbKey = process.env.HANABARANAH_TEST_DB_KEY;
assert.ok(admin && dbKey, "Use isolated test credentials");

const suffix = randomUUID();
async function post(base, path, body, headers = {}) {
  const response = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
const provision = (path, body) => post(edge, path, body, { "x-admin-secret": admin });
async function merchant(name, network) {
  const result = await provision("merchant-key", { name: `${name} ${suffix}`, network_enabled: network });
  assert.equal(result.status, 201, result.body.error);
  return result.body;
}
async function issue(label, extra = {}) {
  const result = await provision("issue", { test_reference: `test_${label}_${suffix}`, amount_cents: 10000, ...extra });
  assert.equal(result.status, 201, result.body.error);
  return result.body;
}

const bakery = await merchant("Bakery", true);
const bookstore = await merchant("Bookstore", true);
const outsider = await merchant("Unenrolled merchant", false);
const card = await issue("network");
const single = await issue("single", { merchant_id: bakery.merchant_id });
const view = (token) => post(front, "view", { token });
const redeem = (merchant, amount, key, token = card.tokens.giftee) => post(front, "redeem",
  { token, amount_cents: amount, idempotency_key: key }, { "x-merchant-key": merchant.redeem_key });

assert.equal((await post(front, "issue", {})).status, 404);
assert.equal((await post(edge, "issue", {})).status, 403);
assert.ok([401, 403].includes((await fetch(rest + "/merchants?select=redeem_key_hash")).status));
assert.equal((await provision("issue", { test_reference: "pi_live_style", amount_cents: 100 })).status, 400);
assert.equal((await provision("issue", { test_reference: `test_network_${suffix}`, amount_cents: 10000 })).status, 409);
assert.equal((await view(card.tokens.merchant_view)).body.scope, "network");
assert.equal((await view(single.tokens.giftee)).body.scope, "single_merchant");
assert.equal((await redeem(outsider, 100, "unauthorized")).status, 403);
assert.equal((await redeem(bookstore, 100, "single", single.tokens.giftee)).status, 403);
assert.equal((await redeem(bakery, 100, "wrong_role", card.tokens.gifter)).status, 400);

const first = await redeem(bakery, 2500, "receipt");
assert.equal(first.status, 200, first.body.error);
assert.equal(first.body.balance_after, 7500);
const second = await redeem(bookstore, 3000, "receipt");
assert.equal(second.status, 200, second.body.error);
assert.equal(second.body.balance_after, 4500);
const replay = await redeem(bakery, 2500, "receipt");
assert.deepEqual(replay, { status: 200, body: { ...first.body, status: "duplicate" } });
assert.equal((await redeem(bakery, 2600, "receipt")).status, 409);
assert.equal((await redeem(bakery, 2500, "receipt", single.tokens.giftee)).status, 409);

const sameRequest = await Promise.all([redeem(bakery, 500, "simultaneous-retry"), redeem(bakery, 500, "simultaneous-retry")]);
assert.deepEqual(sameRequest.map(x => x.body.status).sort(), ["duplicate", "ok"]);
const simultaneous = await Promise.all([redeem(bakery, 3000, "race-a"), redeem(bookstore, 3000, "race-b")]);
assert.deepEqual(simultaneous.map(x => x.status).sort(), [200, 409]);
const recipientView = (await view(card.tokens.giftee)).body;
assert.equal(recipientView.balance_cents, 1000);
assert.equal(recipientView.receipts, undefined);
const ownerView = (await view(card.tokens.gifter)).body;
assert.equal(ownerView.receipts.length, 4);
assert.equal(ownerView.receipts[0].balance_after, 1000);
assert.deepEqual(ownerView.receipts.slice(-2).map(({ amount_cents }) => amount_cents), [3000, 2500]);
const backend = { apikey: dbKey, Authorization: `Bearer ${dbKey}` };
const ledger = await fetch(`${rest}/ledger?card_id=eq.${card.card_id}&select=kind,merchant_id`, { headers: backend }).then(x => x.json());
// PostgREST exposes public tables and RPCs under its root URL.
assert.equal(ledger.filter(x => x.kind === "redeem").length, 4);
assert.ok(ledger.some(x => x.kind === "redeem" && x.merchant_id === bookstore.merchant_id));
const chain = await post(rest, "rpc/verify_chain", { p_card: card.card_id }, backend);
assert.deepEqual(chain, { status: 200, body: true });
console.log("Passed network redemption, permissions, test-only issuance, replay, concurrent balance protection, and ledger verification.");
