import type { ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import tackLogo from "@/app/icon.svg";
import { AGENTOS_ENABLED } from "@/lib/config/agentos";
import { BILLING_ENABLED } from "@/lib/config/saas";
import { ThemeToggle } from "./theme-toggle";
import styles from "./marketing.module.css";

export function MarketingLayout({
  children,
  signedIn,
  path,
}: {
  children: ReactNode;
  signedIn: boolean;
  path: "/" | "/apps" | "/catalog" | "/pricing" | "/terms" | "/privacy";
}) {
  const home = path === "/";
  const homeAnchor = home ? "#" : "/#";

  return (
    <div className={styles.page} data-marketing-page>
      <a href={home ? "#landing-content" : "#public-content"} className={styles.skip}>Skip to content</a>
      <header className={styles.header}>
        <div className={`${styles.frame} ${styles.headerInner}`}>
          <Link href="/" className={styles.brand}>
            <Image src={tackLogo} width={30} height={30} alt="" unoptimized />
            TackUI
          </Link>
          <nav aria-label="Main navigation" className={styles.nav}>
            {AGENTOS_ENABLED && <a href={`${homeAnchor}agents`}>What agents do</a>}
            <a href={`${homeAnchor}missions`}>Missions</a>
            <Link href="/catalog" aria-current={path === "/catalog" ? "page" : undefined}>Agent catalog</Link>
            {BILLING_ENABLED && <Link href="/pricing" aria-current={path === "/pricing" ? "page" : undefined}>Pricing</Link>}
          </nav>
          <div className={styles.account}>
            <ThemeToggle collapsed />
            {!signedIn && <Link href="/login" className={styles.signIn}>Sign in</Link>}
            <Link href={signedIn ? "/app" : "/signup"} className={styles.headerAction}>
              {signedIn ? "Go to app" : "Sign up"}
            </Link>
          </div>
        </div>
      </header>

      {home ? children : (
        <main id="public-content" className={styles.sectionContent} tabIndex={-1}>
          {children}
        </main>
      )}

      <footer className={`${styles.frame} ${styles.footer}`}>
        <p>© {new Date().getFullYear()} TackUI</p>
        <nav aria-label="Footer navigation">
          {BILLING_ENABLED && <Link href="/pricing" aria-current={path === "/pricing" ? "page" : undefined}>Pricing</Link>}
          <Link href="/terms" aria-current={path === "/terms" ? "page" : undefined}>Terms</Link>
          <Link href="/privacy" aria-current={path === "/privacy" ? "page" : undefined}>Privacy</Link>
          <a href="https://github.com/Hady-Ahmed/tackui">Self-host on GitHub</a>
        </nav>
      </footer>
    </div>
  );
}
