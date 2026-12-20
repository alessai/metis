import "server-only";
import crypto from "node:crypto";

import { listWorkspaceCalendars, resolveConnectionAuth } from "@/connections";
import { db } from "@/db";
import { getCache } from "@/services/cache";
import type { EventDraft, EventPatch } from "@/types/calendar";

import { type CalendarAdapter, getCalendarAdapter } from "./adapter";
import {
  type BusySyncMember,
  extractEligibleSources,
  planBusyMirrorActions,
  type StoredBusyMirror,
} from "./busy-sync-plan";

const ROLLING_WINDOW_DAYS = 60;
const PAST_GRACE_MS = 60 * 60 * 1000;
const LOCK_TTL_SEC = 90;

let schemaReady: Promise<void> | null = null;

async function ensureBusySyncTables(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.$client.batch(
        [
          `CREATE TABLE IF NOT EXISTS calendar_busy_sync_member (
            workspace_id text NOT NULL,
            calendar_account_id text NOT NULL,
            provider_calendar_id text NOT NULL,
            enabled integer NOT NULL DEFAULT 1,
            updated_at integer NOT NULL,
            PRIMARY KEY (workspace_id, calendar_account_id)
          )`,
          `CREATE TABLE IF NOT EXISTS calendar_busy_mirror (
            id text PRIMARY KEY NOT NULL,
            workspace_id text NOT NULL,
            source_calendar_account_id text NOT NULL,
            source_provider_calendar_id text NOT NULL,
            source_event_id text NOT NULL,
            target_calendar_account_id text NOT NULL,
            target_provider_calendar_id text NOT NULL,
            target_event_id text NOT NULL,
            time_hash text NOT NULL,
            start_iso text NOT NULL,
            end_iso text NOT NULL,
            updated_at integer NOT NULL
          )`,
          `CREATE UNIQUE INDEX IF NOT EXISTS calendar_busy_mirror_pair_idx
            ON calendar_busy_mirror (workspace_id, source_calendar_account_id, source_provider_calendar_id, source_event_id, target_calendar_account_id)`,
          `CREATE INDEX IF NOT EXISTS calendar_busy_mirror_ws_idx
            ON calendar_busy_mirror (workspace_id)`,
          `CREATE TABLE IF NOT EXISTS calendar_busy_sync_state (
            workspace_id text PRIMARY KEY NOT NULL,
            last_sync_at integer,
            last_error text,
            created_count integer NOT NULL DEFAULT 0,
            updated_count integer NOT NULL DEFAULT 0,
            deleted_count integer NOT NULL DEFAULT 0
          )`,
        ],
        "write",
      );
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  await schemaReady;
}

function toProviderDateTime(iso: string, allDay: boolean, provider: BusySyncMember["provider"]): {
  start: string;
  timeZone?: string;
} {
  if (allDay) {
    if (provider === "microsoft") {
      return { start: `${iso.slice(0, 10)}T00:00:00`, timeZone: "UTC" };
    }
    return { start: iso.slice(0, 10) };
  }
  if (provider === "microsoft") {
    // Microsoft Graph accepts UTC without trailing Z when timeZone is explicit
    return { start: iso.replace(/Z$/, "").replace(/\.\d{3}$/, ""), timeZone: "UTC" };
  }
  return { start: iso, timeZone: "UTC" };
}

function buildMirrorDraft(
  target: BusySyncMember,
  startIso: string,
  endIso: string,
  allDay: boolean,
  sourceKey: string,
): EventDraft {
  const s = toProviderDateTime(startIso, allDay, target.provider);
  const e = toProviderDateTime(endIso, allDay, target.provider);
  return {
    calendarId: target.providerCalendarId,
    title: "Busy",
    description: "",
    start: s.start,
    end: e.start,
    allDay,
    timeZone: s.timeZone,
    busyMirror: { sourceKey },
  };
}

function buildMirrorPatch(
  target: BusySyncMember,
  startIso: string,
  endIso: string,
  allDay: boolean,
  sourceKey: string,
): EventPatch {
  const s = toProviderDateTime(startIso, allDay, target.provider);
  const e = toProviderDateTime(endIso, allDay, target.provider);
  return {
    title: "Busy",
    description: "",
    start: s.start,
    end: e.start,
    allDay,
    timeZone: s.timeZone,
    busyMirror: { sourceKey },
  };
}

