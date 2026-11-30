/** `Nov 30, 2026` style date, or `null` for an absent timestamp. Shared by both token lists. */
export const formatDate = (value: string | null): string | null =>
  value ? new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" }) : null;

/** `5m ago`, `2h ago`, `3d ago`: how long since a connection last did anything. */
export const relativeTime = (iso: string, now = Date.now()): string => {
  const mins = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
};
