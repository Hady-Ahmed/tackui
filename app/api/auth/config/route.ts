import { NextResponse } from "next/server";
import { getEnabledProviders } from "@/lib/auth/auth";
import { SAAS_MODE } from "@/lib/config/saas";

export async function GET() {
  return NextResponse.json({ ...getEnabledProviders(), saasMode: SAAS_MODE });
}
