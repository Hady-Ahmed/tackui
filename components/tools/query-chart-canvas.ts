import type { Theme } from "@/lib/theme";
import { viewRows, type ChartView } from "@/lib/tools/chart-view";
import type { QueryChartSpec } from "@/lib/tools/query-result";

const palettes = {
  light: { paper: "#ffffff", ink: "#3f3f46", grid: "#e4e4e7", series: ["#2563eb", "#be185d", "#047857", "#a16207", "#7c3aed", "#0e7490"] },
  dark: { paper: "#18181b", ink: "#d4d4d8", grid: "#3f3f46", series: ["#60a5fa", "#f472b6", "#34d399", "#fbbf24", "#a78bfa", "#22d3ee"] },
};

export const chartHeight = 260;

export interface ChartSeries {
  label: string;
  values: (number | null)[];
}

export function chartColors(theme: Theme) {
  return palettes[theme];
}

export function chartPlot(width: number) {
  return { left: 60, top: 16, bottom: chartHeight - 48, width: Math.max(1, width - 74) };
}

const compactNumber = new Intl.NumberFormat(undefined, { notation: "compact", maximumSignificantDigits: 3 });

export function chartValueScale(kind: QueryChartSpec["kind"], series: ChartSeries[], view: ChartView["values"]) {
  const values = series.flatMap((item) => item.values.filter((value) => value !== null));
  const magnitude = Math.max(0, ...values.map(Math.abs)) || 1;
  const scaled = values.map((value) => value / magnitude);
  let low = Math.min(...scaled);
  let high = Math.max(...scaled);
  if (kind === "bar" || low === high) {
    low = Math.min(low, 0);
    high = Math.max(high, 0);
  }
  if (low === high) high = 1;
  const fullSpan = high - low;
  const top = high - fullSpan * view.start;
  const span = fullSpan * view.span;
  const at = (fraction: number) => Math.max(low, Math.min(high, top - fraction * span)) * magnitude;
  const endMagnitude = Math.max(Math.abs(at(0)), Math.abs(at(1)));
  const step = span / 4 * magnitude;
  const digits = step > 0 && endMagnitude > 0
    ? Math.max(3, Math.min(17, Math.ceil(Math.log10(endMagnitude) - Math.log10(step)) + 1))
    : 3;
  const formatter = digits <= 3 ? compactNumber : new Intl.NumberFormat(undefined, {
    notation: "compact", maximumSignificantDigits: digits,
  });
  return {
    at,
    fraction: (value: number) => (top - value / magnitude) / span,
    format: (value: number) => {
      const absolute = Math.abs(value);
      return absolute > 1e12 || (absolute > 0 && absolute < 0.001)
        ? value.toExponential(digits - 1)
        : formatter.format(value);
    },
  };
}

function fitLabel(context: CanvasRenderingContext2D, value: string, maxWidth: number) {
  if (value.length <= 60 && context.measureText(value).width <= maxWidth) return value;
  const label = Array.from(value.slice(0, 60));
  while (label.length && context.measureText(label.join("") + "…").width > maxWidth) label.pop();
  return label.join("") + "…";
}

