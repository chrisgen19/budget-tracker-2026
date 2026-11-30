"use client";

import { useState } from "react";
import { Ban, CalendarClock, Link2, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { isPrivilegedScope, parseScopes, type McpScope } from "@/lib/mcp/scopes";
import { formatDate, relativeTime } from "@/lib/mcp/token-format";
import { McpTokenExpiryEditor } from "@/components/profile/mcp-token-expiry-editor";
import { HIT_AREA } from "@/components/profile/mcp-write-access";
import type { McpTokenRecord } from "@/components/profile/mcp-token-list";

/** Short names for the chips; the long descriptions in `MCP_SCOPE_LABELS` do not fit a chip. */
const CHIP_LABELS: Record<McpScope, string> = {
  "budget:read": "Budget",
  "transactions:read": "Transactions",
  "labels:read": "Labels",
  "bills:read": "Bills",
  "receipts:read": "Receipts",
  "receipts:scan": "Scan receipts",
  "transactions:write": "Add and edit transactions",
  "bills:write": "Pay bills",
  "labels:write": "Add labels",
};

const ACTION =
  "inline-flex items-center gap-1.5 min-h-11 px-2 text-xs font-medium disabled:opacity-50 shrink-0";

interface McpConnectionRowProps {
  token: McpTokenRecord;
  dead: boolean;
  /** Disconnecting or deleting this row is in flight. */
  busy: boolean;
  onDisconnect: (token: McpTokenRecord) => void;
  onDelete: (token: McpTokenRecord) => void;
  changingExpiry: boolean;
  /** Resolves to whether it saved, so the picker closes only then. */
  onChangeExpiry: (token: McpTokenRecord, expiresInDays: number | null) => Promise<boolean>;
}

const statusLine = (token: McpTokenRecord, dead: boolean): string => {
  if (token.revokedAt) return `Disconnected ${formatDate(token.revokedAt)}`;
  if (dead) return `Expired ${formatDate(token.expiresAt)}`;
  const used = token.lastUsedAt ? `used ${relativeTime(token.lastUsedAt)}` : "never used";
  const expires = token.expiresAt ? `expires ${formatDate(token.expiresAt)}` : "never expires";
  return `Connected ${formatDate(token.createdAt)} · ${used} · ${expires}`;
};

/** One OAuth connection under Connected apps. */
export function McpConnectionRow({
  token,
  dead,
  busy,
  onDisconnect,
  onDelete,
  changingExpiry,
  onChangeExpiry,
}: McpConnectionRowProps) {
  const [editing, setEditing] = useState(false);
  const client = token.oauthClient;

  return (
    <li
      className={cn("p-4 rounded-xl border border-cream-300 bg-cream-50/50", dead && "opacity-60")}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-income-light flex items-center justify-center shrink-0">
            <Link2 className="w-5 h-5 text-income-dark" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-medium text-warm-600 break-words">{client?.name}</p>
            {client?.redirectHost && (
              <p className="text-xs text-warm-400 font-mono break-all">{client.redirectHost}</p>
            )}
            <p className="text-xs text-warm-400 mt-1">{statusLine(token, dead)}</p>
            {!dead && (
              <button
                type="button"
                onClick={() => setEditing((open) => !open)}
                aria-expanded={editing}
                className={cn(
                  HIT_AREA,
                  "mt-1 inline-flex items-center gap-1 text-xs font-medium text-amber-dark hover:text-amber"
                )}
              >
                <CalendarClock className="w-3.5 h-3.5" />
                Change expiry
              </button>
            )}
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {parseScopes(token.scopes).map((scope) => (
                <li
                  key={scope}
                  className={cn(
                    "px-2 py-0.5 rounded-full text-[11px] font-medium",
                    isPrivilegedScope(scope)
                      ? "bg-amber-light text-amber-dark"
                      : "bg-cream-100 text-warm-500"
                  )}
                >
                  {CHIP_LABELS[scope]}
                </li>
              ))}
            </ul>
          </div>
        </div>

        {dead ? (
          <button
            type="button"
            onClick={() => onDelete(token)}
            disabled={busy}
            className={cn(ACTION, "text-warm-400 hover:text-red-600")}
          >
            <Trash2 className="w-3.5 h-3.5" />
            Delete
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onDisconnect(token)}
            disabled={busy}
            className={cn(ACTION, "text-red-600 hover:text-red-700")}
          >
            <Ban className="w-3.5 h-3.5" />
            Disconnect
          </button>
        )}
      </div>

      {editing && !dead && (
        <McpTokenExpiryEditor
          token={token}
          saving={changingExpiry}
          onSave={async (days) => {
            if (await onChangeExpiry(token, days)) setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      )}
    </li>
  );
}
