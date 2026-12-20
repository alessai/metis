export type LinkSegment =
  | { kind: "text"; value: string }
  | { kind: "link"; href: string; label: string };

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

function trimTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = "";

  // Strip balanced closing delimiters that weren't opened inside the URL, plus trailing punctuation
  while (url.length > 0) {
    const punctMatch = url.match(TRAILING_PUNCT_RE);
    if (punctMatch) {
      trailing = punctMatch[0] + trailing;
      url = url.slice(0, -punctMatch[0].length);
      continue;
    }
    const last = url[url.length - 1];
    if (last === ")" || last === "]" || last === "}") {
      const open = last === ")" ? "(" : last === "]" ? "[" : "{";
      const opens = url.split(open).length - 1;
      const closes = url.split(last).length - 1;
      if (closes > opens) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }

  return { url, trailing };
}

export function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function pushText(out: LinkSegment[], value: string): void {
  if (!value) return;
  const prev = out[out.length - 1];
  if (prev?.kind === "text") {
    prev.value += value;
  } else {
    out.push({ kind: "text", value });
  }
}

export function linkifyText(input: string): LinkSegment[] {
  if (!input) return [];
  const out: LinkSegment[] = [];
  let lastIndex = 0;

  for (const match of input.matchAll(URL_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      pushText(out, input.slice(lastIndex, start));
    }
    const raw = match[0];
    const { url, trailing } = trimTrailingUrlPunctuation(raw);
    if (isSafeHttpUrl(url)) {
      out.push({ kind: "link", href: url, label: url });
      if (trailing) pushText(out, trailing);
    } else {
      pushText(out, raw);
    }
    lastIndex = start + raw.length;
  }

  if (lastIndex < input.length) {
    pushText(out, input.slice(lastIndex));
  }
  return out;
}
