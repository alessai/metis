import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  buildGmailMetadataBatchBody,
  extractMultipartBoundary,
  parseGmailBatchResponse,
} from "./gmail-batch";

describe("gmail-batch", () => {
  test("builds multipart/mixed HTTP batch request with metadataHeaders", () => {
    const body = buildGmailMetadataBatchBody(["msg1", "msg2"], "b_test", ["From", "Subject"]);
    assert.ok(body.includes("--b_test\r\nContent-Type: application/http\r\nContent-ID: <item-0>"));
    assert.ok(
      body.includes(
        "GET /gmail/v1/users/me/messages/msg1?format=metadata&metadataHeaders=From&metadataHeaders=Subject HTTP/1.1",
      ),
    );
    assert.ok(body.includes("Content-ID: <item-1>"));
    assert.ok(body.endsWith("--b_test--\r\n"));
  });

  test("extracts quoted and unquoted response boundaries", () => {
    assert.equal(
      extractMultipartBoundary('multipart/mixed; boundary="batch_abc123"'),
      "batch_abc123",
    );
    assert.equal(extractMultipartBoundary("multipart/mixed; boundary=batch_xyz"), "batch_xyz");
    assert.equal(extractMultipartBoundary("application/json"), null);
  });

  test("parses mixed 200, 404, and 429 batch parts in order", () => {
    const raw = [
      "--batch_resp",
      "Content-Type: application/http",
      "Content-ID: <response-item-1>",
      "",
      "HTTP/1.1 429 Too Many Requests",
      "Content-Type: application/json",
      "",
      '{"error":{"code":429}}',
      "--batch_resp",
      "Content-Type: application/http",
      "Content-ID: <response-item-0>",
      "",
      "HTTP/1.1 200 OK",
      "Content-Type: application/json",
      "",
      '{"id":"m0","snippet":"Hello"}',
      "--batch_resp",
      "Content-Type: application/http",
      "Content-ID: <response-item-2>",
      "",
      "HTTP/1.1 404 Not Found",
      "Content-Type: application/json",
      "",
      '{"error":{"code":404}}',
      "--batch_resp--",
    ].join("\r\n");

    const parsed = parseGmailBatchResponse(raw, "batch_resp", ["m0", "m1", "m2"]);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0]?.status, 200);
    assert.equal(parsed[0]?.message?.id, "m0");
    assert.equal(parsed[0]?.retryable, false);

    assert.equal(parsed[1]?.status, 429);
    assert.equal(parsed[1]?.retryable, true);

    assert.equal(parsed[2]?.status, 404);
    assert.equal(parsed[2]?.retryable, false);
  });
});
