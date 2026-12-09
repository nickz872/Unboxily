// Supabase Edge Function: giftcards
// Secrets to set: GIFT_HMAC_KEY (long random string), ADMIN_SECRET.
// Routes (POST, JSON):
//   /giftcards/issue         admin/webhook only -> creates card, returns the 3 tokens ONCE
//   /giftcards/merchant-key  admin only        -> creates a merchant + its redeem key, returned ONCE
//   /giftcards/view          { token }         -> balance & details (any role, read-only)
//   /giftcards/redeem        { token, amount_cents, idempotency_key } + header x-merchant-key
import { createClient } from "jsr:@supabase/supabase-js@2";

const KEY = Deno.env.get("GIFT_HMAC_KEY")!;
const ADMIN = Deno.env.get("ADMIN_SECRET")!;
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const PREFIX: Record<string, string> = { gt: "giftee", gf: "gifter", mv: "merchant_view", mk: "merchant_redeem" };
const enc = new TextEncoder();
const hmacKey = crypto.subtle.importKey("raw", enc.encode(KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function hmac(role: string, token: string) {
  return hex(await crypto.subtle.sign("HMAC", await hmacKey, enc.encode(`${role}:${token}`)));
}
function newToken(prefix: string) {
  const b = crypto.getRandomValues(new Uint8Array(32)); // 256 bits: unguessable
  return `${prefix}_${btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}
async function hashToken(token: string) {
  const role = PREFIX[token?.slice(0, 2)];
  if (!role || token[2] !== "_" || token.length < 40) throw new Error("bad token");
  return hmac(role, token);
}
// constant-time compare for the admin secret
function safeEq(a: string, b: string) {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const route = new URL(req.url).pathname.split("/").pop();
  let body: any = {};
  try { body = await req.json(); } catch { /* empty body */ }

  try {
    if (route === "issue" || route === "merchant-key") {
      if (!safeEq(req.headers.get("x-admin-secret") ?? "", ADMIN)) return json({ error: "forbidden" }, 403);
    }

    if (route === "merchant-key") {
      const key = newToken("mk");
      const { data, error } = await sb.from("merchants")
        .insert({ name: body.name, owner_id: body.owner_id ?? null, redeem_key_hash: await hmac("merchant_redeem", key) })
        .select("id").single();
      if (error) throw error;
      return json({ merchant_id: data.id, redeem_key: key, note: "Shown once. Store it in the merchant's POS." });
    }

    if (route === "issue") {
      // In production, call this from your Stripe webhook after payment_intent.succeeded.
      const t = { giftee: newToken("gt"), gifter: newToken("gf"), merchant_view: newToken("mv") };
      const { data, error } = await sb.rpc("issue_card", {
        p_merchant: body.merchant_id, p_cents: body.amount_cents, p_gifter: body.gifter_id ?? null,
        p_giftee_email: body.giftee_email ?? null, p_payment_intent: body.payment_intent,
        p_design_path: body.design_path ?? null,
        p_giftee_hash: await hmac("giftee", t.giftee),
        p_gifter_hash: await hmac("gifter", t.gifter),
        p_view_hash: await hmac("merchant_view", t.merchant_view),
      });
      if (error) throw error;
      return json({ ...data, tokens: t }); // deliver giftee token by email/QR; never store plain tokens
    }

    if (route === "view") {
      const { data, error } = await sb.rpc("view_card", { p_token_hash: await hashToken(body.token) });
      if (error) throw error;
      return data ? json(data) : json({ error: "not found" }, 404);
    }

    if (route === "redeem") {
      if (!body.token?.startsWith("gt_")) return json({ error: "only the recipient's card can be redeemed" }, 400);
      const mk = req.headers.get("x-merchant-key") ?? "";
      if (!mk.startsWith("mk_")) return json({ error: "merchant key required" }, 401);
      if (!Number.isInteger(body.amount_cents) || !body.idempotency_key) return json({ error: "bad request" }, 400);
      const { data, error } = await sb.rpc("redeem_card", {
        p_token_hash: await hashToken(body.token), p_merchant_key_hash: await hashToken(mk),
        p_amount: body.amount_cents, p_idem: String(body.idempotency_key),
      });
      if (error) return json({ error: error.message }, 409);
      return json(data);
    }

    return json({ error: "unknown route" }, 404);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "error" }, 400);
  }
});
