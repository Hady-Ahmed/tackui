import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { SampleShopDemo } from "@/components/demo/sample-shop-demo";
import { SAAS_MODE } from "@/lib/config/saas";
import { getDemoLocation } from "@/lib/demo/demo-location";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Try the Sample shop demo — TackUI",
  description: "Try sales charts, knowledge search, research, image generation, and a recurring Mission in TackUI’s sample workspace. No account required.",
};

export default async function DemoPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!SAAS_MODE) redirect("/app");
  return <SampleShopDemo location={getDemoLocation(await searchParams)} />;
}
