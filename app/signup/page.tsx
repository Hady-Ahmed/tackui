"use client";

import { useState, useEffect, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { authClient } from "@/lib/auth/auth-client";
import { authRedirectHref, safeAuthRedirect } from "@/lib/auth/auth-redirect";
import { SocialButton } from "@/components/social-button";

interface AuthConfig {
  emailAndPassword: boolean;
  social: string[];
  oidc: boolean;
  authDisabled: boolean;
  emailVerification: boolean;
}

function SignupContent() {
  const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
  const router = useRouter();
  const redirect = safeAuthRedirect(useSearchParams().get("redirect"));
  const signInHref = authRedirectHref("/login", redirect);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [configError, setConfigError] = useState(false);
  const [configAttempt, setConfigAttempt] = useState(0);
  const [showVerifyPrompt, setShowVerifyPrompt] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/auth/config", { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error("Sign-up options unavailable");
        return response.json();
      })
      .then((options: AuthConfig) => {
        if (!options || !Array.isArray(options.social)) throw new Error("Invalid sign-up options");
        if (!controller.signal.aborted) setConfig(options);
      })
      .catch(() => {
        if (!controller.signal.aborted) setConfigError(true);
      });
    return () => controller.abort();
  }, [configAttempt]);

  const handleEmailSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    let result: Awaited<ReturnType<typeof authClient.signUp.email>>;
    try {
      result = await authClient.signUp.email({
        name, email, password,
        callbackURL: authRedirectHref("/verify-email", redirect),
      });
    } catch {
      // Only the request can reject: the result branches (including the
      // success navigation) sit outside the try so a throw there is not
      // mislabeled a transport failure.
      setError(TRANSPORT_ERROR);
      return;
    } finally {
      setLoading(false);
    }
    if (result.error) {
      setError(result.error.code === "PASSWORD_TOO_SHORT" ? "Choose a longer password."
        : result.error.status === 429 ? "Too many attempts. Wait a few minutes and try again."
        : "We couldn’t create your account. Check your details, or sign in if you already have an account.");
    } else if (config?.emailVerification) {
      // Better Auth automatically sends a verification email during signup
      // (when requireEmailVerification + sendVerificationEmail are configured).
      // We don't call sendVerificationEmail explicitly — that would send a
      // duplicate. For account-linking edge cases (Google account already
      // exists), the user discovers verification is needed when they try to
      // log in → 403 → "Resend verification email" button on the login page.
      setShowVerifyPrompt(true);
    } else {
      // Hard navigation — avoids the client-side hydration race after
      // signup. The `new URL(..., origin)` form stays non-static so the
      // relative-destination lint rule does not flag this deliberate reload;
      // the destination has already been checked to be same-origin.
      window.location.href = new URL(redirect, window.location.origin).href;
    }
  };

  const handleSocial = async (provider: string) => {
    setError(null);
    try {
      const result = await authClient.signIn.social({ provider, callbackURL: redirect });
      if (result?.error) setError("Couldn’t start sign-in with that provider. Try again.");
    } catch {
      setError(TRANSPORT_ERROR);
    }
  };

  useEffect(() => {
    if (config?.authDisabled) {
      router.push(redirect);
    }
  }, [config?.authDisabled, redirect, router]);

  if (showVerifyPrompt) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-50 px-4 dark:bg-black">
        <div className="w-full max-w-sm space-y-4 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-blue-100 text-blue-600 dark:bg-blue-950 dark:text-blue-400">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" className="h-6 w-6" aria-hidden="true">
              <path d="M2.5 3.75A.75.75 0 0 1 3.25 3h9.5a.75.75 0 0 1 .75.75v8.5a.75.75 0 0 1-.75.75h-9.5a.75.75 0 0 1-.75-.75v-8.5ZM3.25 2A1.75 1.75 0 0 0 1.5 3.75v8.5c0 .966.784 1.75 1.75 1.75h9.5A1.75 1.75 0 0 0 14.5 12.25v-8.5A1.75 1.75 0 0 0 12.75 2h-9.5Z" />
              <path d="M4 4.75A.75.75 0 0 1 4.75 4h6.5a.75.75 0 0 1 0 1.5h-6.5A.75.75 0 0 1 4 4.75ZM4 7a.75.75 0 0 1 .75-.75h6.5a.75.75 0 0 1 0 1.5h-6.5A.75.75 0 0 1 4 7Z" />
            </svg>
          </div>
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-50">
            Check your email
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            We sent a verification link to <strong>{email}</strong>.
            Click the link to verify your email and activate your account.
          </p>
          <p className="text-xs text-zinc-400">
            Didn&apos;t receive an email? Check your spam folder, or
            {" "}
            <Link href={signInHref} className="font-medium text-blue-600 hover:underline dark:text-blue-400">
              try signing in
            </Link>
            {" "}to resend the verification email.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-50 px-4 dark:bg-black">
      <div className="w-full max-w-sm space-y-6">
        <div className="text-center">
          <h1 className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50">
            Create account
          </h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            TackUI — unified agent frontend
          </p>
        </div>

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error}
          </div>
        )}

        {!config && (configError ? (
          <p role="alert" className="text-sm text-zinc-600 dark:text-zinc-400">
            Couldn’t load sign-up options.{" "}
            <button type="button" className="font-medium underline" onClick={() => {
              setConfigError(false);
              setConfigAttempt((value) => value + 1);
            }}>Try again</button>
          </p>
        ) : <p role="status" className="text-sm text-zinc-500">Loading sign-up options…</p>)}
        {config && (config.social.length > 0 || config.oidc) && (
          <div className="space-y-2">
            {config.social.includes("google") && (
              <SocialButton provider="google" onClick={() => handleSocial("google")} label="Continue with Google" />
            )}
            {config.social.includes("github") && (
              <SocialButton provider="github" onClick={() => handleSocial("github")} label="Continue with GitHub" />
            )}
            {config.oidc && (
              <SocialButton provider="oidc" onClick={() => handleSocial("oidc")} label="Continue with SSO" />
            )}
            {config.emailAndPassword && (
              <div className="relative py-2">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-zinc-200 dark:border-zinc-800" />
                </div>
                <div className="relative flex justify-center">
                  <span className="bg-zinc-50 px-2 text-xs text-zinc-400 dark:bg-black">
                    or
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {config?.emailAndPassword && (
          <form onSubmit={handleEmailSignUp} className="space-y-3">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              placeholder="Name"
              className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50"
            />
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              placeholder="Email"
              className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50"
            />
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              placeholder="Password (min 8 characters)"
              className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50"
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-all hover:bg-blue-700 active:scale-[0.98] disabled:opacity-50"
            >
              {loading ? "Creating account..." : "Create account"}
            </button>
          </form>
        )}

        <p className="text-center text-sm text-zinc-500 dark:text-zinc-400">
          Already have an account?{" "}
          <Link
            href={signInHref}
            className="font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            Sign in
          </Link>
        </p>
      </div>
    </div>
  );
}

export default function SignupPage() {
  return (
    <Suspense>
      <SignupContent />
    </Suspense>
  );
}
