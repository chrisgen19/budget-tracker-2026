import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { authorizeRedirect, validateAuthorizeRequest } from "@/lib/oauth/authorize-request";
import { signConsent } from "@/lib/oauth/consent-csrf";
import { AuthorizeErrorCard } from "@/components/oauth/authorize-error-card";
import { ConsentForm } from "@/components/oauth/consent-form";

export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;

const toQuery = (searchParams: SearchParams): URLSearchParams => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      query.append(key, item);
    }
  }
  return query;
};

/** `/oauth/authorize`: validates the request, sends anonymous visitors to log in, then asks. */
export default async function AuthorizePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const query = toQuery(await searchParams);
  const checked = await validateAuthorizeRequest(query);

  if (checked.kind === "show-error") return <AuthorizeErrorCard message={checked.message} />;
  if (checked.kind === "redirect-error") {
    redirect(authorizeRedirect(checked.redirectUri, { error: checked.error, state: checked.state }));
  }

  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    redirect("/login?callbackUrl=" + encodeURIComponent(`/oauth/authorize?${query.toString()}`));
  }

  // Read only: the write switch is changed in Profile > MCP Access, never from this screen.
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { name: true, email: true, mcpWritesEnabledUntil: true },
  });
  const until = user?.mcpWritesEnabledUntil;

  return (
    <ConsentForm
      clientName={checked.client.clientName}
      redirectUri={checked.params.redirectUri}
      userName={user?.name || user?.email || session.user.email || "your account"}
      params={checked.params}
      csrf={signConsent(session.user.id, checked.params)}
      writesEnabled={until != null && until.getTime() > Date.now()}
    />
  );
}
