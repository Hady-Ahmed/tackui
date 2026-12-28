"use client";

import { useState } from "react";
import Image from "next/image";
import type { ComposioApp } from "@/lib/integrations/composio/contract";

export function AppLogo({ name, logoUrl, compact = false }: Pick<ComposioApp, "name" | "logoUrl"> & {
  compact?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const imageSize = compact ? 24 : 28;

  return (
    <span aria-hidden="true" className={`grid shrink-0 place-items-center border border-zinc-200 bg-white text-sm font-semibold text-zinc-700 dark:border-zinc-700 ${compact ? "size-9 rounded-lg" : "size-10 rounded-xl"}`}>
      {logoUrl && !failed
        ? <Image src={logoUrl} alt="" width={imageSize} height={imageSize}
            className={`${compact ? "size-6" : "size-7"} object-contain`}
            unoptimized referrerPolicy="no-referrer" onError={() => setFailed(true)} />
        : name.trim().slice(0, 1).toUpperCase()}
    </span>
  );
}
