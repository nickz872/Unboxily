import { giftIdPattern } from "../../../lib/gifts";
import { NextRequest, NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "node:crypto";
import { databaseConfig, stripeConfig, stripeVersion } from "../../../lib/server";

export const runtime = "nodejs";

function validSignature(raw: string, signature: string, secret: string) {
  const parts = signature.split(",").map((part) => part.trim());
  const timestamp = parts.find((part) => part.startsWith("t="))?.slice(2);
  if (!timestamp || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest();
  return parts.some((part) => {
    const match = /^v1=([a-f0-9]{64})$/i.exec(part);
    return !!match && timingSafeEqual(expected, Buffer.from(match[1], "hex"));
  });
}

const checkoutEvents = new Set([
  "checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed",
]);
const reversalEvents = new Set(["charge.refunded", "charge.dispute.created"]);

type Session = {
  id: string;
  livemode: boolean;
  mode: string;
  client_reference_id: string | null;
  metadata: Record<string, string> | null;
  payment_status: string;
  amount_subtotal: number | null;
  currency: string | null;
};

export async function POST(req: NextRequest) {
  const stripe = stripeConfig();
  const db = databaseConfig();
  if (!stripe || !db) return new NextResponse("Not configured", { status: 503 });
  const key = stripe.key;

  const raw = await req.text();
  if (!validSignature(raw, req.headers.get("stripe-signature") ?? "", stripe.signingSecret)) {
    return new NextResponse("Invalid signature", { status: 400 });
  }

  async function stripeGet<T>(path: string): Promise<T> {
    const response = await fetch(`https://api.stripe.com/v1/${path}`, {
      headers: { Authorization: `Bearer ${key}`, "Stripe-Version": stripeVersion },
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Stripe lookup failed");
    return response.json();
  }

  const received = () => NextResponse.json({ received: true });

  try {
    const event = JSON.parse(raw);
    if (event.livemode !== stripe.live) return new NextResponse("Payment mode mismatch", { status: 400 });
    const isCheckout = checkoutEvents.has(event.type);
    if (!isCheckout && !reversalEvents.has(event.type)) return received();
    if (typeof event.id !== "string" || !event.id.startsWith("evt_")) throw new Error("Invalid event");

    const object = event.data.object;
    let session: Session | undefined;
    let status: string;
    if (isCheckout) {
      const id = object.id;
      if (typeof id !== "string" || !id.startsWith(stripe.sessionPrefix)) throw new Error("Invalid session");
      session = await stripeGet<Session>(`checkout/sessions/${encodeURIComponent(id)}`);
      if (session.id !== id) throw new Error("Unexpected session");
      if (session.payment_status === "paid") status = "paid";
      else if (event.type === "checkout.session.async_payment_failed") status = "failed";
      else return received();
    } else {
      if (event.type === "charge.refunded" && object.refunded !== true) return received();
      let intent = object.payment_intent;
      if (!intent && event.type === "charge.dispute.created" && typeof object.charge === "string") {
        const charge = await stripeGet<{ payment_intent: string | null }>(`charges/${encodeURIComponent(object.charge)}`);
        intent = charge.payment_intent;
      }
      if (typeof intent !== "string" || !intent.startsWith("pi_")) return received();
      const sessions = await stripeGet<{ data: Session[] }>(`checkout/sessions?payment_intent=${encodeURIComponent(intent)}`);
      session = sessions.data.find((item) => item.metadata?.unboxily_checkout === "true"
        || (!stripe.live && giftIdPattern.test(item.metadata?.order_id ?? "")));
      status = event.type === "charge.refunded" ? "refunded" : "disputed";
    }

    const orderId = session?.metadata?.order_id;
    if (!session || !orderId || (stripe.live && session.metadata?.unboxily_checkout !== "true")) return received();
    if (session.livemode !== stripe.live || !session.id.startsWith(stripe.sessionPrefix)
      || session.mode !== "payment" || !giftIdPattern.test(orderId) || orderId !== session.client_reference_id
      || session.amount_subtotal !== 499 || session.currency !== "usd") throw new Error("Session mismatch");

    const result = await fetch(`${db.url}/rest/v1/rpc/reconcile_gift_payment`, {
      method: "POST",
      headers: db.headers,
      body: JSON.stringify({
        p_event: event.id,
        p_order: orderId,
        p_session: session.id,
        p_amount: session.amount_subtotal,
        p_currency: session.currency,
        p_livemode: stripe.live,
        p_status: status,
      }),
    });
    if (!result.ok) throw new Error("Payment reconciliation failed");
    return received();
  } catch {
    console.error("Stripe webhook could not reconcile a payment");
    return new NextResponse("Retry fulfillment", { status: 500 });
  }
}
