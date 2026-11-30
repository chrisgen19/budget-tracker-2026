import { cn } from "@/lib/utils";
import { MCP_SCOPE_LABELS, isWriteScope, type McpScope } from "@/lib/mcp/scopes";
import { MAX_WRITE_TOKEN_EXPIRY_DAYS, TOKEN_EXPIRY_OPTIONS } from "@/lib/validations";

const SHARED_TEXT_END = "no transaction uses it.";

/** Profile-form copy ("below", "Used by") means nothing here, so this scope has its own wording. */
const transactionsWriteConsent = (): string => {
  const full = MCP_SCOPE_LABELS["transactions:write"];
  const end = full.indexOf(SHARED_TEXT_END);
  if (end === -1) return full;
  return `${full.slice(0, end + SHARED_TEXT_END.length)} Must expire within ${MAX_WRITE_TOKEN_EXPIRY_DAYS} days.`;
};

const CONSENT_LABEL_OVERRIDES: Partial<Record<McpScope, string>> = {
  "transactions:write": transactionsWriteConsent(),
};

const consentLabel = (scope: McpScope): string => CONSENT_LABEL_OVERRIDES[scope] ?? MCP_SCOPE_LABELS[scope];

interface ScopeGroupProps {
  legend: string;
  hint?: string;
  scopes: readonly McpScope[];
  selected: readonly McpScope[];
  onToggle: (scope: McpScope) => void;
}

/** One group of scope checkboxes, each row at least 44px tall. */
export function ScopeGroup({ legend, hint, scopes, selected, onToggle }: ScopeGroupProps) {
  return (
    <fieldset className="mt-4">
      <legend className="text-sm font-medium text-warm-600">
        {legend}
        {hint && <span className="ml-1.5 text-xs font-normal text-warm-400">{hint}</span>}
      </legend>
      <div className="mt-1">
        {scopes.map((scope) => (
          <label key={scope} className="flex min-h-11 items-start gap-2.5 py-2 text-xs text-warm-500">
            <input
              type="checkbox"
              checked={selected.includes(scope)}
              onChange={() => onToggle(scope)}
              className="mt-0.5 h-[18px] w-[18px] shrink-0 accent-amber"
            />
            <span className="min-w-0">
              <span
                className={cn(
                  "break-all font-mono",
                  isWriteScope(scope) ? "font-semibold text-amber-dark" : "text-warm-600"
                )}
              >
                {scope}
              </span>
              <span className="block text-warm-400">{consentLabel(scope)}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

interface ExpiryChipsProps {
  value: number | null;
  onChange: (days: number | null) => void;
  isAllowed: (days: number | null) => boolean;
}

/** The connection lifetimes; the ones a write grant may not use are disabled, not hidden. */
export function ExpiryChips({ value, onChange, isAllowed }: ExpiryChipsProps) {
  return (
    <fieldset className="mt-4">
      <legend className="text-sm font-medium text-warm-600">Connection expires</legend>
      <div className="mt-1.5 flex flex-wrap gap-2">
        {TOKEN_EXPIRY_OPTIONS.map((option) => {
          const disabled = !isAllowed(option.days);
          return (
            <button
              key={option.label}
              type="button"
              disabled={disabled}
              aria-pressed={value === option.days && !disabled}
              title={disabled ? `A connection that can change data must expire within ${MAX_WRITE_TOKEN_EXPIRY_DAYS} days` : undefined}
              onClick={() => onChange(option.days)}
              className={cn(
                "min-h-11 rounded-[10px] border px-3.5 text-[13px] transition-colors",
                value === option.days && !disabled
                  ? "border-amber bg-amber-light font-medium text-amber-dark"
                  : "border-cream-300 bg-white text-warm-500 hover:bg-cream-100",
                disabled && "cursor-not-allowed line-through opacity-40 hover:bg-white"
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}
