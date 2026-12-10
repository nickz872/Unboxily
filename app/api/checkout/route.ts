import { giftIdPattern } from "../../lib/gifts";
import { NextRequest, NextResponse } from "next/server";
import {
  authenticatedUser, checkoutConfig, stripeVersion,
} from "../../lib/server";

export const runtime = "nodejs";

type Order = { id: string; status: string; tier: string; stripe_session_id: string | null };
type CheckoutSession = {
  id: string; status: string; url: string | null; livemode: boolean; amount_subtotal: number | null; currency: string | null;
};

function checkoutUrl(session: CheckoutSession) {
  if (session.amount_subtotal !== 499 || session.currency !== "usd" || !session.url) {
    throw new Error("Unexpected Stripe Checkout price or URL");
  }
  const url = new URL(session.url);
  if (url.origin !== "https://checkout.stripe.com") throw new Error("Unexpected Stripe Checkout origin");
  return url.href;
}

export async function POST(req: NextRequest) {
  const config = checkoutConfig();
  if (!config) return NextResponse.json({ error: "Checkout is unavailable." }, { status: 503 });
  const { stripe, db, base, price } = config;

  const body = await req.json().catch(() => null);
  const giftId = typeof body?.giftId === "string" ? body.giftId.toLowerCase() : "";
  if (!giftIdPattern.test(giftId)) {
    return NextResponse.json({ error: "Invalid gift." }, { status: 400 });
  }

  try {
    const ownerId = await authenticatedUser(req.headers.get("authorization"));
    if (!ownerId) return NextResponse.json({ error: "Sign in again." }, { status: 401 });

    const gifts = await fetch(`${db.url}/rest/v1/gifts?id=eq.${giftId}&owner_id=eq.${ownerId}&select=id`, {
      headers: db.headers,
      cache: "no-store",
    });
    if (!gifts.ok) throw new Error("Gift lookup failed");
    if (!(await gifts.json()).length) {
      return NextResponse.json({ error: "Gift not found." }, { status: 404 });
    }

    const orders = `${db.url}/rest/v1/orders`;
    const create = await fetch(`${orders}?on_conflict=gift_id`, {
      method: "POST",
      headers: { ...db.headers, Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify({ gift_id: giftId, tier: "basic", amount: 499, livemode: stripe.live }),
    });
    if (!create.ok) throw new Error("Order creation failed");
    const read = await fetch(`${orders}?gift_id=eq.${giftId}&livemode=eq.${stripe.live}&select=id,status,tier,stripe_session_id`, {
      headers: db.headers,
      cache: "no-store",
    });
    if (!read.ok) throw new Error("Order lookup failed");
    const [order]: Order[] = await read.json();
    if (!order || !["pending", "failed"].includes(order.status) || order.tier !== "basic") {
      return NextResponse.json({ error: "This gift already has an order that cannot be paid again." }, { status: 409 });
    }

    const stripeUrl = "https://api.stripe.com/v1/checkout/sessions";
    const stripeHeaders = { Authorization: `Bearer ${stripe.key}`, "Stripe-Version": stripeVersion };
    if (order.stripe_session_id) {
      const previous = await fetch(`${stripeUrl}/${encodeURIComponent(order.stripe_session_id)}`, {
        headers: stripeHeaders,
        cache: "no-store",
      });
      if (!previous.ok) throw new Error("Previous checkout lookup failed");
      const session: CheckoutSession = await previous.json();
      if (session.id !== order.stripe_session_id || session.livemode !== stripe.live || !session.id.startsWith(stripe.sessionPrefix)) {
        throw new Error("Stripe session mode mismatch");
      }
      if (session.status === "open" && session.url && order.status === "pending") {
        return NextResponse.json({ url: checkoutUrl(session) }, { headers: { "Cache-Control": "no-store" } });
      }
      if (session.status !== "expired" && order.status !== "failed") {
        return NextResponse.json({ error: "Stripe is still confirming this payment. Refresh your gifts for its status." }, { status: 409 });
      }
    }

    const success = new URL("/", base);
    success.searchParams.set("checkout", "returned");
    success.searchParams.set("gift", giftId);
    const cancel = new URL(success);
    cancel.searchParams.set("checkout", "cancelled");
    const params = new URLSearchParams({
      mode: "payment",
      "line_items[0][price]": price,
      "line_items[0][quantity]": "1",
      "adaptive_pricing[enabled]": "false",
      "automatic_tax[enabled]": !stripe.live && process.env.STRIPE_SANDBOX_AUTOMATIC_TAX === "false" ? "false" : "true",
      billing_address_collection: "required",
      success_url: success.href,
      cancel_url: cancel.href,
      client_reference_id: order.id,
      "metadata[order_id]": order.id,
      "metadata[unboxily_checkout]": "true",
      integration_identifier: "unboxily-studio-vkqjdpmt",
    });
    const stripeResponse = await fetch(stripeUrl, {
      method: "POST",
      headers: {
        ...stripeHeaders,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `unboxily-checkout-v2-${order.id}-${order.stripe_session_id ?? "first"}`,
      },
      body: params,
    });
    if (!stripeResponse.ok) throw new Error("Stripe checkout unavailable");
    const session: CheckoutSession = await stripeResponse.json();
    if (session.livemode !== stripe.live || session.status !== "open" || !session.id.startsWith(stripe.sessionPrefix)) {
      throw new Error("Unexpected Stripe checkout session");
    }

    const redirectUrl = checkoutUrl(session);
    const filters = new URLSearchParams({
      livemode: `eq.${stripe.live}`,
      id: `eq.${order.id}`,
      status: `eq.${order.status}`,
      stripe_session_id: order.stripe_session_id ? `eq.${order.stripe_session_id}` : "is.null",
    });
    const save = await fetch(`${orders}?${filters}`, {
      method: "PATCH",
      headers: { ...db.headers, Prefer: "return=representation" },
      body: JSON.stringify({ stripe_session_id: session.id, status: "pending" }),
    });
    if (!save.ok) throw new Error("Session persistence failed");
    if (!(await save.json()).length) {
      return NextResponse.json({ error: "The order changed. Refresh your gifts and try again." }, { status: 409 });
    }

    return NextResponse.json({ url: redirectUrl }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Checkout unavailable. Please retry later." }, { status: 503 });
  }
}
