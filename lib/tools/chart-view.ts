export type ChartPoint = { x: number; y: number };
type AxisView = { start: number; span: number };
export type ChartView = { rows: AxisView; values: AxisView };
export type ChartSelection = { left: number; right: number; top: number; bottom: number };

export const MIN_VALUE_SPAN = 0.01;

export function fullChartView(total: number): ChartView {
  return { rows: { start: 0, span: total }, values: { start: 0, span: 1 } };
}

function moveAxis(view: AxisView, limit: number, minSpan: number, scale: number, from: number, to: number): AxisView {
  const span = Math.max(minSpan, Math.min(limit, view.span * scale));
  const delta = from * view.span - to * span;
  const start = Math.max(0, Math.min(limit - span, view.start + delta));
  return start === view.start && span === view.span ? view : { start, span };
}

export function moveChartView(view: ChartView, total: number, scale: number, from: ChartPoint, to = from): ChartView {
  return {
    rows: moveAxis(view.rows, total, 1, scale, from.x, to.x),
    values: moveAxis(view.values, 1, MIN_VALUE_SPAN, scale, from.y, to.y),
  };
}

export function viewRows(view: AxisView, total: number) {
  return {
    first: Math.floor(view.start + 1e-6),
    last: Math.min(total - 1, Math.ceil(view.start + view.span - 1e-6) - 1),
  };
}

function clampFraction(value: number) {
  return Math.max(0, Math.min(1, value));
}

export function chartSelection(from: ChartPoint, to: ChartPoint, width: number, height: number): ChartSelection | undefined {
  const left = clampFraction(Math.min(from.x, to.x));
  const right = clampFraction(Math.max(from.x, to.x));
  const top = clampFraction(Math.min(from.y, to.y));
  const bottom = clampFraction(Math.max(from.y, to.y));
  const selectRows = (right - left) * width >= 8;
  const selectValues = (bottom - top) * height >= 8;
  if (!selectRows && !selectValues) return undefined;
  return {
    left: selectRows ? left : 0,
    right: selectRows ? right : 1,
    top: selectValues ? top : 0,
    bottom: selectValues ? bottom : 1,
  };
}

export function selectChartRange(view: ChartView, total: number, box: ChartSelection): ChartView {
  const { first, last } = viewRows({
    start: view.rows.start + box.left * view.rows.span,
    span: (box.right - box.left) * view.rows.span,
  }, total);
  const span = last - first + 1;
  return {
    rows: span < view.rows.span ? { start: first, span } : view.rows,
    values: box.top === 0 && box.bottom === 1
      ? view.values
      : moveAxis(view.values, 1, MIN_VALUE_SPAN, box.bottom - box.top, (box.top + box.bottom) / 2, 0.5),
  };
}
