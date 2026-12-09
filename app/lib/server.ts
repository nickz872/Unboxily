import { giftIdPattern } from "./gifts";

export function databaseConfig() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!url || !secret) return null;
  return {
    url,
    headers: {
      apikey: secret,
      "Content-Type": "application/json",
      // Legacy service_role keys are JWTs. Modern secret keys use apikey.
      ...(secret.startsWith("sb_secret_") ? {} : { Authorization: `Bearer ${secret}` }),
    },
  };
}

export async function authenticatedUser(authorization: string | null) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key || !authorization?.startsWith("Bearer ")) return null;
  const response = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: key, Authorization: authorization },
    cache: "no-store",
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error("Auth lookup failed");
  const user = await response.json();
  return typeof user.id === "string" && giftIdPattern.test(user.id) ? user.id : null;
}

export function applicationOrigin() {
  const value = process.env.APP_BASE_URL;
  if (!value) return null;
  const url = URL.canParse(value) ? new URL(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.origin : null;
}

export function paymentMode() {
  const mode = process.env.STRIPE_MODE ?? "sandbox";
  if (mode === "sandbox") return false;
  const deployment = process.env.VERCEL_ENV;
  if (mode === "live" && process.env.NODE_ENV === "production"
    && (deployment === "production" || (!deployment && process.env.VERCEL !== "1"))) return true;
  return null;
}

export function stripeConfig() {
  const live = paymentMode();
  const key = process.env.STRIPE_SECRET_KEY;
  if (live === null || !key || !(live ? /^(sk|rk)_live_/ : /^(sk|rk|rkcs)_test_/).test(key)) return null;
  const signingSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!signingSecret?.startsWith("whsec_")) return null;
  return { live, key, signingSecret, sessionPrefix: live ? "cs_live_" : "cs_test_" };
}

export function giftLinkSecret() {
  const secret = process.env.GIFT_LINK_SECRET;
  return secret && /^[0-9a-f]{64}$/i.test(secret) ? secret : null;
}

export function checkoutConfig() {
  const stripe = stripeConfig();
  const db = databaseConfig();
  const base = applicationOrigin();
  if (!stripe || !db || !base || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || !giftLinkSecret()) return null;
  if (stripe.live && process.env.STRIPE_LIVE_CHECKOUT_ENABLED !== "true") return null;
  const price = process.env.STRIPE_BASIC_PRICE_ID || (stripe.live ? "" : "price_1Ukd2YHg42aqlHVLiuYG0Y9l");
  if (!/^price_[A-Za-z0-9]+$/.test(price)) return null;
  return { stripe, db, base, price };
}

export const stripeVersion = "2026-11-18.endive";
