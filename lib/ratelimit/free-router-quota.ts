import { NextResponse } from "next/server";
import { FREE_ROUTER_LIMIT_REACHED, FREE_ROUTER_LIMIT_MESSAGE } from "@/lib/agents/free-router";
import { checkLimit } from "./store";

const FREE_RUNS_PER_ACCOUNT = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

export function takeFreeRouterRun(userId: string) {
  return checkLimit(`freeRouterDaily:${userId}`, FREE_RUNS_PER_ACCOUNT, DAY_MS);
}

export function consumeFreeRouterQuota(userId: string): NextResponse | null {
  const quota = takeFreeRouterRun(userId);
  if (quota.allowed) return null;
  return NextResponse.json({
    error: FREE_ROUTER_LIMIT_MESSAGE,
    code: FREE_ROUTER_LIMIT_REACHED,
  }, {
    status: 429,
    headers: { "Retry-After": String(Math.max(1, Math.ceil((quota.resetAt - Date.now()) / 1000))) },
  });
}
