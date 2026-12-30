export type ChartView = { start: number; count: number };

export function moveChartView(view: ChartView, total: number, scale: number, from: number, to = from): ChartView {
  const count = Math.max(1, Math.min(total, view.count * scale));
  const start = Math.max(0, Math.min(total - count, view.start + from * view.count - to * count));
  return { start, count };
}

export function viewRows(view: ChartView, total: number) {
  return {
    first: Math.floor(view.start + 1e-6),
    last: Math.min(total - 1, Math.ceil(view.start + view.count - 1e-6) - 1),
  };
}
