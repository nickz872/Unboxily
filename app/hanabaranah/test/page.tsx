import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hanabaranahIsHosted } from "../../lib/hanabaranah-test";
import { GiftCardDemo } from "./demo";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Hanabaranah Cards | Test redemption",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default function Page() {
  if (hanabaranahIsHosted() || !process.env.HANABARANAH_LOCAL_DEMO) notFound();
  return <GiftCardDemo />;
}
