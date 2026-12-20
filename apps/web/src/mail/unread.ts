import { getCache } from "@/services/cache";

import { adapterForMailbox, type ResolvedMailbox } from "./aggregate";
import { aggregateUnreadCounts, type WorkspaceUnreadCounts } from "./unread-math";

export { aggregateUnreadCounts, type WorkspaceUnreadCounts };

const UNREAD_TTL_SEC = 30;

function cacheKey(mailboxId: string): string {
  return `mail:unread:${mailboxId}`;
}

export async function invalidateMailboxUnreadCounts(mailboxIds: string[]): Promise<void> {
  if (mailboxIds.length === 0) return;
  const cache = getCache();
  await Promise.allSettled(mailboxIds.map((id) => cache.del(cacheKey(id))));
}

export async function fetchMailboxUnreadCount(
  mailbox: Pick<ResolvedMailbox, "mailboxId" | "provider" | "auth">,
  getAdapter: (m: ResolvedMailbox) => Promise<{ getInboxUnreadCount?: () => Promise<number | null> }> = adapterForMailbox,
): Promise<number | null> {
  const cache = getCache();
  const key = cacheKey(mailbox.mailboxId);
  try {
    const cached = await cache.get(key);
    if (cached !== null) {
      const parsed = Number.parseInt(cached, 10);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  } catch {
    // Cache read errors fall through to live provider fetch
  }

  try {
    const adapter = await getAdapter(mailbox as ResolvedMailbox);
    if (!adapter.getInboxUnreadCount) return null;
    const count = await adapter.getInboxUnreadCount();
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
    const normalized = Math.floor(count);
    try {
      await cache.set(key, String(normalized), UNREAD_TTL_SEC);
    } catch {
      // Cache write errors are non-fatal
    }
    return normalized;
  } catch {
    return null;
  }
}

export async function getWorkspaceUnreadCounts(
  mailboxes: ResolvedMailbox[],
  fetchCount: (mailbox: ResolvedMailbox) => Promise<number | null> = fetchMailboxUnreadCount,
): Promise<WorkspaceUnreadCounts> {
  const entries = await Promise.all(
    mailboxes.map(async (mailbox) => [mailbox.mailboxSlug, await fetchCount(mailbox)] as const),
  );
  return aggregateUnreadCounts(entries);
}
