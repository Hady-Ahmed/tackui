"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicAgentTemplate, RequiredPlan, TemplateAuthMode } from "@/lib/catalog/catalog.config";
import { buildTakedownConfirmMessage } from "@/lib/catalog/takedown-confirm";
import { CatalogCardCopy } from "@/components/catalog-card-copy";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  TestBadge,
  useTestResults,
  type TestResult,
  type TestStatus,
} from "@/components/test-connection";

/**
 * Catalog admin — platform-admin-only section on the /admin page for
 * curating the global agent catalog (agent templates). Distinct from
 * org-scoped agent management: templates are cross-org, so the gate is
 * `session.user.role === "admin"` (platform admin), not canManageAgents.
 *
 * The form mirrors the agent form's conventions: jwtSecret is
 * write-only (blank submit preserves the stored value), clearable
 * optional fields send explicit nulls, and "Test connection" reuses the
 * reachability probe.
 *
 * The Reports area (#415) contains the open
 * reports of builder-origin listings (reporter, reason/note, listing
 * link, date), each with "Takedown listing" (calls the SAME
 * DELETE /api/agents/builder/[id]/publish endpoint the publish dialog's
 * unpublish uses — the successful flip auto-resolves the listing's open
 * reports server-side) and "Dismiss" (the explicit no-action close).
 * Platform templates are operator-curated and never reportable, so the
 * queue is builder-only by construction.
 */

/** One row of the open moderation queue (GET /api/catalog/reports). */
interface OpenReport {
  id: string;
  listingId: string;
  listingName: string | null;
  listingSlug: string | null;
  sourceAgentId: string | null;
  reporterName: string | null;
  reason: string;
  note: string | null;
  createdAt: string;
}

/** The reason preset's label — the same set the report dialog renders. */
function reasonLabel(reason: string): string {
  switch (reason) {
    case "spam":
      return "Spam";
    case "inappropriate":
      return "Inappropriate content";
    case "misleading":
      return "Misleading";
    case "other":
      return "Other";
    default:
      return reason;
  }
}

type FormState = {
  name: string;
  slug: string;
  slugTouched: boolean;
  tagline: string;
  description: string;
  category: string;
  icon: string;
  endpoint: string;
  authMode: TemplateAuthMode;
  jwtSecret: string;
  jwtScopes: string;
  requiredPlan: "" | RequiredPlan;
  freeDailyQuota: string;
  paidDailyQuota: string;
  sortOrder: string;
  isActive: boolean;
};

const emptyForm: FormState = {
  name: "",
  slug: "",
  slugTouched: false,
  tagline: "",
  description: "",
  category: "",
  icon: "",
  endpoint: "",
  authMode: "none",
  jwtSecret: "",
  jwtScopes: "",
  requiredPlan: "",
  freeDailyQuota: "",
  paidDailyQuota: "",
  sortOrder: "0",
  isActive: false,
};

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * Build a user-facing error message from a route error response. Zod
 * rejections come back as `{ error: "Validation failed", details: {
 * fieldErrors: { field: [msgs] } } }` — surface the per-field messages
 * ("slug: Use lowercase letters…") instead of the bare header.
 */
function extractErrorMessage(
  data: unknown,
  fallback: string,
): string {
  if (typeof data !== "object" || data === null) return fallback;
  const d = data as {
    error?: unknown;
    details?: { fieldErrors?: Record<string, unknown> };
  };
  const fieldErrors = d.details?.fieldErrors;
  if (fieldErrors && typeof fieldErrors === "object") {
    const parts = Object.entries(fieldErrors)
      .filter(([, msgs]) => Array.isArray(msgs) && (msgs as string[]).length > 0)
      .map(([field, msgs]) => `${field}: ${(msgs as string[]).join(", ")}`);
    if (parts.length > 0) return parts.join(" · ");
  }
  return typeof d.error === "string" && d.error ? d.error : fallback;
}

