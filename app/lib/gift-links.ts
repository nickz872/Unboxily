import { createHash, createHmac } from "node:crypto";

export const giftTokenPattern = /^[A-Za-z0-9_-]{43}$/;

export function giftToken(giftId: string, secret: string) {
  return createHmac("sha256", secret).update(`unboxily:gift-link:v1:${giftId}`).digest("base64url");
}

export function giftTokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
