import type { gmail_v1 } from "@googleapis/gmail";

const GMAIL_BATCH_URL = "https://www.googleapis.com/batch/gmail/v1";

export const GMAIL_METADATA_HEADERS = [
  "From",
  "To",
  "Cc",
  "Reply-To",
  "Subject",
  "Date",
  "Message-ID",
  "References",
  "Content-Type",
] as const;

export interface BatchPartResult {
  id: string;
  status: number;
  message?: gmail_v1.Schema$Message;
  retryable: boolean;
}

export function buildGmailMetadataBatchBody(
  ids: readonly string[],
  boundary: string,
  metadataHeaders: readonly string[] = GMAIL_METADATA_HEADERS,
): string {
  const headerQuery = metadataHeaders
    .map((h) => `metadataHeaders=${encodeURIComponent(h)}`)
    .join("&");

  const lines: string[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    if (!id) continue;
    lines.push(
      `--${boundary}`,
      "Content-Type: application/http",
      `Content-ID: <item-${i}>`,
      "",
      `GET /gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&${headerQuery} HTTP/1.1`,
      "",
    );
  }
  lines.push(`--${boundary}--`, "");
  return lines.join("\r\n");
}

export function extractMultipartBoundary(contentType: string): string | null {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);
  return match?.[1] ?? match?.[2] ?? null;
}

export function parseGmailBatchResponse(
  rawBody: string,
  boundary: string,
  ids: readonly string[],
): BatchPartResult[] {
  const delimiter = `--${boundary}`;
  const chunks = rawBody.split(delimiter).slice(1);
  const byIndex = new Map<number, BatchPartResult>();

  let fallbackIndex = 0;
  for (const chunk of chunks) {
    if (chunk.startsWith("--")) break;
    const trimmed = chunk.replace(/^\r?\n/, "");
    // Split outer multipart headers from inner HTTP response
    const outerSep = trimmed.indexOf("\r\n\r\n");
    const outerSepLen = outerSep >= 0 ? 4 : 2;
    const outerSplit = outerSep >= 0 ? outerSep : trimmed.indexOf("\n\n");
    if (outerSplit < 0) continue;

    const outerHeaders = trimmed.slice(0, outerSplit);
    const innerHttp = trimmed.slice(outerSplit + outerSepLen);

    // Match Content-ID: <response-item-3> or <item-3>
    const cidMatch = outerHeaders.match(/Content-ID:\s*<(?:response-)?item-(\d+)>/i);
    const idx = cidMatch?.[1] !== undefined ? Number.parseInt(cidMatch[1], 10) : fallbackIndex;
    fallbackIndex += 1;

    const id = ids[idx];
    if (!id) continue;

    const innerSep = innerHttp.indexOf("\r\n\r\n");
    const innerSepLen = innerSep >= 0 ? 4 : 2;
    const innerSplit = innerSep >= 0 ? innerSep : innerHttp.indexOf("\n\n");
    const statusLine = innerHttp.slice(0, innerHttp.indexOf("\n")).trim();
    const statusMatch = statusLine.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})/);
    const status = statusMatch?.[1] ? Number.parseInt(statusMatch[1], 10) : 0;

    if (status >= 200 && status < 300 && innerSplit >= 0) {
      const jsonText = innerHttp.slice(innerSplit + innerSepLen).trim();
      try {
        const message = JSON.parse(jsonText) as gmail_v1.Schema$Message;
        byIndex.set(idx, { id, status, message, retryable: false });
        continue;
      } catch {
        byIndex.set(idx, { id, status: 500, retryable: true });
        continue;
      }
    }

    byIndex.set(idx, {
      id,
      status,
      retryable: status === 429 || status === 403 || status >= 500 || status === 0,
    });
  }

  return ids.map((id, idx) => byIndex.get(idx) ?? { id, status: 0, retryable: true });
}

export async function fetchGmailMetadataBatch(
  accessToken: string,
  ids: readonly string[],
): Promise<BatchPartResult[] | null> {
  if (ids.length === 0) return [];
  const boundary = `batch_metis_${crypto.randomUUID().replaceAll("-", "")}`;
  const body = buildGmailMetadataBatchBody(ids, boundary);

  const res = await fetch(GMAIL_BATCH_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": `multipart/mixed; boundary=${boundary}`,
    },
    body,
  });

  if (!res.ok) return null;

  const contentType = res.headers.get("content-type") ?? "";
  const respBoundary = extractMultipartBoundary(contentType);
  if (!respBoundary) return null;

  const rawBody = await res.text();
  return parseGmailBatchResponse(rawBody, respBoundary, ids);
}