export function CatalogAdmin() {
  const [view, setView] = useState<"templates" | "reports">("templates");
  const [templates, setTemplates] = useState<PublicAgentTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [editingTemplate, setEditingTemplate] = useState<PublicAgentTemplate | null>(null);
  const editingId = editingTemplate?.id;
  // The action band (form validation + row mutation copy). Deliberately
  // separate from `listError`: a form lifecycle change or a successful
  // background refetch must never erase another surface's message (#582).
  const [error, setError] = useState<string | null>(null);
  // The list-load band, owned solely by fetchTemplates. Its Retry is the
  // failure's only recovery path, so no other surface clears it (#582).
  const [listError, setListError] = useState<string | null>(null);
  // Which surface last wrote `error` (the one action band). A row action
  // may clear its own stale copy, but not an open form's validation
  // message — and a form submit may replace a row's (#582). `formOpen`
  // alone cannot tell them apart when both coexist.
  const errorOwner = useRef<"form" | "row" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** The row whose publish/unpublish PATCH is in flight (#549). */
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const { formTest, rowTests, runFormTest, runRowTest, resetFormTest } =
    useTestResults();
  const [formOpen, setFormOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  // The open moderation queue (#415).
  const [reports, setReports] = useState<OpenReport[]>([]);
  const [reportsLoading, setReportsLoading] = useState(true);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportBusyId, setReportBusyId] = useState<string | null>(null);
  // The styled confirms' pending targets (#518) — captured at ask time
  // so a re-render can't flip the copy the admin is reading; null = no
  // ask open. The template delete carries the ask-time install count
  // the old confirm's blast-radius line was composed from.
  const [pendingDelete, setPendingDelete] = useState<{
    template: PublicAgentTemplate;
    installs: number;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** The template-delete ask's in-flight flag — see requestDelete. */
  const deleteAskInFlight = useRef(false);
  const [pendingTakedown, setPendingTakedown] = useState<OpenReport | null>(null);
  const [pendingUnpublish, setPendingUnpublish] = useState<{
    template: PublicAgentTemplate;
    source: "list" | "form";
  } | null>(null);

  const fetchTemplates = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/catalog?all=1");
      if (res.ok) {
        setTemplates(await res.json());
        setListError(null);
      } else {
        setListError("Couldn't load the templates.");
      }
    } catch {
      // A rejected list read (offline, reset connection) must not strand
      // the section on "Loading..." or escape as an unhandled rejection.
      setListError("Couldn't reach the server — please try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchReports = useCallback(async () => {
    setReportsLoading(true);
    try {
      const res = await fetch("/api/catalog/reports");
      if (res.ok) {
        setReports(await res.json());
        setReportError(null);
      } else {
        setReportError("Couldn't load the reports.");
      }
    } catch {
      setReportError("Couldn't reach the server — please try again.");
    } finally {
      setReportsLoading(false);
    }
  }, []);

  const fetchReportsRef = useRef(fetchReports);
  useEffect(() => {
    fetchReportsRef.current = fetchReports;
  }, [fetchReports]);

  const fetchRef = useRef(fetchTemplates);
  useEffect(() => {
    fetchRef.current = fetchTemplates;
  }, [fetchTemplates]);

  useEffect(() => {
    fetchRef.current();
    fetchReportsRef.current();
  }, []);

  // Bring the form into view when it opens or when the edit target
  // changes while it's already open.
  useEffect(() => {
    if (formOpen && view === "templates") {
      formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [formOpen, editingId, view]);

  const updateForm = (patch: Partial<FormState>) => {
    setForm((prev) => ({ ...prev, ...patch }));
    resetFormTest();
  };

  const startEdit = (template: PublicAgentTemplate) => {
    setEditingTemplate(template);
    setForm({
      name: template.name,
      slug: template.slug,
      slugTouched: true,
      tagline: template.tagline,
      description: template.description,
      category: template.category ?? "",
      icon: template.icon ?? "",
      endpoint: template.endpoint,
      authMode: template.authMode,
      // Never pre-fill secrets — blank submit preserves (see agents form).
      jwtSecret: "",
      jwtScopes: template.jwtScopes?.join(", ") ?? "",
      requiredPlan: template.requiredPlan ?? "",
      freeDailyQuota: template.freeDailyQuota != null ? String(template.freeDailyQuota) : "",
      paidDailyQuota: template.paidDailyQuota != null ? String(template.paidDailyQuota) : "",
      sortOrder: String(template.sortOrder),
      isActive: template.isActive,
    });
    setError(null);
    errorOwner.current = null;
    resetFormTest();
    setFormOpen(true);
  };

  const resetForm = () => {
    setForm(emptyForm);
    setEditingTemplate(null);
    setError(null);
    errorOwner.current = null;
    resetFormTest();
    setFormOpen(false);
  };

  // Header-button toggle: opening from closed starts a clean form;
  // closing (Cancel path) resets any in-progress edit.
  const toggleForm = () => {
    if (formOpen) {
      resetForm();
    } else {
      setError(null);
      errorOwner.current = null;
      setFormOpen(true);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || pendingUnpublish) return;
    if (editingTemplate?.isActive && !form.isActive) {
      setPendingUnpublish({ template: editingTemplate, source: "form" });
      return;
    }
    void saveTemplate();
  };

  const saveTemplate = async () => {
    setSubmitting(true);
    setError(null);
    // The form owns the band for the duration of this submit: a row
    // action must not clear the rejection copy it produces (#582).
    errorOwner.current = "form";

    // Clearable optional fields send explicit null when empty (blank
    // means "remove"), except jwtSecret which blank-preserves.
    const payload: Record<string, unknown> = {
      name: form.name,
      slug: form.slug,
      tagline: form.tagline,
      description: form.description,
      category: form.category || null,
      icon: form.icon || null,
      endpoint: form.endpoint,
      authMode: form.authMode,
      ...(form.jwtSecret ? { jwtSecret: form.jwtSecret } : {}),
      jwtScopes: form.jwtScopes.split(",").map((s) => s.trim()).filter(Boolean),
      requiredPlan: form.requiredPlan || null,
      freeDailyQuota:
        !form.requiredPlan && form.freeDailyQuota
          ? Number(form.freeDailyQuota)
          : null,
      // Unlike the free quota, a paid cap is valid on plan-gated agents
      // too (a Pro-only template can still cap its paid usage). The
      // "paid needs free on ungated templates" invariant is enforced
      // server-side by the zod refinement.
      paidDailyQuota: form.paidDailyQuota ? Number(form.paidDailyQuota) : null,
      sortOrder: Number(form.sortOrder) || 0,
      // A copy edit should preserve a publication change made by another admin.
      ...(!editingTemplate || editingTemplate.isActive !== form.isActive ? { isActive: form.isActive } : {}),
    };

    try {
      const url = editingId ? `/api/catalog/${editingId}` : "/api/catalog";
      const method = editingId ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(extractErrorMessage(data, `Request failed (${res.status})`));
        return;
      }
      // Reset before the refetch so the form's action band is clear: the
      // refetch owns only the list band, so a failed post-save refresh
      // keeps its own copy up and a successful one clears only that
      // (#582 split).
      resetForm();
      await fetchTemplates();
    } catch {
      // The create/update POST rejected (offline, reset connection): no
      // Response to parse, so surface the transport copy and leave the
      // form open with its values for a retry. The post-save refetch runs
      // after resetForm and catches its own failure, so it never reaches
      // here.
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleActive = async (template: PublicAgentTemplate) => {
    if (togglingId) return;
    setTogglingId(template.id);
    // Clear a stale band from this row action's OWN previous failure — a
    // form's validation copy is not ours to erase (#582). The success
    // path then leaves the form's message intact, and a retry can never
    // leave a now-false row error behind.
    if (errorOwner.current !== "form") {
      setError(null);
      errorOwner.current = null;
    }
    try {
      const res = await fetch(`/api/catalog/${template.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !template.isActive }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(extractErrorMessage(data, "Failed to update publish state"));
        errorOwner.current = "row";
        return;
      }
      await fetchTemplates();
    } catch {
      setError("Couldn't reach the server — please try again.");
      errorOwner.current = "row";
    } finally {
      setTogglingId(null);
    }
  };

  const requestToggleActive = (template: PublicAgentTemplate) => {
    if (togglingId || pendingUnpublish) return;
    if (template.isActive) {
      setPendingUnpublish({ template, source: "list" });
    } else {
      void handleToggleActive(template);
    }
  };

  const unpublishing = pendingUnpublish?.source === "form" ? submitting : togglingId !== null;
  const confirmUnpublish = async () => {
    if (!pendingUnpublish || unpublishing) return;
    if (pendingUnpublish.source === "form") await saveTemplate();
    else await handleToggleActive(pendingUnpublish.template);
    setPendingUnpublish(null);
  };

  const submitLabel = form.isActive
    ? editingTemplate?.isActive ? "Save changes" : "Publish template"
    : editingTemplate?.isActive ? "Unpublish and save" : "Save draft";

  /** The template-delete ask's copy (#518): names the victim AND, when
   *  the ask-time count saw installs, the documented blast-radius line
   *  (docs/catalog.md "Lifecycle rules") — installed copies are removed
   *  from those workspaces while past chats stay viewable. */
  const templateDeleteMessage = (name: string, installs: number) =>
    `Delete catalog template "${name}"?` +
    (installs > 0
      ? ` ${installs} workspace${installs === 1 ? " has" : "s have"} installed it — their installed copies will be removed from those workspaces (past chats stay viewable).`
      : "");

  /** The row's Delete click (#518): opens the styled confirm instead of
   *  the native `confirm()`. The blast-radius fetch is the ask's first
   *  half and runs BEFORE the dialog opens, so the copy the admin reads
   *  can't flip under them (the #501 ask-time-capture posture); a
   *  failed count fetch proceeds with the generic confirm. */
  const requestDelete = async (template: PublicAgentTemplate) => {
    // The ask is async (the count fetch below), so a second row's Delete
    // click inside the fetch window must not steal the pending slot from
    // the first — the native modal this replaces serialized asks, and a
    // pendingDelete state check can't see the in-flight window (state is
    // still null until the fetch lands), hence the ref.
    if (deleteAskInFlight.current || pendingDelete) return;
    deleteAskInFlight.current = true;
    try {
      let installs = 0;
      try {
        const detail = await fetch(`/api/catalog/${template.id}`);
        if (detail.ok) installs = (await detail.json()).installCount ?? 0;
      } catch {
        // Proceed with the generic confirm if the count fetch fails.
      }
      setPendingDelete({ template, installs });
    } finally {
      deleteAskInFlight.current = false;
    }
  };

  /** The dialog's confirmed Delete — the SAME delete mechanics the
   *  native confirm used to gate (#518 changes the ask, not the
   *  delete). The dialog stays up and locks while the round-trip is in
   *  flight, and closes on any outcome — an error surfaces on the
   *  section's error band behind the dismissed dialog. */
  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    // Clear any band left by this delete's OWN previous attempt (the
    // same posture as confirmTakedown/handleReportDismiss). An open
    // form's validation copy is not ours to clear (#582) — see the
    // `errorOwner` note above.
    if (errorOwner.current !== "form") {
      setError(null);
      errorOwner.current = null;
    }
    try {
      const res = await fetch(`/api/catalog/${pendingDelete.template.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(extractErrorMessage(data, "Delete failed"));
        errorOwner.current = "row";
        setPendingDelete(null);
        return;
      }
      if (editingId === pendingDelete.template.id) resetForm();
      setPendingDelete(null);
      await fetchTemplates();
    } catch {
      // The DELETE rejected (offline, reset connection): there is no
      // Response to parse, so the non-ok branch's extractErrorMessage
      // doesn't apply. Surface the same transport-failure copy the
      // takedown/dismiss handlers use, and close the dialog like every
      // other outcome (the finally lifts the busy lock, so the delete
      // can be retried). The post-delete refetch owns its own band now
      // (fetchTemplates catches), so it never reaches this catch.
      setError("Couldn't reach the server — please try again.");
      errorOwner.current = "row";
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const cancelDelete = () => {
    if (!deleting) setPendingDelete(null);
  };

  // Takedown from a report row (#518: the ask is the styled confirm,
  // the single-sourced #414 copy): the SAME DELETE
  // /api/agents/builder/[id]/publish endpoint every takedown affordance
  // uses (three authorities via canUnpublish; a platform admin passes
  // the moderation branch). The successful flip auto-resolves the
  // listing's open reports server-side ('taken_down') — one refetch
  // shows the report leaving the queue. The row's click only opens the
  // ask; the route fires on the dialog's confirmed "Take down".
  const requestTakedown = (report: OpenReport) => {
    if (!report.sourceAgentId || reportBusyId) return;
    setPendingTakedown(report);
  };

  const confirmTakedown = async () => {
    if (!pendingTakedown || reportBusyId) return;
    const report = pendingTakedown;
    setReportBusyId(report.id);
    setReportError(null);
    try {
      const res = await fetch(
        `/api/agents/builder/${report.sourceAgentId}/publish`,
        { method: "DELETE" },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setReportError(
          extractErrorMessage(data, `Takedown failed (${res.status})`),
        );
        return;
      }
      await fetchReports();
    } catch {
      setReportError("Couldn't reach the server — please try again.");
    } finally {
      setReportBusyId(null);
      setPendingTakedown(null);
    }
  };

  const cancelTakedown = () => {
    if (!reportBusyId) setPendingTakedown(null);
  };

  // Dismiss: the explicit no-action close (PATCH, status 'dismissed').
  // A 409 (another admin closed it first) surfaces as-is — the refetch
  // then shows the queue without the row.
  const handleReportDismiss = async (report: OpenReport) => {
    if (reportBusyId) return;
    setReportBusyId(report.id);
    setReportError(null);
    try {
      const res = await fetch(`/api/catalog/reports/${report.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "dismissed" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setReportError(
          extractErrorMessage(data, `Dismiss failed (${res.status})`),
        );
        return;
      }
      await fetchReports();
    } catch {
      setReportError("Couldn't reach the server — please try again.");
    } finally {
      setReportBusyId(null);
    }
  };

  return (
    <section className="mb-10">
      <div
        role="group"
        aria-label="Catalog management"
        className="mb-5 inline-flex flex-wrap gap-1 rounded-lg border border-zinc-200 p-1 dark:border-zinc-800"
      >
        {(["templates", "reports"] as const).map((area) => (
          <button
            key={area}
            type="button"
            aria-pressed={view === area}
            onClick={() => setView(area)}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${
              view === area
                ? "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-50"
                : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-50"
            }`}
          >
            {area === "templates" ? "Platform templates" : "Reports"}
            {area === "reports" && reports.length > 0 && ` (${reports.length})`}
          </button>
        ))}
      </div>

      {/* The open moderation queue (#415) — builder-origin listings only
          by construction (platform templates aren't reportable). Rows
          show reporter, reason + note, the listing, the filed date, and
          the two actions; a successful takedown auto-resolves the
          listing's open reports server-side, so one refetch shows the
          row leave. */}
      <section hidden={view !== "reports"} aria-labelledby="catalog-reports-heading">
        <h2 id="catalog-reports-heading" className="text-base font-semibold text-zinc-900 dark:text-zinc-50">
          Open reports ({reports.length})
        </h2>
        <p className="mb-4 mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          Review reports about listings published by workspace members.
        </p>
        {reportError && (
          <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {reportError}
          </div>
        )}
        {reportsLoading ? (
          <p className="text-sm text-zinc-400">Loading reports...</p>
        ) : reports.length === 0 ? (
          <p className="text-sm text-zinc-400">No open reports.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
            <table className="w-full text-left text-sm">
              <thead className="bg-zinc-100 text-xs uppercase tracking-wide text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400">
                <tr>
                  <th className="px-4 py-2">Reported by</th>
                  <th className="px-4 py-2">Reason</th>
                  <th className="px-4 py-2">Listing</th>
                  <th className="px-4 py-2">Filed</th>
                  <th className="px-4 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {reports.map((report) => (
                  <tr key={report.id} className="bg-white dark:bg-zinc-950">
                    <td className="px-4 py-3 text-zinc-900 dark:text-zinc-50">
                      {report.reporterName ?? "a workspace member"}
                    </td>
                    <td className="max-w-[260px] px-4 py-3 text-zinc-700 dark:text-zinc-300">
                      <span className="font-medium">{reasonLabel(report.reason)}</span>
                      {report.note && (
                        <span className="mt-0.5 block text-xs text-zinc-500 dark:text-zinc-400">
                          {report.note}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-zinc-700 dark:text-zinc-300">
                      {report.listingSlug ? (
                        <a
                          href={`/catalog#${report.listingSlug}`}
                          className="text-blue-600 hover:underline dark:text-blue-400"
                        >
                          {report.listingName ?? report.listingSlug}
                        </a>
                      ) : (
                        <span className="text-zinc-400">Unknown listing</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">
                      {new Date(report.createdAt).toLocaleString()}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      {report.sourceAgentId && (
                        <button
                          onClick={() => requestTakedown(report)}
                          // One action in flight blocks BOTH buttons on
                          // EVERY row (the handlers' `if (reportBusyId)
                          // return` guard makes them no-ops) — the UI
                          // never offers clicks that do nothing.
                          disabled={reportBusyId !== null}
                          className="mr-3 text-xs font-medium text-red-600 hover:underline disabled:opacity-50 dark:text-red-400"
                          title="Unpublish the listing (reversible — the author can republish any time); resolves this report"
                        >
                          {reportBusyId === report.id
                            ? "Working…"
                            : "Takedown listing"}
                        </button>
                      )}
                      <button
                        onClick={() => handleReportDismiss(report)}
                        disabled={reportBusyId !== null}
                        className="text-xs font-medium text-zinc-600 hover:underline disabled:opacity-50 dark:text-zinc-400"
                      >
                        Dismiss
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section hidden={view !== "templates"} aria-labelledby="platform-templates-heading">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="platform-templates-heading" className="text-base font-semibold text-zinc-900 dark:text-zinc-50">
              Platform templates <span className="font-normal text-zinc-500">({templates.length})</span>
            </h2>
            <p className="mt-1 max-w-lg text-sm text-zinc-600 dark:text-zinc-400">
              Curate agents for the catalog. Template edits apply to installed copies across workspaces.
            </p>
          </div>
          <button
            type="button"
            onClick={toggleForm}
            className="shrink-0 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            {formOpen ? "Close" : "+ New template"}
          </button>
        </div>

        {/* Two bands, two concerns (#582). The list-load band owns the
            load failure and its Retry: the failure is independent of the
            form, so the Retry stays available in every open/close
            sequence (the old formOpen gate let a close resurrect the
            false "No templates yet" claim) and only a successful
            fetchTemplates clears it. */}
        {listError && (
          <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {listError}
            <button
              type="button"
              onClick={() => void fetchTemplates()}
              disabled={loading}
              className="mt-3 rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 disabled:opacity-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-900"
            >
              Retry
            </button>
          </div>
        )}

        {/* The action band carries form-validation and row-mutation copy;
            it has no Retry (those surfaces keep their own controls). Both
            bands render when both concerns are live — they describe
            different things. */}
        {error && (
          <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error}
          </div>
        )}

        {formOpen && (
          <form
            ref={formRef}
            onSubmit={handleSubmit}
            aria-label={editingId ? "Edit platform template" : "New platform template"}
            className="mb-6 scroll-mt-4 space-y-4 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950"
          >
            <div className="grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
              <section aria-labelledby="template-listing-heading" className="min-w-0 space-y-4">
                <h3 id="template-listing-heading" className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                  Listing details
                </h3>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field label="Name" required>
                    <input
                      value={form.name}
                      onChange={(e) =>
                        updateForm({
                          name: e.target.value,
                          ...(form.slugTouched ? {} : { slug: slugify(e.target.value) }),
                        })
                      }
                      required
                      className={inputClass()}
                      placeholder="Flight Finder"
                    />
                  </Field>
                  <Field label="Slug" required hint="URL-safe id for shareable links (/catalog#slug)">
                    <input
                      value={form.slug}
                      onChange={(e) => updateForm({ slug: e.target.value, slugTouched: true })}
                      required
                      pattern="[a-z0-9]+(-[a-z0-9]+)*"
                      title="Lowercase letters, numbers, and dashes"
                      className={inputClass()}
                      placeholder="flight-finder"
                    />
                  </Field>
                </div>

                <Field
                  label="Tagline"
                  required
                  hint={`One-line summary shown on the catalog card · ${form.tagline.length}/200`}
                >
                  <input
                    value={form.tagline}
                    onChange={(e) => updateForm({ tagline: e.target.value })}
                    required
                    maxLength={200}
                    className={inputClass()}
                    placeholder="Find cheap flights across airlines"
                  />
                </Field>

                <Field
                  label="Description"
                  required
                  hint={`What the agent does, what to expect · ${form.description.length}/2000`}
                >
                  <textarea
                    value={form.description}
                    onChange={(e) => updateForm({ description: e.target.value })}
                    rows={2}
                    required
                    maxLength={2000}
                    className={inputClass()}
                    placeholder="What the agent does, what to expect."
                  />
                </Field>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field label="Category" hint="Optional grouping label">
                    <input
                      value={form.category}
                      onChange={(e) => updateForm({ category: e.target.value })}
                      className={inputClass()}
                      placeholder="Travel"
                    />
                  </Field>
                  <Field label="Icon" hint="Optional single emoji shown on the card">
                    <input
                      value={form.icon}
                      onChange={(e) => updateForm({ icon: e.target.value })}
                      className={inputClass()}
                      placeholder="✈️"
                    />
                  </Field>
                </div>
              </section>
              <section aria-label="Catalog card preview" className="min-w-0">
                <p className="mb-2 text-xs font-medium text-zinc-700 dark:text-zinc-300">Catalog card preview</p>
                <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
                  <CatalogCardCopy
                    name={form.name.trim() || "Agent name"}
                    icon={form.icon.trim()}
                    byline={form.category.trim()}
                    tagline={form.tagline.trim()}
                    description={form.description.trim()}
                    badge={form.requiredPlan && (
                      <span className="shrink-0 rounded-full bg-blue-600 px-2 py-0.5 text-[11px] font-medium text-white">
                        {form.requiredPlan === "pro" ? "Pro" : "Team"}
                      </span>
                    )}
                  />
                </div>
              </section>
            </div>

            <section aria-labelledby="template-connection-heading" className="space-y-4 border-t border-zinc-200 pt-4 dark:border-zinc-800">
              <h3 id="template-connection-heading" className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                Connection
              </h3>
              <Field label="Endpoint" required hint="full URL including port">
                <input
                  value={form.endpoint}
                  onChange={(e) => updateForm({ endpoint: e.target.value })}
                  required
                  type="url"
                  className={inputClass()}
                  placeholder="https://agents.example.com/flight-finder"
                />
              </Field>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field
                  label="Auth mode"
                  hint={
                    form.authMode === "jwt"
                      ? "Runtime mints a short-lived JWT per run, signed with the secret below"
                      : "No auth — user id is forwarded via forwardedProps.user_id"
                  }
                >
                  <select
                    value={form.authMode}
                    onChange={(e) => {
                      const authMode = e.target.value as TemplateAuthMode;
                      updateForm({ authMode, jwtSecret: "", jwtScopes: "" });
                    }}
                    className={inputClass()}
                  >
                    <option value="none">None (anonymous)</option>
                    <option value="jwt">JWT (HS256)</option>
                  </select>
                </Field>
                {form.authMode === "jwt" && (
                  <>
                    <Field
                      label="JWT secret"
                      hint={
                        editingTemplate?.hasJwtSecret
                          ? "Key set ✓ — leave blank to keep existing, type a new value to replace"
                          : "Shared HS256 secret (≥32 chars) — same value as the backend's JWT verification key."
                      }
                    >
                      <input
                        value={form.jwtSecret}
                        onChange={(e) => updateForm({ jwtSecret: e.target.value })}
                        type="password"
                        minLength={32}
                        className={inputClass()}
                        placeholder={
                          editingTemplate?.hasJwtSecret ? "(unchanged)" : "at least 32 characters"
                        }
                      />
                    </Field>
                    <Field
                      label="JWT scopes"
                      hint="Comma-separated. Only when the backend has authorization=True."
                    >
                      <input
                        value={form.jwtScopes}
                        onChange={(e) => updateForm({ jwtScopes: e.target.value })}
                        className={inputClass()}
                        placeholder="agents:run"
                      />
                    </Field>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => runFormTest(form.endpoint)}
                  disabled={formTest.status === "loading" || !form.endpoint}
                  className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  title="Checks whether the endpoint responds."
                >
                  {formTest.status === "loading" ? "Testing…" : "Test connection"}
                </button>
                <TestBadge result={formTest} successLabel="Endpoint reachable" />
              </div>
            </section>

            <details
              className="border-t border-zinc-200 pt-4 dark:border-zinc-800"
              onInvalid={(e) => {
                e.currentTarget.open = true;
              }}
            >
              <summary className="w-fit cursor-pointer text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                Advanced
              </summary>
              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
                <Field label="Required plan" hint="Gate the agent to a paid tier">
                  <select
                    value={form.requiredPlan}
                    onChange={(e) =>
                      // Picking a plan gate means there's no free tier — clear
                      // the quota field visually so a stale value can't be
                      // misread as "kept" (the payload clears it either way).
                      updateForm({
                        requiredPlan: e.target.value as FormState["requiredPlan"],
                        freeDailyQuota: "",
                      })
                    }
                    className={inputClass()}
                  >
                    <option value="">All plans</option>
                    <option value="pro">Pro and up</option>
                    <option value="team">Team only</option>
                  </select>
                </Field>
                <Field
                  label="Free daily quota"
                  hint={
                    form.requiredPlan
                      ? "Not applicable — plan-gated agents have no free tier"
                      : "Runs per user per rolling 24h on the Free plan (SaaS). Blank = unlimited."
                  }
                >
                  <input
                    value={form.freeDailyQuota}
                    onChange={(e) => updateForm({ freeDailyQuota: e.target.value })}
                    type="number"
                    min={1}
                    disabled={!!form.requiredPlan}
                    className={inputClass(!!form.requiredPlan)}
                    placeholder="unlimited"
                  />
                </Field>
                <Field
                  label="Paid daily quota"
                  hint="Runs per user per rolling 24h on Pro/Team (SaaS). Blank = unlimited. Applies to plan-gated agents too."
                >
                  <input
                    value={form.paidDailyQuota}
                    onChange={(e) => updateForm({ paidDailyQuota: e.target.value })}
                    type="number"
                    min={1}
                    className={inputClass()}
                    placeholder="e.g. 100"
                  />
                </Field>
                <Field label="Sort order" hint="Lower numbers appear first">
                  <input
                    value={form.sortOrder}
                    onChange={(e) => updateForm({ sortOrder: e.target.value })}
                    type="number"
                    min={0}
                    className={inputClass()}
                  />
                </Field>
              </div>
            </details>

            <label className="flex items-center gap-2 border-t border-zinc-200 pt-4 text-sm text-zinc-700 dark:border-zinc-800 dark:text-zinc-300">
              <input
                type="checkbox"
                checked={form.isActive}
                onChange={(e) => updateForm({ isActive: e.target.checked })}
                className="h-4 w-4 rounded border-zinc-300"
              />
              Published in the catalog
            </label>

            <div className="flex flex-wrap items-center gap-2 pt-2">
              <button
                type="submit"
                disabled={submitting}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {submitting ? "Saving…" : submitLabel}
              </button>
              <button
                type="button"
                onClick={resetForm}
                className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {loading ? (
          <p className="text-sm text-zinc-400">Loading...</p>
        ) : templates.length === 0 ? (
          // A failed load must never render the "No templates yet" claim
          // (the templates may exist) — the list-error band above owns the
          // failure and its Retry. Same no-false-empty rule as
          // app/agents/page.tsx:321-325, though that page swaps in a
          // dedicated error pane rather than keeping a band above the list.
          !listError &&
          // With the form open, "No templates yet — publish one" is both
          // redundant and odd next to a create error; the form is the
          // publish affordance (#582).
          !formOpen && (
            <div className="rounded-xl border border-dashed border-zinc-200 px-6 py-8 text-center dark:border-zinc-800">
              <p className="text-sm text-zinc-400">
                No templates yet. Create a draft to start a catalog listing.
              </p>
              {!formOpen && (
                <button
                  type="button"
                  onClick={toggleForm}
                  className="mt-3 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  Create your first template
                </button>
              )}
            </div>
          )
        ) : (
          <>
            {/* Desktop table — hidden below `md`, where the card list below
                takes over. Same breakpoint and same pair as the agents page
                (#633). The accessible name keeps the row actions scoped: in
                jsdom both surfaces render, so tests target the table here. */}
            <div className="hidden overflow-x-auto rounded-xl border border-zinc-200 lg:block dark:border-zinc-800">
              <table aria-label="Catalog templates" className="w-full text-left text-sm">
                <thead className="bg-zinc-100 text-xs uppercase tracking-wide text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400">
                  <tr>
                    <th className="px-3 py-2">Slug</th>
                    <th className="px-3 py-2">Name</th>
                    <th className="px-3 py-2">Endpoint</th>
                    <th className="px-3 py-2">Gate</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                  {templates.map((template) => {
                    const rowTest = rowTests[template.id] ?? { status: "idle" as TestStatus };
                    return (
                      <tr key={template.id} className="bg-white dark:bg-zinc-950">
                        <td className="whitespace-nowrap px-3 py-3 font-mono text-xs text-zinc-600 dark:text-zinc-400">
                          {template.slug}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 font-medium text-zinc-900 dark:text-zinc-50">
                          {template.icon && <span className="mr-1">{template.icon}</span>}
                          {template.name}
                        </td>
                        <td
                          className="max-w-[200px] truncate px-3 py-3 font-mono text-xs text-zinc-600 dark:text-zinc-400"
                          title={template.endpoint}
                        >
                          {template.endpoint}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-xs text-zinc-600 dark:text-zinc-400">
                          {gateLabel(template)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-xs">
                          {template.isActive ? (
                            <span className="text-green-600 dark:text-green-400">published</span>
                          ) : (
                            <span className="text-zinc-400">unpublished</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-right">
                          <TemplateActions
                            template={template}
                            rowTest={rowTest}
                            togglingId={togglingId}
                            onEdit={() => startEdit(template)}
                            onToggleActive={() => requestToggleActive(template)}
                            onTest={() => runRowTest(template.id, template.endpoint)}
                            onDelete={() => void requestDelete(template)}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile cards — one card per template, mirroring the agents
                page's list. The action cluster is the SAME component as the
                table's, so labels and the in-flight locks can't drift. */}
            <ul aria-label="Catalog template cards" className="space-y-3 lg:hidden">
              {templates.map((template) => {
                const rowTest = rowTests[template.id] ?? { status: "idle" as TestStatus };
                return (
                  <li
                    key={template.id}
                    className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium text-zinc-900 dark:text-zinc-50">
                          {template.icon && <span className="mr-1">{template.icon}</span>}
                          {template.name}
                        </p>
                        <p className="mt-0.5 font-mono text-xs text-zinc-600 dark:text-zinc-400">
                          {template.slug}
                        </p>
                      </div>
                      <span className="shrink-0 text-xs">
                        {template.isActive ? (
                          <span className="text-green-600 dark:text-green-400">published</span>
                        ) : (
                          <span className="text-zinc-400">unpublished</span>
                        )}
                      </span>
                    </div>
                    <p className="mt-2 truncate font-mono text-xs text-zinc-600 dark:text-zinc-400">
                      {template.endpoint}
                    </p>
                    <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                      Gate: {gateLabel(template)}
                    </p>
                    <div className="mt-3 border-t border-zinc-100 pt-3 dark:border-zinc-800">
                      <TemplateActions
                        template={template}
                        rowTest={rowTest}
                        togglingId={togglingId}
                        onEdit={() => startEdit(template)}
                        onToggleActive={() => requestToggleActive(template)}
                        onTest={() => runRowTest(template.id, template.endpoint)}
                        onDelete={() => void requestDelete(template)}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </section>

      {/* The template delete confirm (#518) — the shared styled dialog
          instead of the native `confirm()`: names the victim and, when
          the ask-time count saw installs, the documented blast-radius
          line, real Cancel/Delete buttons, Escape and backdrop dismiss
          = cancel, and the buttons lock while the DELETE round-trip is
          in flight. */}
      {pendingDelete && (
        <ConfirmDialog
          label={`Delete catalog template "${pendingDelete.template.name}"`}
          message={templateDeleteMessage(
            pendingDelete.template.name,
            pendingDelete.installs,
          )}
          confirmLabel="Delete"
          confirmingLabel="Deleting…"
          busy={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={cancelDelete}
        />
      )}

      {pendingUnpublish && (
        <ConfirmDialog
          label={`Unpublish "${pendingUnpublish.template.name}"`}
          message={`Unpublish "${pendingUnpublish.template.name}"? This hides the listing and stops new installs. Installed copies keep their past chats, and their runs pause until you publish the template again.`}
          confirmLabel={pendingUnpublish.source === "form" ? "Unpublish and save" : "Unpublish"}
          confirmingLabel="Unpublishing…"
          busy={unpublishing}
          onConfirm={() => void confirmUnpublish()}
          onCancel={() => setPendingUnpublish(null)}
        />
      )}

      {/* The takedown confirm (#518) — the same shell for the queue's
          second step (the row's click only opens the ask): the
          single-sourced #414 copy of record, verbatim, so card and
          queue stay word-for-word aligned. */}
      {pendingTakedown && (
        <ConfirmDialog
          label={`Take down "${pendingTakedown.listingName ?? "this listing"}"`}
          message={buildTakedownConfirmMessage(
            pendingTakedown.listingName ?? "this listing",
          )}
          confirmLabel="Take down"
          confirmingLabel="Taking down…"
          busy={reportBusyId !== null}
          onConfirm={() => void confirmTakedown()}
          onCancel={cancelTakedown}
        />
      )}
    </section>
  );
}

/**
 * The Gate value, single-sourced so the desktop table and the mobile card
 * can never print different strings (#633).
 */
function gateLabel(template: PublicAgentTemplate): string {
  if (template.requiredPlan) {
    return `${template.requiredPlan === "pro" ? "Pro+" : "Team"}${
      template.paidDailyQuota != null ? " · capped" : ""
    }`;
  }
  return template.freeDailyQuota != null ? "Free: daily limit" : "—";
}

/**
 * The row-action cluster (#633), shared by the desktop table cell and the
 * mobile card. Keeping one component means the every-row in-flight lock
 * on the publish toggle, the "Working…" label and the test badge cannot
 * drift between the two renderings.
 */
function TemplateActions({
  template,
  rowTest,
  togglingId,
  onEdit,
  onToggleActive,
  onTest,
  onDelete,
}: {
  template: PublicAgentTemplate;
  rowTest: TestResult;
  togglingId: string | null;
  onEdit: () => void;
  onToggleActive: () => void;
  onTest: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 lg:flex-nowrap">
      <button
        onClick={onEdit}
        className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
      >
        Edit
      </button>
      <button
        onClick={onToggleActive}
        // One toggle in flight blocks EVERY row's publish button (the
        // handler's `if (togglingId) return` guard makes the others
        // no-ops) — the UI never offers a click that does nothing (the
        // reports queue's posture above).
        disabled={togglingId !== null}
        className="text-xs font-medium text-zinc-600 hover:underline disabled:opacity-50 dark:text-zinc-400"
        title={
          template.isActive
            ? "Unpublish — hides from the catalog and pauses runs for everyone (reversible; past chats stay viewable)"
            : "Publish — makes it installable and resumes runs"
        }
      >
        {togglingId === template.id
          ? "Working…"
          : template.isActive
            ? "Unpublish"
            : "Publish"}
      </button>
      <button
        onClick={onTest}
        disabled={rowTest.status === "loading"}
        className="text-xs font-medium text-zinc-600 hover:underline disabled:opacity-50 dark:text-zinc-400"
        title="Checks whether the endpoint responds."
      >
        {rowTest.status === "loading" ? "Testing..." : "Test"}
      </button>
      <button
        onClick={onDelete}
        className="text-xs font-medium text-red-600 hover:underline dark:text-red-400"
      >
        Delete
      </button>
      <TestBadge result={rowTest} successLabel="Endpoint reachable" inline />
    </div>
  );
}

function Field({
  label,
  hint,
  required,
  children,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
        {label}
        {required && <span className="ml-0.5 text-red-500">*</span>}
      </span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-zinc-400">{hint}</span>}
    </label>
  );
}

function inputClass(disabled = false): string {
  return [
    "w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm text-zinc-900 outline-none transition-colors",
    "focus:border-blue-500 focus:ring-1 focus:ring-blue-500",
    "dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50",
    disabled ? "opacity-60" : "",
  ].join(" ");
}
