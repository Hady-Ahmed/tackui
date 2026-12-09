import type { Metadata, Viewport } from "next";
import { Amiri, Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import "@copilotkit/react-core/v2/styles.css";
import { SAAS_MODE } from "@/lib/config/saas";
import { CookieNotice } from "@/components/cookie-notice";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

const amiri = Amiri({
  variable: "--font-arabic",
  subsets: ["arabic"],
  weight: ["400", "700"],
});

export const metadata: Metadata = {
  metadataBase: process.env.BETTER_AUTH_URL
    ? new URL(process.env.BETTER_AUTH_URL)
    : undefined,
  title: "TackUI",
  description: "Unified frontend for custom agents speaking the AG-UI protocol",
};

// The on-screen keyboard is part of the mobile viewport: resizing the
// LAYOUT viewport (not just the visual one) keeps the chat composer above
// the keyboard instead of letting Chromium scroll the document to reveal
// the focused textarea — the "tap the composer and the page jumps to the
// top" bug. Default width/scale still come from Next's viewport defaults.
export const viewport: Viewport = {
  interactiveWidget: "resizes-content",
};

const themeInitScript = `
(function () {
  try {
    var stored = localStorage.getItem('theme');
    var prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    var isDark = stored ? stored === 'dark' : prefersDark;
    document.documentElement.classList.toggle('dark', isDark);
  } catch (_) {}
})();
`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} ${amiri.variable} h-full antialiased`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
        {process.env.NEXT_PUBLIC_UMAMI_URL && process.env.NEXT_PUBLIC_UMAMI_WEBSITE_ID && (
          <script
            defer
            src={`${process.env.NEXT_PUBLIC_UMAMI_URL}/script.js`}
            data-website-id={process.env.NEXT_PUBLIC_UMAMI_WEBSITE_ID}
          />
        )}
      </head>
      <body className="min-h-full flex flex-col">
        {children}
        {SAAS_MODE && <CookieNotice />}
      </body>
    </html>
  );
}
