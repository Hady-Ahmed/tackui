import Link from "next/link";

export type AdminTab = "catalog" | "models" | "tools" | "mcp-servers" | "users";

const ADMIN_SECTIONS: { tab: AdminTab; href: string; label: string }[] = [
  { tab: "catalog", href: "/admin", label: "Catalog" },
  { tab: "models", href: "/admin?tab=models", label: "Models" },
  { tab: "tools", href: "/admin?tab=tools", label: "Tools" },
  { tab: "mcp-servers", href: "/admin?tab=mcp-servers", label: "MCP servers" },
  { tab: "users", href: "/admin?tab=users", label: "Users" },
];

/**
 * The platform-admin tab bar (#634/#635). These are real in-page tabs,
 * not links to other pages: both the Models and Tools tabs render the
 * same `PlatformAdmin` body under the admin page's header, gate and
 * loading logic. Tabs are plain links so the active surface is
 * shareable/bookmarkable; the page derives the active tab from the query
 * string.
 */
export function AdminNav({ active }: { active: AdminTab }) {
  return (
    <nav
      aria-label="Admin sections"
      className="mb-8 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-zinc-200 dark:border-zinc-800"
    >
      {ADMIN_SECTIONS.map((section) => {
        const isActive = section.tab === active;
        return (
          <Link
            key={section.tab}
            href={section.href}
            aria-current={isActive ? "page" : undefined}
            scroll={false}
            className={`shrink-0 border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
              isActive
                ? "border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400"
                : "border-transparent text-zinc-500 hover:border-zinc-300 hover:text-zinc-800 dark:text-zinc-400 dark:hover:border-zinc-600 dark:hover:text-zinc-200"
            }`}
          >
            {section.label}
          </Link>
        );
      })}
    </nav>
  );
}
