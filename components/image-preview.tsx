"use client";

import Image from "next/image";
import { useRef } from "react";

export function ImagePreview({ url, name, wide = false, square = false }: {
  url: string;
  name: string;
  wide?: boolean;
  square?: boolean;
}) {
  const viewer = useRef<HTMLDialogElement>(null);
  const actionClass = "inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg px-3 text-sm font-medium text-zinc-800 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-zinc-200 dark:hover:bg-zinc-800 dark:focus-visible:outline-blue-400";
  const thumbnailClass = wide
    ? `block ${square ? "aspect-square" : "aspect-video"} w-full focus-visible:-outline-offset-2 dark:bg-zinc-900`
    : "h-16 w-20 shrink-0 rounded-xl dark:bg-zinc-800";

  return (
    <>
      <button
        type="button"
        aria-label={`Preview ${name}`}
        aria-haspopup="dialog"
        className={`relative cursor-zoom-in overflow-hidden bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400 ${thumbnailClass}`}
        onClick={() => viewer.current?.showModal()}
      >
        {/* The browser fetches these authenticated images with its session. */}
        <Image src={url} alt="" fill unoptimized className={wide ? "object-contain" : "object-cover"} />
      </button>
      <dialog
        ref={viewer}
        aria-label={`Preview ${name}`}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-4xl overflow-y-auto rounded-xl bg-white p-3 text-zinc-950 shadow-xl backdrop:bg-black/65 dark:bg-zinc-950 dark:text-zinc-100 sm:p-4"
        onClick={(event) => { if (event.target === event.currentTarget) viewer.current?.close(); }}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-2 pb-2 sm:flex-nowrap">
          <p className="min-w-0 truncate pl-1 text-sm font-medium max-sm:basis-full" title={name}>{name}</p>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <a href={`${url}?download=1`} download className={actionClass}>
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="size-4">
                <path d="M10 3v9m-3.5-3.5L10 12l3.5-3.5M4 13v3h12v-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Download image
            </a>
            <button type="button" aria-label="Close preview" className={`${actionClass} min-w-11`} onClick={() => viewer.current?.close()}>
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="size-4">
                <path d="m5 5 10 10m0-10L5 15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>
        <Image src={url} alt={name} width={960} height={720} unoptimized loading="lazy" className="mx-auto h-auto max-h-[calc(100dvh-8.5rem)] w-auto max-w-full rounded-lg object-contain sm:max-h-[calc(100dvh-7rem)]" />
      </dialog>
    </>
  );
}
