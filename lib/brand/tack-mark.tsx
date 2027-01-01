import type { ReactElement } from "react";

/**
 * Render the same three-layer mark as the static favicon in app/icon.svg.
 * The Apple icon uses a full-bleed ink background behind the mark.
 */
export function TackMark({ size, tile = false }: { size: number; tile?: boolean }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      xmlns="http://www.w3.org/2000/svg"
    >
      {tile && <rect width="32" height="32" fill="#151619" />}
      <path fill="#697fdd" d="M3.12 19.9 14.66 26.11q1.34.72 2.68 0l11.54-6.21q1.53 1.49-.68 2.67l-10.86 5.84q-1.34.72-2.68 0L3.8 22.57q-2.21-1.18-.68-2.67Z" />
      <path fill="#4e6cf0" d="m3.12 15.1 11.54 6.21q1.34.72 2.68 0l11.54-6.21q1.53 1.49-.68 2.67l-10.86 5.84q-1.34.72-2.68 0L3.8 17.77q-2.21-1.18-.68-2.67Z" />
      <path fill="#3156f5" d="M14.74 3.65q1.26-.67 2.52 0l3.56 1.9-3.92 3.61q-.52.51.01 1.04l.68.68q.54.53 1.04.02l4.56-4.08 4.83 2.58q1.52.81 1.52 1.8 0 1-1.52 1.8l-10.76 5.78q-1.26.67-2.52 0L3.98 13q-1.52-.8-1.52-1.8 0-.99 1.52-1.8Z" />
    </svg>
  );
}

/**
 * Full 1200×630 social-share card (Open Graph + Twitter).
 *
 * Center the brand mark, wordmark, and tagline on an ink canvas.
 * Each multi-child container uses flex, as required by Satori.
 */
export function OgCard(): ReactElement {
  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        position: "relative",
        backgroundColor: "#151619",
        fontFamily: "sans-serif",
      }}
    >
      <div
        style={{
          position: "absolute",
          top: "-140px",
          left: "50%",
          transform: "translateX(-50%)",
          width: "900px",
          height: "520px",
          display: "flex",
          background:
            "radial-gradient(ellipse at center, rgba(49,86,245,0.24) 0%, rgba(49,86,245,0) 60%)",
        }}
      />
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: "30px",
        }}
      >
        <TackMark size={132} />
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <div
            style={{
              display: "flex",
              color: "#f6f6f4",
              fontSize: "78px",
              fontWeight: 700,
              letterSpacing: "-2px",
            }}
          >
            TackUI
          </div>
          <div
            style={{
              display: "flex",
              color: "#b9bbc3",
              fontSize: "27px",
            }}
          >
            Build, install, and chat with your own AI agents
          </div>
        </div>
      </div>
    </div>
  );
}
