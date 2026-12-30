"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useTheme } from "@/lib/theme";
import { chartSelection, fullChartView, MIN_VALUE_SPAN, moveChartView, selectChartRange, viewRows, type ChartPoint, type ChartSelection } from "@/lib/tools/chart-view";
import { chartNumber, queryCellText, type QueryChartSpec, type QueryResult } from "@/lib/tools/query-result";
import { chartColors, chartExportCanvas, chartHeight, chartPlot, chartValueScale, paintQueryChart } from "./query-chart-canvas";

export const chartButton = "inline-flex min-h-9 items-center rounded-md border border-zinc-300 px-2.5 py-1 text-xs font-medium text-zinc-800 enabled:cursor-pointer enabled:hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-100 dark:enabled:hover:bg-zinc-800";

const controlIcons = {
  zoomIn: "M11 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-1 3 4 4M5.5 8h3M7 6.5v3",
  zoomOut: "M11 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-1 3 4 4M5.5 8h3",
  reset: "M2.5 7A5.5 5.5 0 1 1 4 12m-1.5-8.5V7H6",
  select: "M2 5V2h3m6 0h3v3m0 6v3h-3m-6 0H2v-3m3-3h6M8 5v6",
  pan: "M8 2v12M2 8h12M6 4l2-2 2 2M6 12l2 2 2-2M4 6 2 8l2 2m8-4 2 2-2 2",
};

const center = { x: 0.5, y: 0.5 };
const origin = { x: 0, y: 0 };
const panOffsets: Record<string, ChartPoint> = {
  ArrowLeft: { x: -0.25, y: 0 },
  ArrowRight: { x: 0.25, y: 0 },
  ArrowUp: { x: 0, y: -0.25 },
  ArrowDown: { x: 0, y: 0.25 },
};

function plotFraction(point: ChartPoint, plot: ReturnType<typeof chartPlot>): ChartPoint {
  return { x: (point.x - plot.left) / plot.width, y: (point.y - plot.top) / (plot.bottom - plot.top) };
}

function inPlot({ x, y }: ChartPoint) {
  return x >= 0 && x < 1 && y >= 0 && y <= 1;
}

function midpoint(point: ChartPoint, other?: ChartPoint): ChartPoint {
  return other ? { x: (point.x + other.x) / 2, y: (point.y + other.y) / 2 } : point;
}

function ChartControl({ icon, label, disabled, pressed, onClick }: {
  icon: keyof typeof controlIcons;
  label: string;
  disabled: boolean;
  pressed?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" aria-label={label} title={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}
      className="grid size-9 place-items-center rounded-md text-zinc-700 enabled:cursor-pointer enabled:hover:bg-zinc-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-40 aria-pressed:bg-blue-100 aria-pressed:text-blue-800 dark:text-zinc-200 dark:enabled:hover:bg-zinc-800 dark:focus-visible:outline-blue-400 dark:aria-pressed:bg-blue-950 dark:aria-pressed:text-blue-300">
      <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d={controlIcons[icon]} />
      </svg>
    </button>
  );
}