function isNotFoundError(err: unknown): boolean {
  const anyErr = err as { status?: number; statusCode?: number; code?: number | string; message?: string };
  const code = anyErr?.status ?? anyErr?.statusCode ?? anyErr?.code;
  if (code === 404 || code === 410 || code === "ErrorItemNotFound") return true;
  const msg = String(anyErr?.message ?? "");
  return /\b404\b|\b410\b|Not Found|Resource has been deleted|ErrorItemNotFound/i.test(msg);
}

export interface WorkspaceBusySyncStatus {
  members: {
    calendarAccountId: string;
    email: string;
    provider: string;
    providerCalendarId: string | null;
    enabled: boolean;
  }[];
  mirrorCount: number;
  lastSyncAt: string | null;
  lastError: string | null;
}

export async function getWorkspaceBusySyncStatus(
  workspaceId: string,
): Promise<WorkspaceBusySyncStatus> {
  await ensureBusySyncTables();
  const [accounts, memberRows, countRes, stateRes] = await Promise.all([
    listWorkspaceCalendars(workspaceId),
    db.$client.execute({
      sql: "SELECT calendar_account_id, provider_calendar_id, enabled FROM calendar_busy_sync_member WHERE workspace_id = ?",
      args: [workspaceId],
    }),
    db.$client.execute({
      sql: "SELECT COUNT(*) AS cnt FROM calendar_busy_mirror WHERE workspace_id = ?",
      args: [workspaceId],
    }),
    db.$client.execute({
      sql: "SELECT last_sync_at, last_error FROM calendar_busy_sync_state WHERE workspace_id = ? LIMIT 1",
      args: [workspaceId],
    }),
  ]);

  const byAcc = new Map<string, { providerCalendarId: string; enabled: boolean }>();
  for (const row of memberRows.rows) {
    byAcc.set(String(row.calendar_account_id), {
      providerCalendarId: String(row.provider_calendar_id),
      enabled: Number(row.enabled) === 1,
    });
  }

  const mirrorCount = Number(countRes.rows[0]?.cnt ?? 0);
  const stateRow = stateRes.rows[0];
  const lastSyncMs = stateRow?.last_sync_at ? Number(stateRow.last_sync_at) : null;

  return {
    members: accounts.map((acc) => {
      const saved = byAcc.get(acc.id);
      return {
        calendarAccountId: acc.id,
        email: acc.email,
        provider: acc.provider,
        providerCalendarId: saved?.providerCalendarId ?? null,
        enabled: saved?.enabled ?? false,
      };
    }),
    mirrorCount,
    lastSyncAt: lastSyncMs ? new Date(lastSyncMs).toISOString() : null,
    lastError: stateRow?.last_error ? String(stateRow.last_error) : null,
  };
}

export async function setBusySyncMember(params: {
  workspaceId: string;
  calendarAccountId: string;
  enabled: boolean;
}): Promise<{ providerCalendarId: string; enabled: boolean }> {
  await ensureBusySyncTables();
  const accounts = await listWorkspaceCalendars(params.workspaceId);
  const acc = accounts.find((a) => a.id === params.calendarAccountId);
  if (!acc) throw new Error("Calendar account is not attached to this workspace");
  if (acc.provider !== "google" && acc.provider !== "microsoft") {
    throw new Error("Busy sync supports Google and Microsoft calendars");
  }

  // Pick the primary provider calendar automatically
  let providerCalendarId = acc.provider === "google" ? "primary" : "";
  const auth = await resolveConnectionAuth(acc);
  if (!auth) throw new Error("Could not authenticate calendar account");
  const adapter = getCalendarAdapter(acc.provider, auth, acc.email);
  const providerCals = await adapter.listCalendars();
  const primary = providerCals.find((c) => c.primary) ?? providerCals[0];
  if (primary?.id) providerCalendarId = primary.id;
  if (!providerCalendarId) throw new Error("Could not resolve primary calendar ID");

  await db.$client.execute({
    sql: `INSERT INTO calendar_busy_sync_member (workspace_id, calendar_account_id, provider_calendar_id, enabled, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, calendar_account_id) DO UPDATE SET
            provider_calendar_id = excluded.provider_calendar_id,
            enabled = excluded.enabled,
            updated_at = excluded.updated_at`,
    args: [params.workspaceId, params.calendarAccountId, providerCalendarId, params.enabled ? 1 : 0, Date.now()],
  });

  return { providerCalendarId, enabled: params.enabled };
}

