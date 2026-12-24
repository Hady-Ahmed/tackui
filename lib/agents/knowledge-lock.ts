import { NextResponse } from "next/server";

export function lockedKnowledgeResponse() {
  return NextResponse.json(
    {
      error: "Knowledge is locked for this installed agent.",
      code: "KNOWLEDGE_LOCKED",
    },
    { status: 403 },
  );
}
