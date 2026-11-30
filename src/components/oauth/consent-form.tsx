"use client";

import { useState } from "react";
import Link from "next/link";
import { signOut } from "next-auth/react";
import { Loader2, Wallet } from "lucide-react";
import { ReturnAddressPanel } from "@/components/oauth/return-address-panel";
import { ExpiryChips, ScopeGroup } from "@/components/oauth/consent-scopes";
import { currentAuthorizeUrl, useConsentSubmit, type ConsentFailure } from "@/components/oauth/use-consent-submit";
import {
  MCP_SCOPES,
  READ_ONLY_SCOPES,
  grantsWrite,
  isPrivilegedScope,
  type McpScope,
} from "@/lib/mcp/scopes";
import type { AuthorizeParams } from "@/lib/oauth/authorize-request";
import { MAX_WRITE_TOKEN_EXPIRY_DAYS, tokenExpiryRefusal } from "@/lib/validations";

interface ConsentFormProps {
  clientName: string;
  redirectUri: string;
  userName: string;
  params: AuthorizeParams;
  csrf: string;
  writesEnabled: boolean;
}

const PRIVILEGED_SCOPES = MCP_SCOPES.filter(isPrivilegedScope);
const DEFAULT_EXPIRY_DAYS = 90;
const ALERT_CLASS = "mt-4 rounded-xl border border-expense/20 bg-expense-light px-3 py-2 text-sm text-expense-dark";

/** The API's own rule, so a chip this form enables is one the POST accepts. */
const expiryAllowed = (days: number | null, scopes: McpScope[]) =>
  tokenExpiryRefusal({ scopes, source: "MCP", expiresInDays: days }) === null;

const FAILURE_COPY: Record<Exclude<ConsentFailure, "session">, string> = {
  refused: "Something went wrong, so nothing was granted. Go back to the app and try connecting again.",
  network: "Check your connection and try again.",
};

/** The Allow screen: who is asking, where it returns, what to grant and for how long. */
export function ConsentForm({ clientName, redirectUri, userName, params, csrf, writesEnabled }: ConsentFormProps) {
  const [scopes, setScopes] = useState<McpScope[]>([...READ_ONLY_SCOPES]);
  const [expiresInDays, setExpiresInDays] = useState<number | null>(DEFAULT_EXPIRY_DAYS);
  const { submit, submitting, failure } = useConsentSubmit(params, csrf);

  const toggle = (scope: McpScope) => {
    const next = scopes.includes(scope) ? scopes.filter((s) => s !== scope) : [...scopes, scope];
    // Ticking a write box under "1 year" or "Never" would leave a grant the API refuses.
    if (!expiryAllowed(expiresInDays, next)) setExpiresInDays(MAX_WRITE_TOKEN_EXPIRY_DAYS);
    setScopes(next);
  };

  const ordered = MCP_SCOPES.filter((s) => scopes.includes(s));
  const loginAgain = "/login?callbackUrl=" + encodeURIComponent(failure === "session" ? currentAuthorizeUrl() : "/");
  const switchedOff = !writesEnabled && grantsWrite(scopes);

  return (
    <div className="card p-5 sm:p-6">
      <div className="flex items-center gap-2 font-serif text-[15px] text-warm-600">
        <span className="flex h-7 w-7 items-center justify-center rounded-[9px] bg-amber text-white">
          <Wallet className="h-4 w-4" aria-hidden />
        </span>
        Budget Tracker
      </div>
      <h1 className="mt-4 break-words font-serif text-xl leading-tight text-warm-700 sm:text-[22px]">
        {clientName} wants to use your budget
      </h1>
      <p className="mt-1.5 flex flex-wrap items-center gap-x-1 text-[13px] text-warm-400">
        <span className="break-all">Signed in as {userName}</span>
        <span aria-hidden>·</span>
        <button
          type="button"
          onClick={() =>
            signOut({ callbackUrl: "/login?callbackUrl=" + encodeURIComponent(currentAuthorizeUrl()) })
          }
          className="inline-flex min-h-11 items-center font-medium text-amber-dark hover:underline"
        >
          Not you?
        </button>
      </p>

      <div className="mt-1">
        <ReturnAddressPanel redirectUri={redirectUri} />
      </div>

      <ScopeGroup legend="Can read" scopes={READ_ONLY_SCOPES} selected={scopes} onToggle={toggle} />
      <ScopeGroup
        legend="Can change"
        hint="off unless you tick them"
        scopes={PRIVILEGED_SCOPES}
        selected={scopes}
        onToggle={toggle}
      />
      {switchedOff && (
        <p className="mt-2 rounded-xl border border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-dark">
          Writes are switched off. Claude can&apos;t write until you turn them on in Profile &gt; MCP Access.
        </p>
      )}

      <ExpiryChips value={expiresInDays} onChange={setExpiresInDays} isAllowed={(d) => expiryAllowed(d, scopes)} />
      <p className="mt-3 text-xs leading-snug text-warm-400">
        After it expires, Claude will ask you to Allow again. You can disconnect any time in Profile &gt; MCP Access.
      </p>

      {failure === "session" && (
        <p role="alert" className={ALERT_CLASS}>
          Your session ended. Log in again to continue.{" "}
          <Link href={loginAgain} className="font-medium underline">
            Log in again
          </Link>
        </p>
      )}
      {failure && failure !== "session" && (
        <p role="alert" className={ALERT_CLASS}>
          {FAILURE_COPY[failure]}
        </p>
      )}

      <div className="mt-5 flex gap-2.5">
        <button
          type="button"
          disabled={submitting}
          onClick={() => submit({ decision: "deny", scopes: [], expiresInDays })}
          className="min-h-11 flex-1 rounded-xl bg-cream-200 px-4 text-sm font-medium text-warm-600 transition-colors hover:bg-cream-300 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Deny
        </button>
        <button
          type="button"
          disabled={submitting || ordered.length === 0}
          onClick={() => submit({ decision: "allow", scopes: ordered, expiresInDays })}
          className="flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-amber px-4 text-sm font-medium text-white shadow-soft transition-colors hover:bg-amber-dark disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          Allow
        </button>
      </div>
    </div>
  );
}
