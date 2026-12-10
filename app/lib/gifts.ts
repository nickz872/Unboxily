import type { CSSProperties } from "react";

export const giftIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export type Gift = {
  recipient: string;
  sender: string;
  message: string;
  occasion: string;
  box_color: string;
  ribbon_color: string;
  backdrop_color: string;
};

export function giftColors(gift: Gift) {
  return {
    "--box": gift.box_color,
    "--ribbon": gift.ribbon_color,
    "--backdrop": gift.backdrop_color,
  } as CSSProperties;
}
