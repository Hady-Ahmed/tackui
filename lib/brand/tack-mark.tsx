import type { ReactElement } from "react";

/**
 * Render the same split tack as the static favicon in app/icon.svg.
 * Apple home-screen icons use a full-bleed tile so iOS can apply its mask.
 */
export function TackMark({ size, square = false }: { size: number; square?: boolean }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect width="32" height="32" rx={square ? 0 : 7} fill="#3156f5" />
      <path fill="#f8f8f5" d="M8.5 8.5h8.1l-1.8 7H8.5A2.5 2.5 0 0 1 6 13v-2a2.5 2.5 0 0 1 2.5-2.5Z" />
      <path fill="#dfe6ff" d="M18.8 8.5h4.7A2.5 2.5 0 0 1 26 11v2a2.5 2.5 0 0 1-2.5 2.5H17Z" />
      <path fill="#f8f8f5" d="M12.5 17.5h7v3.4c0 .5-.15 1-.43 1.42l-2.35 3.52a.87.87 0 0 1-1.44 0l-2.35-3.52a2.6 2.6 0 0 1-.43-1.42Z" />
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
