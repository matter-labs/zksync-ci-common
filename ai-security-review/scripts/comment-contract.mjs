import { createHash } from "node:crypto";
import { assert } from "./assert.mjs";

export const COMMENT_MARKER = "<!-- matter-labs-ai-security-review -->";
export const MAX_COMMENT_BYTES = 60_000;
// Leave space for the five history rows even when the current report fills the comment.
export const MAX_HISTORY_BYTES = 8_192;
const HISTORY_END = "<!-- end ai-security-review-history -->";

export function comparisonId({ baseRef, base, head }) {
  return createHash("sha256")
    .update(JSON.stringify([baseRef, base, head]))
    .digest("hex");
}

export function summaryHistory(scope, notice, currentHighs = null) {
  const ids = currentHighs === null ? [] : [...currentHighs];
  assert(
    ids.every((id) => /^[a-f0-9]{16}$/u.test(id)),
    "Invalid finding ID in summary history."
  );
  const verdict = currentHighs === null ? "" : ["verified", ...ids].join(" ") + " ";
  assert(/^[a-f0-9]{64}$/u.test(scope), "Invalid review comparison.");
  const section = [`<!-- ai-security-review-history v2 ${scope} ${verdict}-->`, notice, HISTORY_END].join("\n");
  assert(Buffer.byteLength(section) <= MAX_HISTORY_BYTES, "Finding history exceeds its summary budget.");
  return section;
}

export function readSummaryHistory(body, scope) {
  body = body?.replaceAll("\r\n", "\n");
  if (!body?.startsWith(COMMENT_MARKER + "\n")) return null;
  const start = /^<!-- ai-security-review-history v2 ([a-f0-9]{64}) (?:(verified(?: [a-f0-9]{16})*) )?-->\n/mu.exec(
    body
  );
  if (!start || start[1] !== scope) return null;
  const from = start.index + start[0].length;
  const end = body.indexOf("\n" + HISTORY_END + "\n", from);
  if (end < 0) return null;
  return {
    before: body.slice(0, from),
    notice: body.slice(from, end),
    after: body.slice(end),
    currentHighs: start[2] ? new Set(start[2].split(" ").slice(1)) : null
  };
}

export function assertCommentBody(body, marker = COMMENT_MARKER) {
  assert(typeof body === "string" && body.startsWith(marker), "Comment artifact has an invalid marker.");
  assert(Buffer.byteLength(body, "utf8") <= MAX_COMMENT_BYTES, `Comment artifact exceeds ${MAX_COMMENT_BYTES} bytes.`);
}
