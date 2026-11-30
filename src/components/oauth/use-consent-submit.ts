"use client";

import { useState } from "react";
import type { AuthorizeParams } from "@/lib/oauth/authorize-request";
import type { McpScope } from "@/lib/mcp/scopes";

export type ConsentFailure = "session" | "refused" | "network";

interface Choice {
  decision: "allow" | "deny";
  scopes: McpScope[];
  expiresInDays: number | null;
}

/** The current authorize page as a same-origin path, so login and sign-out can come straight back. */
export const currentAuthorizeUrl = (): string => window.location.pathname + window.location.search;

/**
 * Posts Allow or Deny to `/api/oauth/authorize` and follows the `redirectTo` it answers with.
 * `submitting` stays true after success, since the page is navigating away and a second click
 * would only issue a second code.
 */
export function useConsentSubmit(params: AuthorizeParams, csrf: string) {
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<ConsentFailure | null>(null);

  const submit = async (choice: Choice) => {
    setSubmitting(true);
    setFailure(null);
    try {
      const response = await fetch("/api/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ params, csrf, ...choice }),
      });
      if (response.status === 401) {
        setFailure("session");
      } else if (response.ok) {
        const data: unknown = await response.json();
        const target = (data as { redirectTo?: unknown }).redirectTo;
        if (typeof target === "string") {
          window.location.assign(target);
          return;
        }
        setFailure("refused");
      } else {
        setFailure("refused");
      }
    } catch {
      setFailure("network");
    }
    setSubmitting(false);
  };

  return { submit, submitting, failure };
}
