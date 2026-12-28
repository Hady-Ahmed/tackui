"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BackToChat } from "@/components/back-to-chat";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { CREDENTIALS_PAGE_LABEL } from "@/lib/credentials/label";

const accountLinks = [
  { href: "/app/apps?from=account", label: "Apps", description: "Find apps and connect accounts your agents can use." },
  { href: "/app/credentials?from=account", label: CREDENTIALS_PAGE_LABEL, description: "Personal keys and tokens your agents use." },
  { href: "/app/connections?from=account", label: "Connections", description: "External accounts your agents can use." },
];

export default function AccountSettingsPage() {
  const { config, loading } = useAuthConfig();
  const { data: session, isPending } = authClient.useSession();
  const router = useRouter();
  const user = session?.user;
  const signedIn = Boolean(user);
  const solo = config?.authDisabled === true;

  useEffect(() => {
    if (loading) return;
    if (solo) router.replace("/app");
    else if (!isPending && !signedIn) router.replace("/login");
  }, [isPending, loading, router, signedIn, solo]);

  if (solo) return null;

  return (
    <main className="min-h-screen bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-2xl px-4 py-6 text-zinc-900 md:px-6 md:py-10 dark:text-zinc-100">
        <header className="mb-6 flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">Account settings</h1>
          <BackToChat />
        </header>
        {user ? (
          <>
            <ProfileForm key={user.id} name={user.name} email={user.email} />
            <ul className="mt-4 divide-y divide-zinc-200 rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-950">
              {accountLinks.map(({ href, label, description }) => (
                <li key={href}>
                  <Link href={href} className="group flex items-center justify-between gap-3 rounded-lg px-4 py-3.5 hover:bg-zinc-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 dark:hover:bg-zinc-900">
                    <div>
                      <p className="text-sm font-medium">{label}</p>
                      <p className="mt-0.5 text-sm text-zinc-500 dark:text-zinc-400">{description}</p>
                    </div>
                    <span className="shrink-0 text-sm font-medium text-blue-700 underline-offset-4 group-hover:underline dark:text-blue-400">Manage</span>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p role="status" className="text-sm text-zinc-500">Loading account…</p>
        )}
      </div>
    </main>
  );
}

function ProfileForm({ name, email }: { name: string; email: string }) {
  const [savedName, setSavedName] = useState(name);
  const [displayName, setDisplayName] = useState(name);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextName = displayName.trim();
  const canSave = Boolean(nextName) && nextName !== savedName && !saving;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const result = await authClient.updateUser({ name: nextName });
      if (result.error) {
        setError("Couldn’t save your name. Check your session and try again.");
        return;
      }
      setSavedName(nextName);
      setDisplayName(nextName);
      setSaved(true);
    } catch {
      setError("Couldn't reach the server. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="profile-heading" className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5 dark:border-zinc-800 dark:bg-zinc-950">
      <h2 id="profile-heading" className="text-lg font-semibold">Profile</h2>
      <form onSubmit={save} className="mt-4 space-y-4">
        <div>
          <label htmlFor="display-name" className="block text-sm font-medium">Display name</label>
          <input
            id="display-name"
            name="name"
            autoComplete="name"
            required
            readOnly={saving}
            value={displayName}
            onChange={(event) => {
              setDisplayName(event.target.value);
              setSaved(false);
              setError(null);
            }}
            className="mt-1 w-full max-w-sm rounded-lg border border-zinc-300 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-blue-500 dark:border-zinc-700 dark:bg-zinc-900"
          />
        </div>
        <dl>
          <dt className="text-sm font-medium">Sign-in email</dt>
          <dd className="mt-1 break-all text-sm text-zinc-600 dark:text-zinc-400">{email}</dd>
        </dl>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <button type="submit" disabled={!canSave} className="rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50">
            {saving ? "Saving…" : "Save changes"}
          </button>
          {saved && <p role="status" className="text-sm text-green-700 dark:text-green-300">Name saved.</p>}
          {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
        </div>
      </form>
    </section>
  );
}
