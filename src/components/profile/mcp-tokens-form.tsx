"use client";

import { useCallback, useEffect, useState } from "react";
import { Ban, Check, Copy, Plug } from "lucide-react";
import { useToast } from "@/components/ui/toast";
import { ConfirmModal } from "@/components/ui/confirm-modal";
import { McpTokenCreate } from "@/components/profile/mcp-token-create";
import { McpTokenList, type McpTokenRecord } from "@/components/profile/mcp-token-list";
import { McpWriteAccess, type McpWriteLease } from "@/components/profile/mcp-write-access";
import {
  changeMcpTokenExpiry,
  createMcpToken,
  deleteMcpToken,
  fetchMcpWriteLease,
  listMcpTokens,
  revokeMcpToken,
  setMcpWriteLease,
  type McpTokenCreateInput as CreateInput,
} from "@/hooks/mcp-tokens-api";

export function McpTokensForm() {
  const { showToast } = useToast();
  const [tokens, setTokens] = useState<McpTokenRecord[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<McpTokenRecord | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<McpTokenRecord | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [changingExpiryId, setChangingExpiryId] = useState<string | null>(null);
  const [minted, setMinted] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // `undefined` means "not known yet or failed to load", distinct from `null`, which means the
  // lease really is off. Conflating them would let a failed request render the reassuring state
  // and hide the kill switch while writes were still live.
  const [writesUntil, setWritesUntil] = useState<string | null | undefined>(undefined);

  /**
   * The token list and the write lease come from different endpoints and fail independently.
   *
   * They are loaded separately on purpose. Sharing one try/catch meant a preferences outage hid
   * the token list behind "could not load your tokens", which removes the ability to revoke a
   * credential: the one action most likely to be urgent. Each half now degrades on its own, and
   * neither failure is allowed to render a reassuring value it did not fetch.
   */
  const load = useCallback(async () => {
    // Each half reports its own failure inline, next to its own retry, so the banner is left for
    // action errors (minting, revoking, copying) rather than repeating what the placeholder says.
    setError("");

    try {
      setTokens(await listMcpTokens());
      setLoadFailed(false);
    } catch {
      // Deliberately not `setTokens([])`: an empty list renders "No tokens yet", which would tell
      // a user whose fetch just failed that they have none and invite a duplicate mint.
      setLoadFailed(true);
    }

    try {
      setWritesUntil(await fetchMcpWriteLease());
    } catch {
      // Left unknown rather than `null`: "off" is the safe-looking answer, not the true one, and
      // it would hide the kill switch while writes were possibly still live.
      setWritesUntil(undefined);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /** Resolves to whether a token was actually minted, so a failed create does not make the
   *  user retype the name before retrying. */
  const handleCreate = async (input: CreateInput): Promise<boolean> => {
    setCreating(true);
    setError("");
    try {
      const data = await createMcpToken(input);
      // Held in state, not refetchable: this is the only time the plaintext exists outside
      // the user's clipboard.
      setMinted(data.token);
      setCopied(false);
      setTokens((current) => [data.record, ...(current ?? [])]);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create token");
      return false;
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async () => {
    if (!revoking) return;
    setRevokingId(revoking.id);
    setError("");
    try {
      const record = await revokeMcpToken(revoking.id);
      setTokens((current) =>
        (current ?? []).map((token) => (token.id === record.id ? record : token))
      );
    } catch (err) {
      // A connection's Disconnect sits in its own section, away from the banner above.
      if (revoking.oauthClient) showToast("Could not disconnect. Please try again.", "error");
      else setError(err instanceof Error ? err.message : "Failed to revoke token");
    } finally {
      setRevokingId(null);
      setRevoking(null);
    }
  };

  /** Give a live token a new lifetime from today. Resolves to whether it saved, so the picker
   *  stays open on a refusal and the reason is shown instead of a silently unchanged row. */
  const handleChangeExpiry = async (
    token: McpTokenRecord,
    expiresInDays: number | null
  ): Promise<boolean> => {
    setChangingExpiryId(token.id);
    setError("");
    try {
      const record = await changeMcpTokenExpiry(token.id, expiresInDays);
      setTokens((current) =>
        (current ?? []).map((item) => (item.id === record.id ? record : item))
      );
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to change expiry");
      return false;
    } finally {
      setChangingExpiryId(null);
    }
  };

  /** Remove a dead token for good. The API refuses a live one, so revoking stays a separate step. */
  const handleDelete = async () => {
    if (!deleting) return;
    setDeletingId(deleting.id);
    setError("");
    try {
      await deleteMcpToken(deleting.id);
      setTokens((current) => (current ?? []).filter((token) => token.id !== deleting.id));
    } catch (err) {
      if (deleting.oauthClient) showToast("Could not delete this connection. Please try again.", "error");
      else setError(err instanceof Error ? err.message : "Failed to delete token");
    } finally {
      setDeletingId(null);
      setDeleting(null);
    }
  };

  const handleWriteLease = async (lease: McpWriteLease) => {
    setError("");
    try {
      setWritesUntil(await setMcpWriteLease(lease));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update write access");
    }
  };

  const handleCopy = async () => {
    if (!minted) return;
    try {
      await navigator.clipboard.writeText(minted);
      setCopied(true);
    } catch {
      // Rejects on an insecure origin or a denied permission. The token is on screen either
      // way, so say so rather than leaving the button silently inert.
      setError("Could not copy the token. Select it above and copy it manually.");
    }
  };

  /** Skeleton while loading, nothing after a failed load (the retry panel says so), else the list. */
  const renderList = (kind: "connections" | "manual") =>
    loadFailed ? null : tokens === null ? (
      <div className="space-y-3" aria-hidden>
        <div className="h-20 bg-cream-200 rounded-xl animate-shimmer" />
      </div>
    ) : (
      <McpTokenList
        tokens={tokens}
        kind={kind}
        revokingId={revokingId}
        deletingId={deletingId}
        onRevoke={setRevoking}
        onDelete={setDeleting}
        changingExpiryId={changingExpiryId}
        onChangeExpiry={handleChangeExpiry}
      />
    );

  return (
    <div className="card p-6">
      <div className="mb-5">
        <h2 className="font-serif text-lg text-warm-700">MCP access tokens</h2>
        <p className="text-sm text-warm-400 mt-0.5">
          Let Claude Desktop or Claude Code read your budget. Each token is a password to
          everything you grant it, so scope it narrowly and revoke it when you are done.
        </p>
      </div>

      {error && (
        <p className="text-sm text-red-600 mb-4 p-3 rounded-xl bg-red-50 border border-red-200">
          {error}
        </p>
      )}

      {minted && (
        <div className="mb-5 p-4 rounded-xl border border-amber bg-amber-light/40 space-y-3">
          <p className="text-sm font-medium text-warm-700">
            Copy this now. It is not stored and will not be shown again.
          </p>
          <code className="block text-xs font-mono break-all text-warm-700 bg-white/70 p-3 rounded-lg">
            {minted}
          </code>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-amber hover:bg-amber-dark text-white text-xs font-medium transition-colors"
            >
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              onClick={() => setMinted(null)}
              className="px-3 py-2 rounded-lg border border-cream-300 text-warm-500 text-xs font-medium hover:bg-cream-100 transition-colors"
            >
              Done
            </button>
          </div>
        </div>
      )}

      <div className="space-y-5">
        <McpWriteAccess
          enabledUntil={writesUntil}
          onChange={handleWriteLease}
          onReload={load}
        />

        {loadFailed && (
          <div className="p-4 rounded-xl border border-dashed border-cream-300 text-center">
            <p className="text-sm text-warm-400">Could not load your tokens.</p>
            <button
              type="button"
              onClick={load}
              className="mt-2 min-h-11 px-3 text-xs font-medium text-amber-dark hover:text-amber underline"
            >
              Try again
            </button>
          </div>
        )}

        <section className="space-y-3">
          <h3 className="text-sm font-medium text-warm-700">Connected apps</h3>
          {renderList("connections")}
        </section>

        <section className="space-y-3">
          <h3 className="text-sm font-medium text-warm-700">Tokens</h3>
          <McpTokenCreate onCreate={handleCreate} creating={creating} />
          {renderList("manual")}
        </section>

        <p className="text-xs text-warm-400 flex items-start gap-1.5">
          <Plug className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          Point your client at <code className="font-mono">/api/mcp</code> and send the token as{" "}
          <code className="font-mono">Authorization: Bearer …</code>. Claude Desktop and Claude
          Code support this directly; claude.ai on web and mobile needs request-header
          authentication enabled on the account.
        </p>
      </div>

      <ConfirmModal
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        onConfirm={handleRevoke}
        title={revoking?.oauthClient ? "Disconnect this app?" : "Revoke this token?"}
        message={
          revoking?.oauthClient ? (
            <>
              <strong>{revoking.oauthClient.name}</strong> loses access immediately. This cannot
              be undone: to use it again, click Connect in Claude and approve it afresh.
            </>
          ) : (
            <>
              Any client using <strong>{revoking?.name}</strong> stops working immediately. This
              cannot be undone, and you would need to create a new token.
            </>
          )
        }
        confirmLabel={revoking?.oauthClient ? "Disconnect" : "Revoke"}
        confirmIcon={revoking?.oauthClient ? Ban : undefined}
        loading={revokingId !== null}
      />

      <ConfirmModal
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={handleDelete}
        title={deleting?.oauthClient ? "Delete this connection?" : "Delete this token?"}
        message={
          <>
            <strong>{deleting?.oauthClient?.name ?? deleting?.name}</strong> already cannot be
            used, so nothing stops working. Any transactions it created stay exactly as they are,
            but you will no longer be able to tell which{" "}
            {deleting?.oauthClient ? "connection" : "token"} wrote them.
          </>
        }
        confirmLabel="Delete"
        loading={deletingId !== null}
      />
    </div>
  );
}
