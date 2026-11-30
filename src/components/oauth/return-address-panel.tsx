import { Home, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";

const parseHost = (uri: string): { host: string; hostname: string; local: boolean } => {
  try {
    const url = new URL(uri);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return { host: url.host, hostname: url.hostname, local };
  } catch {
    return { host: uri, hostname: uri, local: false };
  }
};

/**
 * Says plainly where the authorization code will be sent. Green for Claude's own hosts, amber for an
 * app on this computer, which is the one the person should only allow if they just started it.
 */
export function ReturnAddressPanel({ redirectUri }: { redirectUri: string }) {
  const { host, hostname, local } = parseHost(redirectUri);
  const Icon = local ? Home : ShieldCheck;

  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-2xl p-3 text-xs",
        local ? "bg-amber-50 border border-amber-100 text-amber-dark" : "bg-income-light text-income"
      )}
    >
      <span
        className={cn(
          "flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]",
          local ? "bg-amber-light text-amber-dark" : "bg-white/60 text-income"
        )}
      >
        <Icon className="h-4 w-4" aria-hidden />
      </span>
      <div className="min-w-0">
        <p className="text-[13.5px] font-medium">
          {local ? "Returns to an app on this computer" : `Returns to ${hostname}`}
        </p>
        {local ? (
          <p className="mt-0.5">
            <span className="break-all font-mono">{host}</span>, e.g. Claude Code. Only Allow if you just
            started it.
          </p>
        ) : (
          <p className="mt-0.5">
            Anthropic&apos;s official address for Claude on the web, Desktop and mobile. Only Allow if you
            just clicked Connect in Claude.
          </p>
        )}
      </div>
    </div>
  );
}
