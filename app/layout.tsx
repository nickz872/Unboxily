import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Unboxily | Make a moment",
  description: "Create a personalized interactive digital gift box.",
  robots: { index: false, follow: false },
};

export default function RootLayout({children}: {children: ReactNode}) {
  return <html lang="en"><body>{children}</body></html>;
}