export function paintQueryChart(context: CanvasRenderingContext2D, {
  width, theme, kind, categoryLabel, categories, series, visibility, view, valueScale,
}: {
  width: number;
  theme: Theme;
  kind: QueryChartSpec["kind"];
  categoryLabel: string;
  categories: string[];
  series: ChartSeries[];
  visibility: boolean[];
  view: ChartView;
  valueScale: ReturnType<typeof chartValueScale>;
}) {
  const colors = chartColors(theme);
  const plot = chartPlot(width);
  const plotHeight = plot.bottom - plot.top;
  const active = series.flatMap((item, index) => visibility[index] ? [{ item, color: colors.series[index] }] : []);
  const y = (value: number) => plot.top + valueScale.fraction(value) * plotHeight;
  const slotWidth = plot.width / view.rows.span;
  const x = (row: number) => plot.left + (row + 0.5 - view.rows.start) * slotWidth;

  context.fillStyle = colors.paper;
  context.fillRect(0, 0, width, chartHeight);
  context.font = "12px system-ui, sans-serif";
  context.textBaseline = "middle";
  const { first, last } = viewRows(view.rows, categories.length);

  if (!active.length) {
    context.fillStyle = colors.ink;
    context.textAlign = "center";
    context.fillText("Select a series to show it here.", width / 2, chartHeight / 2);
    return;
  }

  context.strokeStyle = colors.grid;
  context.fillStyle = colors.ink;
  context.lineWidth = 1;
  context.textAlign = "right";
  for (let step = 0; step <= 4; step += 1) {
    const position = plot.top + step / 4 * plotHeight;
    const value = valueScale.at(step / 4);
    context.beginPath();
    context.moveTo(plot.left, position);
    context.lineTo(plot.left + plot.width, position);
    context.stroke();
    context.fillText(valueScale.format(value), plot.left - 8, position, plot.left - 12);
  }

  context.save();
  context.beginPath();
  context.rect(plot.left, plot.top, plot.width, plotHeight);
  context.clip();
  for (const [index, { item, color }] of active.entries()) {
    context.fillStyle = color;
    context.strokeStyle = color;
    if (kind === "bar") {
      const groupWidth = Math.min(slotWidth * 0.78, 86);
      const barWidth = groupWidth / active.length;
      const baseline = y(0);
      item.values.forEach((value, row) => {
        if (value === null) return;
        const point = y(value);
        context.fillRect(x(row) - groupWidth / 2 + index * barWidth, Math.min(point, baseline),
          Math.max(1, barWidth - 1), Math.max(1, Math.abs(point - baseline)));
      });
    } else {
      context.lineWidth = 2;
      context.beginPath();
      item.values.forEach((value, row) => {
        if (value === null) return;
        if (row === 0 || item.values[row - 1] === null) context.moveTo(x(row), y(value));
        else context.lineTo(x(row), y(value));
      });
      context.stroke();
      item.values.forEach((value, row) => {
        if (value === null) return;
        context.beginPath();
        context.arc(x(row), y(value), 3, 0, Math.PI * 2);
        context.fill();
      });
    }
  }
  context.restore();

  context.fillStyle = colors.ink;
  context.textAlign = "center";
  const every = Math.ceil(74 / slotWidth);
  for (let row = first; row <= last; row += every) {
    const center = x(row);
    if (center < plot.left || center > plot.left + plot.width) continue;
    const maxWidth = Math.min(135, every * slotWidth - 6, 2 * Math.min(center - 4, width - 4 - center));
    if (maxWidth >= 12) context.fillText(fitLabel(context, categories[row], maxWidth), center, plot.bottom + 16);
  }
  context.fillText(fitLabel(context, categoryLabel, plot.width), plot.left + plot.width / 2, chartHeight - 12);
}

export function chartExportCanvas(
  chart: HTMLCanvasElement, width: number, title: string, visibleSeries: { label: string; color: string }[], theme: Theme,
) {
  const colors = chartColors(theme);
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.font = "12px system-ui, sans-serif";
  let x = 16;
  let y = 51;
  const labels = visibleSeries.map(({ label, color }) => {
    const text = fitLabel(context, label, width - 54);
    const length = context.measureText(text).width + 34;
    if (x > 16 && x + length > width) {
      y += 22;
      x = 16;
    }
    const item = { text, color, x, y };
    x += length;
    return item;
  });
  const headerHeight = labels.length ? y + 13 : 40;
  const ratio = chart.width / width;
  canvas.width = chart.width;
  canvas.height = Math.ceil((headerHeight + chartHeight) * ratio);
  context.scale(ratio, ratio);
  context.fillStyle = colors.paper;
  context.fillRect(0, 0, width, headerHeight + chartHeight);
  context.textBaseline = "middle";
  context.fillStyle = colors.ink;
  context.font = "600 16px system-ui, sans-serif";
  context.fillText(title, 16, 24, width - 32);
  context.font = "12px system-ui, sans-serif";
  for (const item of labels) {
    context.fillStyle = item.color;
    context.fillRect(item.x, item.y - 4, 8, 8);
    context.fillStyle = colors.ink;
    context.fillText(item.text, item.x + 14, item.y);
  }
  context.drawImage(chart, 0, headerHeight, width, chartHeight);
  return canvas;
}
