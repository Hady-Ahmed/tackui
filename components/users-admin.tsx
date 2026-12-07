"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { authClient } from "@/lib/auth/auth-client";

interface UserRow {
  id: string;
  name: string;
  email: string;
  role: string;
  banned: boolean;
  createdAt: Date | null;
}

export function UsersAdmin() {
  const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
  const REFRESH_ERROR = "Couldn't refresh the list — the change was saved.";
  const { data: session } = authClient.useSession();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [actioning, setActioning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  // A failed list load must never render "Users (0)" / "No users found."
  // — that claims an empty list we never saw (same rule as #582).
  const [listLoaded, setListLoaded] = useState(false);
  // The auth-disabled decision is fixed for the session, so the initial
  // probe's answer is cached: action-triggered refreshes skip that
  // round-trip. `null` means the probe failed and nothing is known.
  const authDisabledRef = useRef<boolean | null>(null);

  const loadUsers = useCallback(async (mode: "initial" | "refresh") => {
    if (mode === "initial") {
      setInitialLoading(true);
      setError(null);
    } else {
      setRefreshing(true);
      setRefreshError(null);
    }

    try {
      if (mode === "initial") {
        try {
          const res = await fetch("/api/auth/config");
          const config = await res.json();
          authDisabledRef.current = config.authDisabled === true;
          if (authDisabledRef.current) {
            // Auth is off by design: there is no user list to load, so the
            // empty state is truthful here.
            setListLoaded(true);
            return;
          }
        } catch {
          // The probe is advisory: a failure leaves the decision unknown
          // and the list still loads.
        }
      } else if (authDisabledRef.current === true) {
        // There is no list in auth-disabled mode, so a refresh has nothing
        // to fetch — and must never re-run the probe.
        return;
      }

      try {
        const result = await authClient.admin.listUsers({
          query: { limit: 100 },
        });

        if (result.error) {
          if (mode === "initial") {
            setError(result.error.message ?? "Failed to load users");
          } else {
            // The action succeeded; a stale list plus this copy is honest
            // about which half failed.
            setRefreshError(REFRESH_ERROR);
          }
          return;
        }

        const rows: UserRow[] = (result.data?.users ?? []).map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role ?? "user",
          banned: u.banned ?? false,
          createdAt: u.createdAt ? new Date(u.createdAt) : null,
        }));
        setUsers(rows);
        setListLoaded(true);
        setRefreshError(null);
      } catch {
        if (mode === "initial") setError(TRANSPORT_ERROR);
        else setRefreshError(REFRESH_ERROR);
        return;
      }
    } finally {
      if (mode === "initial") setInitialLoading(false);
      else setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (cancelled) return;
      await loadUsers("initial");
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [loadUsers]);

  if (!session || session.user.role !== "admin") {
    return null;
  }

  const handleSetRole = async (userId: string, role: "user" | "admin") => {
    if (actioning === userId) return;
    setActioning(userId);
    setError(null);
    setRefreshError(null);
    try {
      let result: Awaited<ReturnType<typeof authClient.admin.setRole>>;
      try {
        result = await authClient.admin.setRole({ userId, role });
      } catch {
        setError(TRANSPORT_ERROR);
        return;
      }
      if (result.error) {
        setError(result.error.message ?? "Failed to set role");
        return;
      }
      // The row stays busy until the follow-up refresh settles.
      await loadUsers("refresh");
    } finally {
      setActioning(null);
    }
  };

  const handleToggleBan = async (userId: string, currentlyBanned: boolean) => {
    if (actioning === userId) return;
    setActioning(userId);
    setError(null);
    setRefreshError(null);
    try {
      let result: Awaited<ReturnType<typeof authClient.admin.banUser>>;
      try {
        result = currentlyBanned
          ? await authClient.admin.unbanUser({ userId })
          : await authClient.admin.banUser({ userId });
      } catch {
        setError(TRANSPORT_ERROR);
        return;
      }
      if (result.error) {
        setError(
          result.error.message ??
            (currentlyBanned ? "Failed to unban user" : "Failed to ban user"),
        );
        return;
      }
      // The row stays busy until the follow-up refresh settles.
      await loadUsers("refresh");
    } finally {
      setActioning(null);
    }
  };

  if (initialLoading) {
    return (
      <section className="mb-10">
        <h2 className="mb-4 text-sm font-semibold uppercase tracking-wide text-zinc-400">
          Users
        </h2>
        <p className="text-sm text-zinc-400">Loading...</p>
      </section>
    );
  }

  return (
    <section className="mb-10">
      <div className="mb-4 flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-400">
          Users{listLoaded ? ` (${users.length})` : ""}
        </h2>
        {refreshing && (
          <span className="text-xs text-zinc-400">Refreshing…</span>
        )}
      </div>
      {error && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}
      {refreshError && (
        <div
          role="status"
          className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300"
        >
          {refreshError}
        </div>
      )}
      {users.length === 0 ? (
        listLoaded ? (
          <p className="text-sm text-zinc-400">No users found.</p>
        ) : null
      ) : (
        <>
          {/* Desktop table — hidden on mobile. */}
          <div
            aria-busy={refreshing || undefined}
            className="hidden overflow-hidden rounded-xl border border-zinc-200 md:block dark:border-zinc-800"
          >
            <table className="w-full text-left text-sm">
              <thead className="bg-zinc-100 text-xs uppercase tracking-wide text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400">
                <tr>
                  <th className="px-4 py-2">Name</th>
                  <th className="px-4 py-2">Email</th>
                  <th className="px-4 py-2">Role</th>
                  <th className="px-4 py-2">Status</th>
                  <th className="px-4 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {users.map((user) => (
                  <tr
                    key={user.id}
                    aria-busy={actioning === user.id || undefined}
                    className={`bg-white dark:bg-zinc-950${actioning === user.id ? " opacity-50" : ""}`}
                  >
                    <td className="px-4 py-3 font-medium text-zinc-900 dark:text-zinc-50">
                      {user.name}
                      {user.id === session.user.id && (
                        <span className="ml-1 text-xs text-zinc-400">(you)</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-zinc-600 dark:text-zinc-400">
                      {user.email}
                    </td>
                    <td className="px-4 py-3">
                      <select
                        value={user.role}
                        onChange={(e) => handleSetRole(user.id, e.target.value as "user" | "admin")}
                        disabled={user.id === session.user.id}
                        aria-disabled={actioning === user.id || undefined}
                        className="rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50 disabled:opacity-50"
                      >
                        <option value="user">user</option>
                        <option value="admin">admin</option>
                      </select>
                    </td>
                    <td className="px-4 py-3">
                      {user.banned ? (
                        <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-red-600 dark:bg-red-950 dark:text-red-400">
                          Banned
                        </span>
                      ) : (
                        <span className="rounded bg-green-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-green-600 dark:bg-green-950 dark:text-green-400">
                          Active
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        onClick={() => handleToggleBan(user.id, user.banned)}
                        disabled={user.id === session.user.id}
                        aria-disabled={actioning === user.id || undefined}
                        className="text-xs font-medium text-zinc-600 hover:underline disabled:opacity-50 dark:text-zinc-400"
                      >
                        {user.banned ? "Unban" : "Ban"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile card list — stacked per user. Hidden on desktop. */}
          <ul aria-busy={refreshing || undefined} className="space-y-3 md:hidden">
            {users.map((user) => (
              <li
                key={user.id}
                aria-busy={actioning === user.id || undefined}
                className={`rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950${actioning === user.id ? " opacity-50" : ""}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium text-zinc-900 dark:text-zinc-50">
                      {user.name}
                      {user.id === session.user.id && (
                        <span className="ml-1 text-xs text-zinc-400">(you)</span>
                      )}
                    </p>
                    <p className="mt-0.5 truncate text-sm text-zinc-600 dark:text-zinc-400">
                      {user.email}
                    </p>
                  </div>
                  {user.banned ? (
                    <span className="shrink-0 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-red-600 dark:bg-red-950 dark:text-red-400">
                      Banned
                    </span>
                  ) : (
                    <span className="shrink-0 rounded bg-green-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-green-600 dark:bg-green-950 dark:text-green-400">
                      Active
                    </span>
                  )}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <select
                    value={user.role}
                    onChange={(e) => handleSetRole(user.id, e.target.value as "user" | "admin")}
                    disabled={user.id === session.user.id}
                    aria-disabled={actioning === user.id || undefined}
                    className="rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50 disabled:opacity-50"
                  >
                    <option value="user">user</option>
                    <option value="admin">admin</option>
                  </select>
                  <button
                    onClick={() => handleToggleBan(user.id, user.banned)}
                    disabled={user.id === session.user.id}
                    aria-disabled={actioning === user.id || undefined}
                    className="text-xs font-medium text-zinc-600 hover:underline disabled:opacity-50 dark:text-zinc-400"
                  >
                    {user.banned ? "Unban" : "Ban"}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
