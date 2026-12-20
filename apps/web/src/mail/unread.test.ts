import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { aggregateUnreadCounts } from "./unread-math";

describe("aggregateUnreadCounts", () => {
  test("sums valid counts across all mailboxes and ignores null failures", () => {
    const res = aggregateUnreadCounts([
      ["primary", 14],
      ["work", 3],
      ["broken", null],
      ["negative", -2],
    ]);
    assert.deepEqual(res, {
      total: 17,
      mailboxes: { primary: 14, work: 3, broken: null, negative: null },
    });
  });

  test("returns zero total for empty workspace", () => {
    assert.deepEqual(aggregateUnreadCounts([]), { total: 0, mailboxes: {} });
  });
});
