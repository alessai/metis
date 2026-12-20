import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { CalendarEvent } from "@/types/calendar";

import {
  type BusySyncMember,
  computeTimeHash,
  extractEligibleSources,
  isEligibleSourceEvent,
  planBusyMirrorActions,
  type StoredBusyMirror,
} from "./busy-sync-plan";

const googleMember: BusySyncMember = {
  calendarAccountId: "acc-google",
  providerCalendarId: "primary",
  provider: "google",
  email: "alex@example.com",
};

const outlookMember: BusySyncMember = {
  calendarAccountId: "acc-outlook",
  providerCalendarId: "outlook-cal-1",
  provider: "microsoft",
  email: "alex@work.example",
};

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: "evt-1",
    calendarId: "primary",
    title: "Confidential Board Meeting",
    start: "2026-12-22T10:00:00+04:00",
    end: "2026-12-22T11:00:00+04:00",
    allDay: false,
    status: "confirmed",
    ...overrides,
  };
}

describe("busy-sync-plan", () => {
  test("prevents mirror-of-mirror loops via extended property AND stored target id", () => {
    const byProp = makeEvent({ busyMirrorSource: "acc-outlook:cal:evt-9" });
    assert.equal(isEligibleSourceEvent(byProp, new Set()), false);

    const byDbId = makeEvent({ id: "mirror-evt-42" });
    assert.equal(isEligibleSourceEvent(byDbId, new Set(["mirror-evt-42"])), false);
  });

  test("skips declined, cancelled, transparent/free, and all-day events by default", () => {
    assert.equal(isEligibleSourceEvent(makeEvent({ status: "cancelled" }), new Set()), false);
    assert.equal(isEligibleSourceEvent(makeEvent({ myResponse: "declined" }), new Set()), false);
    assert.equal(isEligibleSourceEvent(makeEvent({ transparent: true }), new Set()), false);
    assert.equal(isEligibleSourceEvent(makeEvent({ allDay: true, start: "2026-12-22", end: "2026-12-23" }), new Set()), false);
    assert.equal(
      isEligibleSourceEvent(
        makeEvent({ allDay: true, start: "2026-12-22", end: "2026-12-23" }),
        new Set(),
        { mirrorAllDay: true },
      ),
      true,
    );
  });

  test("normalizes timezone offsets to identical hash (no spurious updates)", () => {
    const h1 = computeTimeHash("2026-12-22T06:00:00.000Z", "2026-12-22T07:00:00.000Z", false);
    const sources = extractEligibleSources(googleMember, [makeEvent()], new Set());
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.timeHash, h1);
  });

  test("creates, updates on reschedule, and deletes on cancellation/decline", () => {
    const members = [googleMember, outlookMember];
    const sources1 = extractEligibleSources(googleMember, [makeEvent()], new Set());

    // Initial sync creates mirror on Outlook
    const plan1 = planBusyMirrorActions({
      members,
      fetchedSourceAccountIds: new Set(["acc-google", "acc-outlook"]),
      eligibleSources: sources1,
      existingMirrors: [],
    });
    assert.equal(plan1.toCreate.length, 1);
    assert.equal(plan1.toCreate[0]?.target.calendarAccountId, "acc-outlook");
    assert.equal(plan1.toUpdate.length, 0);
    assert.equal(plan1.toDelete.length, 0);

    const stored: StoredBusyMirror = {
      id: "m1",
      sourceCalendarAccountId: "acc-google",
      sourceProviderCalendarId: "primary",
      sourceEventId: "evt-1",
      targetCalendarAccountId: "acc-outlook",
      targetProviderCalendarId: "outlook-cal-1",
      targetEventId: "outlook-mirror-1",
      timeHash: sources1[0]?.timeHash ?? "",
    };

    // Unchanged event -> no-op
    const planSame = planBusyMirrorActions({
      members,
      fetchedSourceAccountIds: new Set(["acc-google", "acc-outlook"]),
      eligibleSources: sources1,
      existingMirrors: [stored],
    });
    assert.equal(planSame.toCreate.length, 0);
    assert.equal(planSame.toUpdate.length, 0);
    assert.equal(planSame.toDelete.length, 0);

    // Moved 1 hour later -> update
    const moved = extractEligibleSources(
      googleMember,
      [makeEvent({ start: "2026-12-22T11:00:00+04:00", end: "2026-12-22T12:00:00+04:00" })],
      new Set(),
    );
    const planMoved = planBusyMirrorActions({
      members,
      fetchedSourceAccountIds: new Set(["acc-google", "acc-outlook"]),
      eligibleSources: moved,
      existingMirrors: [stored],
    });
    assert.equal(planMoved.toUpdate.length, 1);
    assert.equal(planMoved.toDelete.length, 0);

    // Source cancelled / removed -> delete mirror
    const planDeleted = planBusyMirrorActions({
      members,
      fetchedSourceAccountIds: new Set(["acc-google", "acc-outlook"]),
      eligibleSources: [],
      existingMirrors: [stored],
    });
    assert.equal(planDeleted.toDelete.length, 1);
    assert.equal(planDeleted.toDelete[0]?.reason, "source_removed");
  });

  test("preserves existing mirrors when source calendar fetch transiently fails", () => {
    const members = [googleMember, outlookMember];
    const stored: StoredBusyMirror = {
      id: "m1",
      sourceCalendarAccountId: "acc-google",
      sourceProviderCalendarId: "primary",
      sourceEventId: "evt-1",
      targetCalendarAccountId: "acc-outlook",
      targetProviderCalendarId: "outlook-cal-1",
      targetEventId: "outlook-mirror-1",
      timeHash: "abc",
    };

    const plan = planBusyMirrorActions({
      members,
      fetchedSourceAccountIds: new Set(["acc-outlook"]), // acc-google failed to fetch!
      eligibleSources: [],
      existingMirrors: [stored],
    });
    assert.equal(plan.toDelete.length, 0);
  });

  test("deletes mirrors when a member calendar is disabled from busy sync", () => {
    const stored: StoredBusyMirror = {
      id: "m1",
      sourceCalendarAccountId: "acc-google",
      sourceProviderCalendarId: "primary",
      sourceEventId: "evt-1",
      targetCalendarAccountId: "acc-outlook",
      targetProviderCalendarId: "outlook-cal-1",
      targetEventId: "outlook-mirror-1",
      timeHash: "abc",
    };

    const plan = planBusyMirrorActions({
      members: [googleMember], // outlook removed
      fetchedSourceAccountIds: new Set(["acc-google"]),
      eligibleSources: [],
      existingMirrors: [stored],
    });
    assert.equal(plan.toDelete.length, 1);
    assert.equal(plan.toDelete[0]?.reason, "member_disabled");
  });
});
