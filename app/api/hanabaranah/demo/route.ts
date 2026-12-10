import { NextRequest, NextResponse } from "next/server";
import { callHanabaranahTest, hanabaranahIsHosted, hanabaranahTestTarget } from "../../../lib/hanabaranah-test";

const json = (body: unknown, status = 200) => NextResponse.json(body, {
  status, headers: { "Cache-Control": "no-store" },
});
type Fixture = {
  gifter: string;
  recipient: string;
  merchants: { id: string; name: string; key: string }[];
};
const token = (prefix: string, value: unknown) =>
  typeof value === "string" && new RegExp(`^${prefix}_[A-Za-z0-9_-]{43}$`).test(value);

function readFixture(): Fixture | null {
  try {
    const fixture: Fixture = JSON.parse(process.env.HANABARANAH_LOCAL_DEMO ?? "null");
    if (!fixture || !token("gf", fixture.gifter) || !token("gt", fixture.recipient)
      || !Array.isArray(fixture.merchants) || fixture.merchants.length !== 2
      || !fixture.merchants.every(item => typeof item.id === "string" && typeof item.name === "string" && token("mk", item.key))
      || fixture.merchants[0].id === fixture.merchants[1].id) return null;
    return fixture;
  } catch {
    return null;
  }
}

async function run(req?: NextRequest) {
  if (hanabaranahIsHosted() || !process.env.HANABARANAH_LOCAL_DEMO) return json({ error: "Not found" }, 404);
  const fixture = readFixture();
  const target = hanabaranahTestTarget();
  if (!fixture || !target || target.protocol !== "http:" || target.hostname !== "127.0.0.1") {
    return json({ error: "The isolated gift-card demo is unavailable." }, 503);
  }

  try {
    if (req) {
      const origin = process.env.HANABARANAH_LOCAL_DEMO_ORIGIN;
      if (!origin || req.headers.get("origin") !== origin) return json({ error: "Invalid origin" }, 403);

      const body = await req.json().catch(() => null);
      const merchant = fixture.merchants.find(item => item.id === body?.merchantId);
      if (!merchant || !Number.isSafeInteger(body.amountCents) || body.amountCents < 1
        || typeof body.requestId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.requestId)) return json({ error: "Invalid redemption" }, 400);
      const result = await callHanabaranahTest(target, "redeem", {
        token: fixture.recipient, amount_cents: body.amountCents, idempotency_key: body.requestId,
      }, merchant.key);
      if (!result.ok) return json(await result.json(), result.status);
    }

    const response = await callHanabaranahTest(target, "view", { token: fixture.gifter });
    const view = await response.json();
    if (!response.ok || !view.test_mode || view.role !== "gifter" || !Array.isArray(view.receipts)) {
      return json({ error: "The test balance could not be loaded." }, 502);
    }
    return json({
      balanceCents: view.balance_cents,
      initialCents: view.initial_cents,
      merchants: fixture.merchants.map(({ id, name }) => ({ id, name })),
      receipts: view.receipts,
    });
  } catch {
    return json({ error: "The test request could not be completed. Please try again." }, 502);
  }
}

export async function GET() {
  return run();
}

export async function POST(req: NextRequest) {
  return run(req);
}
