import { auth } from "@/lib/auth/auth";
import { ensureAuthTables } from "@/lib/auth/migrate";
import { serializeInvitationAcceptance } from "@/lib/auth/workspace-acceptance";
import { SAAS_MODE } from "@/lib/config/saas";
import { logError } from "@/lib/log/error";
import { toNextJsHandler } from "better-auth/next-js";

const handlers = toNextJsHandler(auth);

async function GET(request: Request) {
  await ensureAuthTables();
  return handlers.GET(request);
}

async function POST(request: Request) {
  await ensureAuthTables();
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  if (SAAS_MODE && path === "/api/auth/organization/accept-invitation") {
    try {
      const session = await auth.api.getSession({ headers: request.headers });
      if (session?.user.email) {
        return await serializeInvitationAcceptance(request, session.user.email, handlers.POST);
      }
    } catch (err) {
      logError("[auth] could not complete invitation acceptance", err);
      return Response.json({ message: "Couldn't finish accepting the invitation. Please try again." }, { status: 503 });
    }
  }
  return handlers.POST(request);
}

export { GET, POST };
