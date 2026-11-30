import { NextResponse } from "next/server";
import { authorizationServerMetadata } from "@/lib/oauth/config";

export const dynamic = "force-dynamic";

/** RFC 8414 authorization server metadata. */
export const GET = () =>
  NextResponse.json(authorizationServerMetadata(), {
    headers: { "Cache-Control": "public, max-age=3600" },
  });
