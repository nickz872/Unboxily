// Isolated Hanabaranah test backend. Test cards use synthetic references only.
const secret = Deno.env.get("GIFT_HMAC_KEY");
const admin = Deno.env.get("ADMIN_SECRET");
const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const testMode = Deno.env.get("HANABARANAH_TEST_MODE") === "true";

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

Deno.serve(async (req) => {
  if (!testMode || !hmacKey || !admin || admin.length < 32 || !url || !serviceKey) {
    return json({ error: "Test gift-card service is unavailable" }, 503);
  }
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const route = new URL(req.url).pathname.split("/").pop();
  if (route === "issue" || route === "merchant-key") {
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
