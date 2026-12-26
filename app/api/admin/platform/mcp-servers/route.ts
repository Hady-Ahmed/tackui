import { NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { validationFailedResponse } from "@/lib/api/validation";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import {
  addApprovedMcpServer,
  approvedMcpFields,
  approvedMcpAuthMode,
  approvedMcpUrlSchema,
  listApprovedMcpServers,
  removeApprovedMcpServer,
  updateApprovedMcpServer,
} from "@/lib/connectors/approved-mcp";

const idBody = z.object({ id: z.uuid() });
const createBody = approvedMcpFields.extend({ url: approvedMcpUrlSchema, authMode: approvedMcpAuthMode.default("none") });
const updateBody = approvedMcpFields.extend(idBody.shape);
const notFound = () => NextResponse.json({ error: "Approved MCP server not found." }, { status: 404 });

async function requireAdmin(bucket: "agentRead" | "adminMutate") {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (user.role !== "admin") return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return checkUserLimit(user.id, bucket);
}

export async function GET() {
  const denied = await requireAdmin("agentRead");
  if (denied) return denied;
  return NextResponse.json({ approvedServers: await listApprovedMcpServers() });
}

export async function POST(request: Request) {
  const denied = await requireAdmin("adminMutate");
  if (denied) return denied;
  const parsed = createBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return validationFailedResponse(parsed.error);
  try {
    await assertSafeUrl(parsed.data.url);
  } catch (error) {
    if (!(error instanceof UnsafeUrlError)) throw error;
    return NextResponse.json({ error: "Use an MCP endpoint the platform can safely reach." }, { status: 400 });
  }
  const server = await addApprovedMcpServer(parsed.data);
  if (!server) return NextResponse.json({ error: "This endpoint is already approved." }, { status: 409 });
  return NextResponse.json(server, { status: 201 });
}

export async function PATCH(request: Request) {
  const denied = await requireAdmin("adminMutate");
  if (denied) return denied;
  const parsed = updateBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return validationFailedResponse(parsed.error);
  const server = await updateApprovedMcpServer(parsed.data.id, parsed.data);
  return server ? NextResponse.json(server) : notFound();
}

export async function DELETE(request: Request) {
  const denied = await requireAdmin("adminMutate");
  if (denied) return denied;
  const parsed = idBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return validationFailedResponse(parsed.error);
  return await removeApprovedMcpServer(parsed.data.id) ? NextResponse.json({ ok: true }) : notFound();
}
