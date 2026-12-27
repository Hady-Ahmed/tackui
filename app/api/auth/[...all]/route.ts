import { auth } from "@/lib/auth/auth";
import { ensureAuthTables } from "@/lib/auth/migrate";
import { serializeInvitationAcceptance } from "@/lib/auth/workspace-acceptance";
import { SAAS_MODE } from "@/lib/config/saas";
import { logError } from "@/lib/log/error";
import { toNextJsHandler } from "better-auth/next-js";

const handlers = toNextJsHandler(auth);

function safeAuthResponse(response: Response): Response {
  if (response.status < 500) return response;
  return Response.json(
    { code: "AUTH_UNAVAILABLE", message: "We couldn’t finish the request. Try again shortly." },
    { status: response.status, headers: { "Cache-Control": "no-store" } },
  );
}

async function GET(request: Request) {
  await ensureAuthTables();
  return safeAuthResponse(await handlers.GET(request));
}

async function POST(request: Request) {
  await ensureAuthTables();
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  if (SAAS_MODE && path === "/api/auth/organization/accept-invitation") {
    try {
      const session = await auth.api.getSession({ headers: request.headers });
      if (session?.user.email) {
        return safeAuthResponse(await serializeInvitationAcceptance(request, session.user.email, handlers.POST));
      }
    } catch (err) {
      logError("[auth] could not complete invitation acceptance", err);
      return Response.json({ message: "Couldn't finish accepting the invitation. Please try again." }, { status: 503 });
    }
  }
  return safeAuthResponse(await handlers.POST(request));
}

export { GET, POST };
