import crypto from "node:crypto";

import type { CalendarEvent } from "@/types/calendar";

export interface BusySyncMember {
  calendarAccountId: string;
  providerCalendarId: string;
  provider: "google" | "microsoft" | "zoho" | "caldav";
  email: string;
}

export interface StoredBusyMirror {
  id: string;
  sourceCalendarAccountId: string;
  sourceProviderCalendarId: string;
  sourceEventId: string;
  targetCalendarAccountId: string;
  targetProviderCalendarId: string;
  targetEventId: string;
  timeHash: string;
}

export interface EligibleSourceEvent {
  sourceKey: string;
  sourceCalendarAccountId: string;
  sourceProviderCalendarId: string;
  sourceEventId: string;
  startIso: string;
  endIso: string;
  allDay: boolean;
  timeHash: string;
}

export interface MirrorCreateAction {
  source: EligibleSourceEvent;
  target: BusySyncMember;
}

export interface MirrorUpdateAction {
  existing: StoredBusyMirror;
  source: EligibleSourceEvent;
  target: BusySyncMember;
}

export interface MirrorDeleteAction {
  existing: StoredBusyMirror;
  reason: "source_removed" | "member_disabled";
}

export interface BusyMirrorPlan {
  toCreate: MirrorCreateAction[];
  toUpdate: MirrorUpdateAction[];
  toDelete: MirrorDeleteAction[];
}

export function makeSourceKey(
  sourceCalendarAccountId: string,
  sourceProviderCalendarId: string,
  sourceEventId: string,
): string {
  return `${sourceCalendarAccountId}:${sourceProviderCalendarId}:${sourceEventId}`;
}

export function normalizeTimestamp(raw: string, allDay: boolean): string | null {
  if (!raw) return null;
  if (allDay) {
    const m = raw.match(/^(\d{4}-\d{2}-\d{2})/);
    return m?.[1] ?? null;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function computeTimeHash(startIso: string, endIso: string, allDay: boolean): string {
  return crypto
    .createHash("sha256")
    .update(`${startIso}|${endIso}|${allDay ? "1" : "0"}`)
    .digest("hex")
    .slice(0, 24);
}

export function isEligibleSourceEvent(
  event: CalendarEvent,
  knownMirrorTargetEventIds: ReadonlySet<string>,
  opts: { mirrorAllDay?: boolean } = {},
): boolean {
  if (!event.id) return false;
  // Triple loop guard: extended property, DB mirror target id, or defensive marker
  if (event.busyMirrorSource) return false;
  if (knownMirrorTargetEventIds.has(event.id)) return false;
  if (event.status === "cancelled") return false;
  if (event.myResponse === "declined") return false;
  if (event.transparent) return false;
  if (event.allDay && !opts.mirrorAllDay) return false;

  const startIso = normalizeTimestamp(event.start, event.allDay);
  const endIso = normalizeTimestamp(event.end, event.allDay);
  if (!startIso || !endIso) return false;

  if (!event.allDay) {
    const s = Date.parse(startIso);
    const e = Date.parse(endIso);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return false;
  } else if (endIso < startIso) {
    return false;
  }

  return true;
}

export function extractEligibleSources(
  member: BusySyncMember,
  events: readonly CalendarEvent[],
  knownMirrorTargetEventIds: ReadonlySet<string>,
  opts: { mirrorAllDay?: boolean } = {},
): EligibleSourceEvent[] {
  const out: EligibleSourceEvent[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (!isEligibleSourceEvent(event, knownMirrorTargetEventIds, opts)) continue;
    const startIso = normalizeTimestamp(event.start, event.allDay);
    const endIso = normalizeTimestamp(event.end, event.allDay);
    if (!startIso || !endIso) continue;
    const sourceKey = makeSourceKey(member.calendarAccountId, member.providerCalendarId, event.id);
    if (seen.has(sourceKey)) continue;
    seen.add(sourceKey);
    out.push({
      sourceKey,
      sourceCalendarAccountId: member.calendarAccountId,
      sourceProviderCalendarId: member.providerCalendarId,
      sourceEventId: event.id,
      startIso,
      endIso,
      allDay: event.allDay,
      timeHash: computeTimeHash(startIso, endIso, event.allDay),
    });
  }
  return out;
}

/**
 * Pure diff planner for cross-calendar private Busy mirrors.
 * Safety rule: mirrors belonging to a source account that failed to fetch in this tick
 * are NEVER scheduled for deletion (prevents transient provider errors from thrashing mirrors).
 */
export function planBusyMirrorActions(params: {
  members: readonly BusySyncMember[];
  fetchedSourceAccountIds: ReadonlySet<string>;
  eligibleSources: readonly EligibleSourceEvent[];
  existingMirrors: readonly StoredBusyMirror[];
}): BusyMirrorPlan {
  const { members, fetchedSourceAccountIds, eligibleSources, existingMirrors } = params;
  const activeMemberIds = new Set(members.map((m) => m.calendarAccountId));
  const memberById = new Map(members.map((m) => [m.calendarAccountId, m]));

  // Map existing mirrors by (sourceKey -> targetCalendarAccountId -> mirror)
  const existingByPair = new Map<string, StoredBusyMirror>();
  for (const m of existingMirrors) {
    const pairKey = `${makeSourceKey(m.sourceCalendarAccountId, m.sourceProviderCalendarId, m.sourceEventId)}->${m.targetCalendarAccountId}`;
    existingByPair.set(pairKey, m);
  }

  const desiredPairs = new Set<string>();
  const toCreate: MirrorCreateAction[] = [];
  const toUpdate: MirrorUpdateAction[] = [];

  for (const source of eligibleSources) {
    for (const target of members) {
      if (target.calendarAccountId === source.sourceCalendarAccountId) continue;
      const pairKey = `${source.sourceKey}->${target.calendarAccountId}`;
      desiredPairs.add(pairKey);

      const existing = existingByPair.get(pairKey);
      if (!existing) {
        toCreate.push({ source, target });
      } else if (
        existing.timeHash !== source.timeHash ||
        existing.targetProviderCalendarId !== target.providerCalendarId
      ) {
        toUpdate.push({ existing, source, target });
      }
    }
  }

  const toDelete: MirrorDeleteAction[] = [];
  for (const existing of existingMirrors) {
    const sourceStillActive = activeMemberIds.has(existing.sourceCalendarAccountId);
    const targetStillActive = activeMemberIds.has(existing.targetCalendarAccountId);

    if (!sourceStillActive || !targetStillActive) {
      toDelete.push({ existing, reason: "member_disabled" });
      continue;
    }

    // Never delete mirrors for a source account that failed to fetch in this cycle
    if (!fetchedSourceAccountIds.has(existing.sourceCalendarAccountId)) continue;

    // Also skip deleting if target member is missing (defensive)
    if (!memberById.has(existing.targetCalendarAccountId)) continue;

    const pairKey = `${makeSourceKey(
      existing.sourceCalendarAccountId,
      existing.sourceProviderCalendarId,
      existing.sourceEventId,
    )}->${existing.targetCalendarAccountId}`;

    if (!desiredPairs.has(pairKey)) {
      toDelete.push({ existing, reason: "source_removed" });
    }
  }

  return { toCreate, toUpdate, toDelete };
}
