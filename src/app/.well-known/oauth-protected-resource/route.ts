import { NextResponse } from "next/server";
import { protectedResourceMetadata } from "@/lib/oauth/config";

export const dynamic = "force-dynamic";

/** RFC 9728 protected resource metadata, for clients that probe the bare well-known path. */
export const GET = () =>
  NextResponse.json(protectedResourceMetadata(), {
    headers: { "Cache-Control": "public, max-age=3600" },
  });
