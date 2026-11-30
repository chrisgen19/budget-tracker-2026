import { NextResponse } from "next/server";
import { protectedResourceMetadata } from "@/lib/oauth/config";

export const dynamic = "force-dynamic";

/**
 * RFC 9728 path-suffixed form: the well-known segment is inserted before the resource path
 * (`/api/mcp`). This is the URL the 401 challenge on `/api/mcp` names, and the body is identical
 * to the bare path's.
 */
export const GET = () =>
  NextResponse.json(protectedResourceMetadata(), {
    headers: { "Cache-Control": "public, max-age=3600" },
  });
