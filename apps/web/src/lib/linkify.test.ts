import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { isSafeHttpUrl, linkifyText } from "./linkify";

describe("linkifyText", () => {
  test("turns standalone and inline http(s) URLs into link segments", () => {
    const res = linkifyText("Where:\nhttps://meet.example.com/session/abc123\nSee you there.");
    assert.deepEqual(res, [
      { kind: "text", value: "Where:\n" },
      {
        kind: "link",
        href: "https://meet.example.com/session/abc123",
        label: "https://meet.example.com/session/abc123",
      },
      { kind: "text", value: "\nSee you there." },
    ]);
  });

  test("strips trailing punctuation and unmatched closing parens while keeping balanced parens", () => {
    const res = linkifyText(
      "Join (https://example.com/room?a=1). Docs: https://en.wikipedia.org/wiki/Calendar_(app)!",
    );
    assert.deepEqual(res, [
      { kind: "text", value: "Join (" },
      { kind: "link", href: "https://example.com/room?a=1", label: "https://example.com/room?a=1" },
      { kind: "text", value: "). Docs: " },
      {
        kind: "link",
        href: "https://en.wikipedia.org/wiki/Calendar_(app)",
        label: "https://en.wikipedia.org/wiki/Calendar_(app)",
      },
      { kind: "text", value: "!" },
    ]);
  });

  test("never linkifies javascript or data URIs", () => {
    assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
    assert.equal(isSafeHttpUrl("data:text/html,hi"), false);
    assert.deepEqual(linkifyText("javascript:alert(1) data:text/html,hi"), [
      { kind: "text", value: "javascript:alert(1) data:text/html,hi" },
    ]);
  });
});
