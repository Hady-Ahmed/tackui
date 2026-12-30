"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useTheme } from "@/lib/theme";
import { moveChartView, viewRows, type ChartView } from "@/lib/tools/chart-view";
import { chartNumber, queryCellText, type QueryChartSpec, type QueryResult } from "@/lib/tools/query-result";
import { chartColors, chartExportCanvas, chartHeight, chartPlot, paintQueryChart } from "./query-chart-canvas";

type Point = { x: number; y: number };

export const chartButton = "inline-flex min-h-9 items-center rounded-md border border-zinc-300 px-2.5 py-1 text-xs font-medium text-zinc-800 enabled:cursor-pointer enabled:hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-100 dark:enabled:hover:bg-zinc-800";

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
  const pointers = useRef(new Map<number, Point>());
  const [width, setWidth] = useState(0);
  const [view, setView] = useState<ChartView>({ start: 0, count: rows.length });
  const [visible, setVisible] = useState(() => chart.series.map(() => true));
  const [hover, setHover] = useState<{ point: Point; row: number }>();
  const [exportFailed, setExportFailed] = useState(false);
  const total = rows.length;
  const colors = chartColors(theme);
  const series = useMemo(() => chart.series.map((key) => ({
    label: labels.get(key) ?? key,
    values: rows.map((row) => chartNumber(row[key])),
  })), [chart.series, labels, rows]);
  const categories = useMemo(() => rows.map((row) => queryCellText(row[chart.x])), [chart.x, rows]);
  const { first, last } = viewRows(view, total);
  const canPan = view.count < total;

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
      categories, series, visibility: visible, view,
    });
  }, [width, theme, chart.kind, chart.x, categories, labels, series, visible, view]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      const bounds = canvas.getBoundingClientRect();
      const plot = chartPlot(bounds.width);
      const anchor = (event.clientX - bounds.left - plot.left) / plot.width;
      if (anchor < 0 || anchor > 1 || event.deltaY === 0) return;
      event.preventDefault();
      const units = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      const exponent = Math.max(-1, Math.min(1, event.deltaY * units * 0.004));
      setView((current) => moveChartView(current, total, Math.exp(exponent), anchor));
      setHover(undefined);
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [total]);

  function pointInCanvas(event: ReactPointerEvent<HTMLCanvasElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  function movePointer(event: ReactPointerEvent<HTMLCanvasElement>) {
    const point = pointInCanvas(event);
    const plot = chartPlot(event.currentTarget.getBoundingClientRect().width);
    const fraction = (x: number) => (x - plot.left) / plot.width;
    const previous = pointers.current.get(event.pointerId);
    if (previous) {
      const other = Array.from(pointers.current.entries()).find(([id]) => id !== event.pointerId)?.[1];
      const oldDistance = other ? Math.hypot(previous.x - other.x, previous.y - other.y) : 1;
      const newDistance = other ? Math.hypot(point.x - other.x, point.y - other.y) : 1;
      const from = fraction(other ? (previous.x + other.x) / 2 : previous.x);
      const to = fraction(other ? (point.x + other.x) / 2 : point.x);
      const scale = Math.max(1, oldDistance) / Math.max(1, newDistance);
      pointers.current.set(event.pointerId, point);
      setView((current) => moveChartView(current, total, scale, from, to));
      return;
    }
    const relative = fraction(point.x);
    if (relative < 0 || relative >= 1 || point.y < plot.top || point.y > plot.bottom || !visible.some(Boolean)) {
      setHover(undefined);
      return;
    }
    setHover({ point, row: Math.min(total - 1, Math.floor(view.start + relative * view.count)) });
  }

  function zoom(scale: number) {
    setView((current) => moveChartView(current, total, scale, 0.5));
    setHover(undefined);
  }

  function reset() {
    setView({ start: 0, count: total });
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
      <div className="relative mt-3 overflow-hidden rounded-md border border-zinc-200 dark:border-zinc-800">
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={chart.kind === "bar" ? "Bar chart" : "Line chart"}
          aria-describedby={helpId}
          tabIndex={0}
          className={`block h-[260px] w-full touch-none focus-visible:outline-2 focus-visible:-outline-offset-2 ${canPan ? "cursor-grab active:cursor-grabbing" : "cursor-crosshair"}`}
          onPointerDown={(event) => {
            if (event.button !== 0 || pointers.current.size >= 2) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            pointers.current.set(event.pointerId, pointInCanvas(event));
            setHover(undefined);
          }}
          onPointerMove={movePointer}
          onPointerUp={(event) => pointers.current.delete(event.pointerId)}
          onPointerCancel={(event) => pointers.current.delete(event.pointerId)}
          onLostPointerCapture={(event) => pointers.current.delete(event.pointerId)}
          onPointerLeave={() => setHover(undefined)}
          onKeyDown={(event) => {
            switch (event.key) {
              case "ArrowLeft":
              case "ArrowRight": {
                event.preventDefault();
                const offset = event.key === "ArrowLeft" ? -0.25 : 0.25;
                setView((current) => moveChartView(current, total, 1, offset, 0));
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
            }
          }}
        />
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
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <button type="button" className={chartButton} disabled={view.count <= 1} onClick={() => zoom(0.7)}>Zoom in</button>
        <button type="button" className={chartButton} disabled={!canPan} onClick={() => zoom(1 / 0.7)}>Zoom out</button>
        <button type="button" className={chartButton} disabled={!canPan} onClick={reset}>Reset view</button>
        <output aria-live="polite" className="ml-auto text-xs text-zinc-500 dark:text-zinc-400">
          Rows {first + 1}–{last + 1} of {total}
        </output>
      </div>
      <p id={helpId} className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
        Scroll or pinch to zoom. Drag or use arrow keys to pan.
      </p>
    </figure>
  );
}
