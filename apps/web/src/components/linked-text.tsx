"use client";

import { Fragment } from "react";

import { linkifyText } from "@/lib/linkify";

export function LinkedText({ text }: { text: string }) {
  const segments = linkifyText(text);
  return (
    <>
      {segments.map((seg, i) =>
        seg.kind === "link" ? (
          <a
            key={i}
            href={seg.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline-offset-2 hover:underline"
          >
            {seg.label}
          </a>
        ) : (
          <Fragment key={i}>{seg.value}</Fragment>
        ),
      )}
    </>
  );
}