export function downloadQueryFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function QueryChart({ chart, rows, labels }: {
  chart: QueryChartSpec;
  rows: QueryResult["rows"];
  labels: Map<string, string>;
}) {
  const { theme } = useTheme();
  const titleId = useId();
  const helpId = useId();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pointers = useRef(new Map<number, ChartPoint>());
  const selectionStart = useRef<{ id: number; anchor: ChartPoint } | null>(null);
  const [width, setWidth] = useState(0);
  const [view, setView] = useState(() => fullChartView(rows.length));
  const [selectMode, setSelectMode] = useState(false);
  const [selection, setSelection] = useState<ChartSelection>();
  const [visible, setVisible] = useState(() => chart.series.map(() => true));
  const [hover, setHover] = useState<{ point: ChartPoint; row: number }>();
  const [exportFailed, setExportFailed] = useState(false);
  const total = rows.length;
  const colors = chartColors(theme);
  const series = useMemo(() => chart.series.map((key) => ({
    label: labels.get(key) ?? key,
    values: rows.map((row) => chartNumber(row[key])),
  })), [chart.series, labels, rows]);
  const categories = useMemo(() => rows.map((row) => queryCellText(row[chart.x])), [chart.x, rows]);
  const valueScale = useMemo(() => chartValueScale(chart.kind, series, view.values), [chart.kind, series, view.values]);
  const { first, last } = viewRows(view.rows, total);
  const valuesZoomed = view.values.span < 1;
  const canPan = view.rows.span < total || valuesZoomed;
  const canZoomIn = view.rows.span > 1 || view.values.span > MIN_VALUE_SPAN;
  const selecting = canZoomIn && (!canPan || selectMode);
  const plot = chartPlot(width);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(chartHeight * ratio);
    const context = canvas.getContext("2d");
    if (!context) return;
    context.scale(canvas.width / width, canvas.height / chartHeight);
    paintQueryChart(context, {
      width, theme, kind: chart.kind, categoryLabel: labels.get(chart.x) ?? chart.x,
      categories, series, visibility: visible, view, valueScale,
    });
  }, [width, theme, chart.kind, chart.x, categories, labels, series, visible, view, valueScale]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      if (pointers.current.size || event.deltaY === 0 || (event.deltaY < 0 ? !canZoomIn : !canPan)) return;
      const bounds = canvas.getBoundingClientRect();
      const plot = chartPlot(bounds.width);
      const anchor = plotFraction({ x: event.clientX - bounds.left, y: event.clientY - bounds.top }, plot);
      if (!inPlot(anchor)) return;
      event.preventDefault();
      const units = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      const exponent = Math.max(-1, Math.min(1, event.deltaY * units * 0.004));
      setView((current) => moveChartView(current, total, Math.exp(exponent), anchor));
      setHover(undefined);
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [total, canPan, canZoomIn]);

  function pointerPosition(event: ReactPointerEvent<HTMLCanvasElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const plot = chartPlot(bounds.width);
    const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    return { point, plot, anchor: plotFraction(point, plot) };
  }

  function startPointer(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    const { point, anchor } = pointerPosition(event);
    if (!inPlot(anchor)) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (pointers.current.size) {
      selectionStart.current = null;
      setSelection(undefined);
    } else if (selecting) {
      selectionStart.current = { id: event.pointerId, anchor };
    }
    pointers.current.set(event.pointerId, point);
    setHover(undefined);
  }

  function movePointer(event: ReactPointerEvent<HTMLCanvasElement>) {
    const { point, plot, anchor } = pointerPosition(event);
    const previous = pointers.current.get(event.pointerId);
    if (previous) {
      pointers.current.set(event.pointerId, point);
      if (selectionStart.current?.id === event.pointerId) {
        setSelection(chartSelection(selectionStart.current.anchor, anchor, plot.width, plot.bottom - plot.top));
        return;
      }
      const other = Array.from(pointers.current.entries()).find(([id]) => id !== event.pointerId)?.[1];
      const oldDistance = other ? Math.hypot(previous.x - other.x, previous.y - other.y) : 1;
      const newDistance = other ? Math.hypot(point.x - other.x, point.y - other.y) : 1;
      const from = plotFraction(midpoint(previous, other), plot);
      const to = plotFraction(midpoint(point, other), plot);
      const scale = Math.max(1, oldDistance) / Math.max(1, newDistance);
      setView((current) => moveChartView(current, total, scale, from, to));
      return;
    }
    if (pointers.current.size || !inPlot(anchor) || !visible.some(Boolean)) {
      setHover(undefined);
      return;
    }
    setHover({ point, row: Math.min(total - 1, Math.floor(view.rows.start + anchor.x * view.rows.span)) });
  }

  function clearPointer(id: number) {
    pointers.current.delete(id);
    if (selectionStart.current?.id !== id) return;
    selectionStart.current = null;
    setSelection(undefined);
  }

  function finishPointer(event: ReactPointerEvent<HTMLCanvasElement>) {
    const start = selectionStart.current;
    if (start?.id === event.pointerId) {
      const { anchor, plot } = pointerPosition(event);
      const box = chartSelection(start.anchor, anchor, plot.width, plot.bottom - plot.top);
      if (box) {
        setView((current) => selectChartRange(current, total, box));
        setSelectMode(false);
      }
    }
    clearPointer(event.pointerId);
  }

  function changeDragMode(select: boolean) {
    setSelectMode(select && canPan);
    setHover(undefined);
  }

  function zoom(scale: number) {
    setView((current) => moveChartView(current, total, scale, center));
    setHover(undefined);
  }

  function reset() {
    setView(fullChartView(total));
    setSelectMode(false);
    setHover(undefined);
  }

  function exportPng() {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0) return;
    setExportFailed(false);
    const legend = series.flatMap(({ label }, index) => visible[index] ? [{ label, color: colors.series[index] }] : []);
    const exportCanvas = chartExportCanvas(canvas, width, chart.title, legend, theme);
    if (!exportCanvas) {
      setExportFailed(true);
      return;
    }
    exportCanvas.toBlob((blob) => {
      if (blob) downloadQueryFile(blob, "query-chart.png");
      else setExportFailed(true);
    }, "image/png");
  }

  return (
    <figure aria-labelledby={titleId} className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <figcaption id={titleId} className="min-w-0 wrap-anywhere text-sm font-semibold">{chart.title}</figcaption>
        <button type="button" className={chartButton} onClick={exportPng} disabled={!width}>Download PNG</button>
      </div>
      {exportFailed && <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">Could not download the chart image. Try again.</p>}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex items-center gap-1">
          <div role="group" aria-label="Chart zoom controls" className="flex items-center">
            <ChartControl icon="zoomIn" label="Zoom in" disabled={!canZoomIn} onClick={() => zoom(0.7)} />
            <ChartControl icon="zoomOut" label="Zoom out" disabled={!canPan} onClick={() => zoom(1 / 0.7)} />
            <ChartControl icon="reset" label="Reset view" disabled={!canPan} onClick={reset} />
          </div>
          <div role="group" aria-label="Chart drag mode" className="flex items-center border-s border-zinc-200 ps-1 dark:border-zinc-700">
            <ChartControl icon="select" label="Select zoom range" disabled={!canZoomIn} pressed={selecting} onClick={() => changeDragMode(true)} />
            <ChartControl icon="pan" label="Pan" disabled={!canPan} pressed={canPan && !selecting} onClick={() => changeDragMode(false)} />
          </div>
        </div>
        <output aria-live="polite" className="text-xs text-zinc-500 dark:text-zinc-400">
          {first === last ? `Row ${first + 1}` : `Rows ${first + 1}–${last + 1}`} of {total}
          {valuesZoomed && ` · Y-axis ${valueScale.format(valueScale.at(1))} to ${valueScale.format(valueScale.at(0))}`}
        </output>
      </div>
      <div className="relative mt-2 overflow-hidden rounded-md border border-zinc-200 dark:border-zinc-800">
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={chart.kind === "bar" ? "Bar chart" : "Line chart"}
          aria-describedby={helpId}
          tabIndex={0}
          className={`block h-[260px] w-full touch-none focus-visible:outline-2 focus-visible:-outline-offset-2 ${selecting ? "cursor-crosshair" : canPan ? "cursor-grab active:cursor-grabbing" : ""}`}
          onPointerDown={startPointer}
          onPointerMove={movePointer}
          onPointerUp={finishPointer}
          onPointerCancel={(event) => clearPointer(event.pointerId)}
          onLostPointerCapture={(event) => clearPointer(event.pointerId)}
          onPointerLeave={() => setHover(undefined)}
          onKeyDown={(event) => {
            switch (event.key) {
              case "ArrowLeft":
              case "ArrowUp":
              case "ArrowDown":
              case "ArrowRight": {
                event.preventDefault();
                setView((current) => moveChartView(current, total, 1, panOffsets[event.key], origin));
                setHover(undefined);
                break;
              }
              case "+":
              case "=":
                event.preventDefault();
                zoom(0.7);
                break;
              case "-":
                event.preventDefault();
                zoom(1 / 0.7);
                break;
              case "Home":
                event.preventDefault();
                reset();
                break;
              case "Escape": {
                const start = selectionStart.current;
                if (start) {
                  clearPointer(start.id);
                  event.currentTarget.releasePointerCapture(start.id);
                }
                changeDragMode(false);
                break;
              }
            }
          }}
        />
        {selection && (
          <div aria-hidden="true" className="pointer-events-none absolute border border-blue-500 bg-blue-500/20 dark:border-blue-400 dark:bg-blue-400/25"
            style={{
              left: plot.left + selection.left * plot.width,
              top: plot.top + selection.top * (plot.bottom - plot.top),
              width: (selection.right - selection.left) * plot.width,
              height: (selection.bottom - selection.top) * (plot.bottom - plot.top),
            }}
          />
        )}
        {hover && (
          <div
            role="tooltip"
            className="pointer-events-none absolute z-10 w-max max-w-48 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs shadow-sm dark:border-zinc-700 dark:bg-zinc-900"
            style={{ left: Math.max(4, Math.min(hover.point.x + 12, width - 198)), top: Math.min(hover.point.y + 10, 126) }}
          >
            <p className="truncate font-semibold">{queryCellText(rows[hover.row][chart.x])}</p>
            {series.map(({ label }, index) => visible[index] && (
              <p key={chart.series[index]} className="truncate">
                {label} · {queryCellText(rows[hover.row][chart.series[index]]) || "No value"}
              </p>
            ))}
          </div>
        )}
      </div>
      <div role="group" aria-label="Chart series" className="mt-2 flex flex-wrap gap-1.5">
        {series.map(({ label }, index) => (
          <button
            key={chart.series[index]}
            type="button"
            aria-pressed={visible[index]}
            onClick={() => {
              setVisible((current) => current.map((shown, position) => position === index ? !shown : shown));
              setHover(undefined);
            }}
            className={`${chartButton} max-w-full gap-1.5 ${visible[index] ? "" : "line-through opacity-60"}`}
          >
            <span aria-hidden="true" className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: colors.series[index] }} />
            <span className="truncate">{label}</span>
          </button>
        ))}
      </div>
      <p id={helpId} className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
        {selecting ? "Drag a box over the plot to zoom." : "Drag or use arrow keys to pan."} Scroll or pinch to zoom.
      </p>
    </figure>
  );
}
