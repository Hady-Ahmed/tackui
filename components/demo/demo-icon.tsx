export type DemoIconName =
  | "shop" | "chat" | "mission" | "builder" | "catalog" | "arrow" | "send"
  | "document" | "spreadsheet" | "slides" | "code" | "chart" | "trend"
  | "search" | "image" | "mail" | "check" | "plug";

const paths: Record<DemoIconName, string> = {
  shop: "M3 9v9h14V9M2 9l2-5h12l2 5M2 9c0 2 4 2 4 0 0 2 4 2 4 0 0 2 4 2 4 0 0 2 4 2 4 0M8 18v-4h4v4",
  chat: "M16.5 9.5a6.5 6.5 0 0 1-9.5 5.8L3.5 16.5l1.2-3.5A6.5 6.5 0 1 1 16.5 9.5Z",
  mission: "M10 2.5a7.5 7.5 0 1 0 7.5 7.5M10 6.5a3.5 3.5 0 1 0 3.5 3.5m-3.5 0 6-6m0 0V2m0 2h2.5",
  builder: "M3 5h14M3 10h14M3 15h14M7 3v4m6 1v4m-5 1v4",
  catalog: "M3.5 3.5h5v5h-5zM11.5 3.5h5v5h-5zM3.5 11.5h5v5h-5zM11.5 11.5h5v5h-5z",
  arrow: "M4 10h11m-4-4 4 4-4 4",
  send: "M10 16V4m-5 5 5-5 5 5",
  document: "M5 2.5h7l3 3V17.5H5zM12 2.5v4h3M8 10h4m-4 3h4",
  spreadsheet: "M3 4h14v12H3zM3 8h14M3 12h14M9 8v8",
  slides: "M3 4h14v10H3zM10 14v3m-3 0h6M6 7h8m-8 3h5",
  code: "m6 6-4 4 4 4m8-8 4 4-4 4M11.5 4l-3 12",
  chart: "M3 3v14h14M7 13V9m4 4V5m4 8V7",
  trend: "M3 3v14h14M6 12l4-4 3 2 4-5",
  search: "M13.5 8.5a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 12l4.5 4.5",
  image: "M3 4h14v12H3zM3 14l4-4 3 3 3-3 4 4M13 7h.1",
  mail: "M3 5h14v10H3zM3 5l7 6 7-6",
  check: "m4 10 4 4 8-8",
  plug: "M6 8h8v3a4 4 0 0 1-8 0zM8 4v4m4-4v4m-2 7v3",
};

export function DemoIcon({ name, className = "size-4" }: { name: DemoIconName; className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d={paths[name]} />
    </svg>
  );
}
