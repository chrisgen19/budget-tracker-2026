import { NextResponse } from "next/server";
import { readFormDataWithinLimit, readJsonWithinLimit } from "@/lib/request-size";

/** Largest form or JSON body an OAuth endpoint reads. */
export const MAX_BODY_BYTES = 8 * 1024;
export const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "invalid_scope"
  | "invalid_target"
  | "unsupported_grant_type"
  | "temporarily_unavailable"
  | "server_error";

/**
 * The one logging treatment for an unexpected failure: its type and, for a Prisma error, its code.
 * Never the message, since Prisma messages embed the query arguments.
 */
export const logFailure = (event: string, error: unknown): void => {
  const code = (error as { code?: unknown } | null)?.code;
  console.warn(
    JSON.stringify({
      event,
      name: error instanceof Error ? error.name : "unknown",
      code: typeof code === "string" ? code : undefined,
    }),
  );
};

export type Fields = Record<string, string>;

export const oauthError = (
  error: OAuthErrorCode,
  description: string,
  status = 400,
  extraHeaders: Record<string, string> = {},
): NextResponse =>
  NextResponse.json(
    { error, error_description: description },
    { status, headers: { ...NO_STORE, ...extraHeaders } },
  );

/** Only string values survive, from either body format: OAuth parameters are all strings. */
const toFields = (entries: Iterable<[string, unknown]>): Fields => {
  const fields: Fields = {};
  for (const [key, value] of entries) if (typeof value === "string") fields[key] = value;
  return fields;
};

/**
 * Parse the body by `content-type`: form-urlencoded (what OAuth clients send) or JSON (which
 * some send anyway). Both are metered to `MAX_BODY_BYTES`. A parameter named in `singleValued`
 * may not repeat in a form (RFC 6749 section 3.2). Answers a `Response` on refusal.
 */
export const readFields = async (
  request: Request,
  singleValued: readonly string[],
): Promise<Fields | Response> => {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  try {
    if (type === "application/x-www-form-urlencoded") {
      const read = await readFormDataWithinLimit(request, MAX_BODY_BYTES);
      if (!read.ok) return oauthError("invalid_request", "The request body is too large.", 413);
      const repeated = singleValued.find((key) => read.value.getAll(key).length > 1);
      if (repeated) return oauthError("invalid_request", `${repeated} must not be repeated.`);
      return toFields(read.value.entries());
    }
    if (type === "application/json") {
      const read = await readJsonWithinLimit(request, MAX_BODY_BYTES);
      if (!read.ok) return oauthError("invalid_request", "The request body is too large.", 413);
      const value = read.value;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return oauthError("invalid_request", "The request body must be an object.");
      }
      return toFields(Object.entries(value));
    }
  } catch {
    return oauthError("invalid_request", "The request body could not be parsed.");
  }
  return oauthError("invalid_request", "Send the parameters as application/x-www-form-urlencoded.");
};
