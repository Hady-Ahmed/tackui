import Link from "next/link";

const sections = [
  { id: "knowledge", href: "/knowledge", label: "Knowledge bases" },
  { id: "sources", href: "/app/data-sources", label: "Data sources" },
] as const;

export function WorkspaceDataNav({ current }: { current: (typeof sections)[number]["id"] }) {
  return (
    <nav aria-label="Workspace data" className="flex gap-5 border-b border-zinc-200 dark:border-zinc-800">
      {sections.map(({ id, href, label }) => (
        <Link key={id} href={href} aria-current={id === current ? "page" : undefined}
          className="flex min-h-11 items-center border-b-2 border-transparent text-sm font-medium text-zinc-600 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-blue-500 aria-[current=page]:border-blue-600 aria-[current=page]:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 dark:aria-[current=page]:text-zinc-100">
          {label}
        </Link>
      ))}
    </nav>
  );
}
