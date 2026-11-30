import { AlertTriangle } from "lucide-react";

/** Shown on our own page when the client or redirect URI cannot be trusted: nothing redirects. */
export function AuthorizeErrorCard({ message }: { message: string }) {
  return (
    <div className="card p-6 text-center sm:p-8">
      <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-expense-light text-expense">
        <AlertTriangle className="h-6 w-6" aria-hidden />
      </div>
      <h1 className="font-serif text-2xl text-warm-700">Can&apos;t connect</h1>
      <p className="mt-2 break-words text-sm text-warm-500">{message}</p>
    </div>
  );
}
