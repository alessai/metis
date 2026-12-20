export interface WorkspaceUnreadCounts {
  total: number;
  mailboxes: Record<string, number | null>;
}

export function aggregateUnreadCounts(
  entries: readonly (readonly [string, number | null])[],
): WorkspaceUnreadCounts {
  let total = 0;
  const counts: Record<string, number | null> = {};
  for (const [slug, raw] of entries) {
    const count =
      typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
    counts[slug] = count;
    if (count !== null) total += count;
  }
  return { total, mailboxes: counts };
}