async function loadWorkspaceMirrors(workspaceId: string): Promise<StoredBusyMirror[]> {
  const res = await db.$client.execute({
    sql: `SELECT id, source_calendar_account_id, source_provider_calendar_id, source_event_id,
                 target_calendar_account_id, target_provider_calendar_id, target_event_id, time_hash
          FROM calendar_busy_mirror WHERE workspace_id = ?`,
    args: [workspaceId],
  });
  return res.rows.map((r) => ({
    id: String(r.id),
    sourceCalendarAccountId: String(r.source_calendar_account_id),
    sourceProviderCalendarId: String(r.source_provider_calendar_id),
    sourceEventId: String(r.source_event_id),
    targetCalendarAccountId: String(r.target_calendar_account_id),
    targetProviderCalendarId: String(r.target_provider_calendar_id),
    targetEventId: String(r.target_event_id),
    timeHash: String(r.time_hash),
  }));
}

export interface BusySyncRunResult {
  skippedLocked?: boolean;
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
  mirrorCount: number;
}

export async function syncWorkspaceBusyMirrors(workspaceId: string): Promise<BusySyncRunResult> {
  await ensureBusySyncTables();

  const cache = getCache();
  const lockKey = `calendar:busy-sync:lock:${workspaceId}`;
  try {
    const held = await cache.incr(lockKey, LOCK_TTL_SEC);
    if (held > 1) {
      const countRes = await db.$client.execute({
        sql: "SELECT COUNT(*) AS cnt FROM calendar_busy_mirror WHERE workspace_id = ?",
        args: [workspaceId],
      });
      return {
        skippedLocked: true,
        created: 0,
        updated: 0,
        deleted: 0,
        errors: [],
        mirrorCount: Number(countRes.rows[0]?.cnt ?? 0),
      };
    }
  } catch {
    // Continue if cache lock fails
  }

  try {
    const [accounts, memberRes, existingMirrors] = await Promise.all([
      listWorkspaceCalendars(workspaceId),
      db.$client.execute({
        sql: "SELECT calendar_account_id, provider_calendar_id FROM calendar_busy_sync_member WHERE workspace_id = ? AND enabled = 1",
        args: [workspaceId],
      }),
      loadWorkspaceMirrors(workspaceId),
    ]);

    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const members: BusySyncMember[] = [];
    for (const row of memberRes.rows) {
      const accId = String(row.calendar_account_id);
      const acc = accountById.get(accId);
      if (!acc) continue;
      members.push({
        calendarAccountId: acc.id,
        providerCalendarId: String(row.provider_calendar_id),
        provider: acc.provider,
        email: acc.email,
      });
    }

    // Build adapters for all participating members (plus any accounts that still hold stale mirrors to delete)
    const neededAccountIds = new Set<string>(members.map((m) => m.calendarAccountId));
    for (const m of existingMirrors) neededAccountIds.add(m.targetCalendarAccountId);

    const adapters = new Map<string, CalendarAdapter>();
    const errors: string[] = [];

    await Promise.all(
      [...neededAccountIds].map(async (accId) => {
        const acc = accountById.get(accId);
        if (!acc) return;
        try {
          const auth = await resolveConnectionAuth(acc);
          if (!auth) {
            errors.push(`Auth unavailable for ${acc.email}`);
            return;
          }
          adapters.set(accId, getCalendarAdapter(acc.provider, auth, acc.email));
        } catch (err) {
          errors.push(`Auth failed for ${acc.email}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

    const now = Date.now();
    const timeMin = new Date(now - PAST_GRACE_MS).toISOString();
    const timeMax = new Date(now + ROLLING_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();

    const knownTargetIdsByAccount = new Map<string, Set<string>>();
    for (const m of existingMirrors) {
      let set = knownTargetIdsByAccount.get(m.targetCalendarAccountId);
      if (!set) {
        set = new Set();
        knownTargetIdsByAccount.set(m.targetCalendarAccountId, set);
      }
      set.add(m.targetEventId);
    }

    const fetchedSourceAccountIds = new Set<string>();
    const eligibleSources = [];

    // Only fetch source events when at least 2 calendars participate
    if (members.length >= 2) {
      const fetched = await Promise.all(
        members.map(async (member) => {
          const adapter = adapters.get(member.calendarAccountId);
          if (!adapter) return null;
          try {
            const res = await adapter.listEvents({
              calendarIds: [member.providerCalendarId],
              timeMin,
              timeMax,
              max: 250,
            });
            return { member, events: res.events };
          } catch (err) {
            errors.push(`Read failed for ${member.email}: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          }
        }),
      );

      for (const item of fetched) {
        if (!item) continue;
        fetchedSourceAccountIds.add(item.member.calendarAccountId);
        const knownTargets = knownTargetIdsByAccount.get(item.member.calendarAccountId) ?? new Set<string>();
        eligibleSources.push(...extractEligibleSources(item.member, item.events, knownTargets));
      }
    }

    const plan = planBusyMirrorActions({
      members: members.length >= 2 ? members : [],
      fetchedSourceAccountIds,
      eligibleSources,
      existingMirrors,
    });

    let created = 0;
    let updated = 0;
    let deleted = 0;

    // 1. Delete obsolete / disabled mirrors first
    for (const action of plan.toDelete) {
      const adapter = adapters.get(action.existing.targetCalendarAccountId);
      if (!adapter) {
        // Account detached from workspace -> drop orphaned tracking row
        if (!accountById.has(action.existing.targetCalendarAccountId)) {
          await db.$client.execute({
            sql: "DELETE FROM calendar_busy_mirror WHERE id = ?",
            args: [action.existing.id],
          });
          deleted++;
        }
        continue;
      }
      try {
        await adapter.deleteEvent(action.existing.targetProviderCalendarId, action.existing.targetEventId);
        await db.$client.execute({
          sql: "DELETE FROM calendar_busy_mirror WHERE id = ?",
          args: [action.existing.id],
        });
        deleted++;
      } catch (err) {
        if (isNotFoundError(err)) {
          await db.$client.execute({
            sql: "DELETE FROM calendar_busy_mirror WHERE id = ?",
            args: [action.existing.id],
          });
          deleted++;
        } else {
          errors.push(`Delete mirror failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // 2. Update moved/resized mirrors
    for (const action of plan.toUpdate) {
      const adapter = adapters.get(action.target.calendarAccountId);
      if (!adapter) continue;
      try {
        await adapter.updateEvent(
          action.target.providerCalendarId,
          action.existing.targetEventId,
          buildMirrorPatch(
            action.target,
            action.source.startIso,
            action.source.endIso,
            action.source.allDay,
            action.source.sourceKey,
          ),
        );
        await db.$client.execute({
          sql: "UPDATE calendar_busy_mirror SET time_hash = ?, start_iso = ?, end_iso = ?, updated_at = ? WHERE id = ?",
          args: [action.source.timeHash, action.source.startIso, action.source.endIso, Date.now(), action.existing.id],
        });
        updated++;
      } catch (err) {
        if (isNotFoundError(err)) {
          // Recreate missing mirror cleanly
          await db.$client.execute({
            sql: "DELETE FROM calendar_busy_mirror WHERE id = ?",
            args: [action.existing.id],
          });
          plan.toCreate.push({ source: action.source, target: action.target });
        } else {
          errors.push(`Update mirror failed (${action.target.email}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // 3. Create new mirrors
    for (const action of plan.toCreate) {
      const adapter = adapters.get(action.target.calendarAccountId);
      if (!adapter) continue;
      try {
        const createdEvt = await adapter.createEvent(
          buildMirrorDraft(
            action.target,
            action.source.startIso,
            action.source.endIso,
            action.source.allDay,
            action.source.sourceKey,
          ),
        );
        await db.$client.execute({
          sql: `INSERT INTO calendar_busy_mirror (
                  id, workspace_id, source_calendar_account_id, source_provider_calendar_id, source_event_id,
                  target_calendar_account_id, target_provider_calendar_id, target_event_id,
                  time_hash, start_iso, end_iso, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            crypto.randomUUID(),
            workspaceId,
            action.source.sourceCalendarAccountId,
            action.source.sourceProviderCalendarId,
            action.source.sourceEventId,
            action.target.calendarAccountId,
            action.target.providerCalendarId,
            createdEvt.id,
            action.source.timeHash,
            action.source.startIso,
            action.source.endIso,
            Date.now(),
          ],
        });
        created++;
      } catch (err) {
        errors.push(`Create mirror failed (${action.target.email}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const countRes = await db.$client.execute({
      sql: "SELECT COUNT(*) AS cnt FROM calendar_busy_mirror WHERE workspace_id = ?",
      args: [workspaceId],
    });
    const mirrorCount = Number(countRes.rows[0]?.cnt ?? 0);
    const lastError = errors.length > 0 ? errors.slice(0, 3).join("; ") : null;

    await db.$client.execute({
      sql: `INSERT INTO calendar_busy_sync_state (workspace_id, last_sync_at, last_error, created_count, updated_count, deleted_count)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(workspace_id) DO UPDATE SET
              last_sync_at = excluded.last_sync_at,
              last_error = excluded.last_error,
              created_count = excluded.created_count,
              updated_count = excluded.updated_count,
              deleted_count = excluded.deleted_count`,
      args: [workspaceId, Date.now(), lastError, created, updated, deleted],
    });

    return { created, updated, deleted, errors, mirrorCount };
  } finally {
    await cache.del(lockKey).catch(() => {});
  }
}

export async function removeAllWorkspaceBusyMirrors(workspaceId: string): Promise<{
  deleted: number;
  remaining: number;
  errors: string[];
}> {
  await ensureBusySyncTables();
  const [accounts, mirrors] = await Promise.all([
    listWorkspaceCalendars(workspaceId),
    loadWorkspaceMirrors(workspaceId),
  ]);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const adapters = new Map<string, CalendarAdapter>();
  const errors: string[] = [];

  for (const m of mirrors) {
    if (adapters.has(m.targetCalendarAccountId)) continue;
    const acc = accountById.get(m.targetCalendarAccountId);
    if (!acc) continue;
    try {
      const auth = await resolveConnectionAuth(acc);
      if (auth) adapters.set(acc.id, getCalendarAdapter(acc.provider, auth, acc.email));
    } catch (err) {
      errors.push(`Auth failed for ${acc.email}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let deleted = 0;
  for (const m of mirrors) {
    const adapter = adapters.get(m.targetCalendarAccountId);
    if (!adapter) {
      if (!accountById.has(m.targetCalendarAccountId)) {
        await db.$client.execute({ sql: "DELETE FROM calendar_busy_mirror WHERE id = ?", args: [m.id] });
        deleted++;
      }
      continue;
    }
    try {
      await adapter.deleteEvent(m.targetProviderCalendarId, m.targetEventId);
      await db.$client.execute({ sql: "DELETE FROM calendar_busy_mirror WHERE id = ?", args: [m.id] });
      deleted++;
    } catch (err) {
      if (isNotFoundError(err)) {
        await db.$client.execute({ sql: "DELETE FROM calendar_busy_mirror WHERE id = ?", args: [m.id] });
        deleted++;
      } else {
        errors.push(`Delete mirror failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const countRes = await db.$client.execute({
    sql: "SELECT COUNT(*) AS cnt FROM calendar_busy_mirror WHERE workspace_id = ?",
    args: [workspaceId],
  });
  return { deleted, remaining: Number(countRes.rows[0]?.cnt ?? 0), errors };
}

export async function syncAllWorkspacesBusyMirrors(): Promise<void> {
  await ensureBusySyncTables();
  const res = await db.$client.execute(
    `SELECT DISTINCT workspace_id FROM calendar_busy_sync_member WHERE enabled = 1
     UNION
     SELECT DISTINCT workspace_id FROM calendar_busy_mirror`,
  );
  for (const row of res.rows) {
    const wsId = String(row.workspace_id);
    try {
      const r = await syncWorkspaceBusyMirrors(wsId);
      if (r.created || r.updated || r.deleted || r.errors.length) {
        console.log(
          `[calendar-busy-sync] workspace=${wsId} created=${r.created} updated=${r.updated} deleted=${r.deleted} active=${r.mirrorCount}${r.errors.length ? ` errors=${JSON.stringify(r.errors[0])}` : ""}`,
        );
      }
    } catch (err) {
      console.error(
        `[calendar-busy-sync] workspace=${wsId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
