import { findingFingerprint } from "./review-contract.mjs";
import { redactSecretMaterial } from "./redaction.mjs";
import { assert } from "./assert.mjs";
import { assertCommentBody, MAX_COMMENT_BYTES } from "./comment-contract.mjs";
import { displayRef, markdownCode, renderFinding } from "./rendering.mjs";

export const HIGH_MARKER = "<!-- matter-labs-ai-review-high ";
export const PENDING_MARKER = "<!-- matter-labs-ai-review-pending ";
export const INDEX_MARKER = "<!-- matter-labs-ai-review-index ";
export const TITLE_MARKER = "<!-- matter-labs-ai-review-title ";
export const SUMMARY_ROWS = 5;
export const INDEX_PAGE_ROWS = 25;
const fingerprintPattern = /^[a-f0-9]{16}$/u;

export function verifiedHighs(result) {
  const highs = new Map();
  for (const finding of result.findings) {
    if (finding.severity !== "HIGH") continue;
    const { fingerprint, verification } = finding;
    assert(
      fingerprintPattern.test(fingerprint) &&
        verification?.fingerprint === fingerprint &&
        verification.verdict === "CONFIRMED" &&
        verification.confidence === "HIGH",
      "Invalid verified HIGH finding."
    );
    highs.set(fingerprint, finding);
  }
  return highs;
}

export function verificationLink(result, runUrl, repository) {
  const runId = runUrl.split("/").at(-1);
  assert(
    /^\d+$/u.test(runId) && runUrl === `https://github.com/${repository}/actions/runs/${runId}`,
    "Invalid workflow run URL."
  );
  if (result.run_url !== undefined) assert(result.run_url === runUrl, "Result belongs to a different workflow run.");
  if (result.run_attempt === undefined) return `[the workflow run](${runUrl})`;
  assert(
    result.run_url === runUrl && Number.isSafeInteger(result.run_attempt) && result.run_attempt >= 1,
    "Invalid verification attempt."
  );
  return `[the verification attempt](${runUrl}/attempts/${result.run_attempt})`;
}

export function summaryTitle(title) {
  return [
    ...redactSecretMaterial(title)
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
      .trim()
  ]
    .slice(0, 160)
    .join("");
}

function excerpt(text, maxBytes, keepEnd = false) {
  const clean = text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
  const literal = markdownCode(clean);
  if (Buffer.byteLength(literal) <= maxBytes) return literal;
  const chars = [...clean];
  let length = Math.min(chars.length, maxBytes);
  let clipped;
  do {
    length = Math.floor(length * 0.8);
    clipped = markdownCode(keepEnd ? `…${chars.slice(-length).join("")}` : `${chars.slice(0, length).join("")}…`);
  } while (Buffer.byteLength(clipped) > maxBytes);
  return clipped;
}

export function pendingNote(findings, head, scope, source) {
  const ids = findings.map((finding) => finding.fingerprint);
  const header = [
    `${PENDING_MARKER}${scope} ${head} ${ids.join(" ")} -->`,
    "## Verified HIGH findings",
    "",
    `Verified on commit \`${head.slice(0, 12)}\` in ${source}. These excerpts stay available until all individual comments are posted.`
  ].join("\n");
  // Reserve room for the four labels, finding ID, and separators in every entry.
  const entryBytes = Math.floor((MAX_COMMENT_BYTES - Buffer.byteLength(header)) / findings.length);
  const fieldBytes = Math.floor((entryBytes - 160) / 4);
  assert(fieldBytes >= 64, "Too many pending findings for one comment.");
  const sections = findings.map((finding) => {
    const location = `${redactSecretMaterial(finding.file)}:${finding.line}`;
    return [
      `### ${excerpt(summaryTitle(finding.title), fieldBytes)} · \`${finding.fingerprint}\``,
      `**Location** ${excerpt(location, fieldBytes, true)}`,
      `**Evidence** ${excerpt(redactSecretMaterial(finding.evidence), fieldBytes)}`,
      `**Impact** ${excerpt(redactSecretMaterial(finding.impact), fieldBytes)}`
    ].join("\n\n");
  });
  const body = [header, ...sections].join("\n\n");
  assertCommentBody(body, PENDING_MARKER);
  return body;
}

export function findingNote(finding, headSha, sourceLink, originalId, comparison) {
  const heading = originalId ? "Verified HIGH again" : "Verified HIGH";
  const details = originalId ? `[Full finding](#issuecomment-${originalId}).` : renderFinding(finding);
  const title = Buffer.from(summaryTitle(finding.title)).toString("base64");
  const body = [
    `${HIGH_MARKER}${finding.fingerprint} ${headSha}${comparison ? ` scope=${comparison.id}` : ""} -->`,
    `### ${heading}${title ? ` ${TITLE_MARKER}${title} -->` : ""}`,
    "",
    `Verified on commit \`${headSha.slice(0, 12)}\`${comparison ? ` against base \`${comparison.base.slice(0, 12)}\` on ${displayRef(comparison.baseRef)}` : ""} in ${sourceLink}.`,
    "",
    details
  ].join("\n");
  assertCommentBody(body, HIGH_MARKER);
  return body;
}

export function historyRows(records, currentHighs, headSha, scope) {
  const current = [];
  const previous = [];
  for (const [fingerprint, notes] of records) {
    const occurrence =
      (scope && notes.findLast((note) => note.scope === scope)) ||
      notes.findLast((note) => note.head === headSha) ||
      notes.at(-1);
    const head = occurrence.head;
    const full = notes.find((note) => note.full);
    const title = notes.find((note) => note.title)?.title || fingerprint;
    const evidence = full
      ? `[Full finding](#issuecomment-${full.id})`
      : occurrence.pending
        ? `[Verification result](#issuecomment-${occurrence.id})`
        : `[Finding note](#issuecomment-${occurrence.id})`;
    let when = head === headSha ? "this commit" : "earlier commit";
    if (head === headSha && scope && occurrence.scope !== scope) when = "earlier review of this commit";
    else if (head === headSha && currentHighs)
      when = currentHighs.has(fingerprint) ? "this run" : "earlier on this commit";
    const commit = head ? markdownCode(head.slice(0, 12)) : "commit unavailable";
    const links =
      full && (full.head !== head || full.scope !== occurrence.scope)
        ? `${evidence} · [Verification on this commit](#issuecomment-${occurrence.id})`
        : evidence;
    const row = `- ${markdownCode(title)} · ${commit} (${when}) · ${links}`;
    (head === headSha ? current : previous).push(row);
  }
  return current.concat(previous);
}

function legacyTitle(title, location, fingerprint) {
  // Earlier notes have no title metadata. Only reuse a heading that matches its original finding ID.
  const path = /^\*\*Location:\*\* `([^`]+):(\d+)` · `([a-f0-9]{16})`$/u.exec(location);
  if (!path || path[3] !== fingerprint || !title) return "";
  return findingFingerprint(path[1], path[2], title) === fingerprint ? summaryTitle(title) : "";
}

export function readHistory(rows) {
  const records = new Map();
  for (const row of rows) {
    const [id, fingerprint, head, scope, full, encoded, heading, location] = JSON.parse(row);
    assert(
      /^\d+$/u.test(id) &&
        fingerprintPattern.test(fingerprint) &&
        (!head || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) &&
        (!scope || /^[a-f0-9]{64}$/u.test(scope)) &&
        typeof full === "boolean",
      "Invalid finding history metadata."
    );
    const title = encoded
      ? summaryTitle(Buffer.from(encoded, "base64").toString("utf8"))
      : legacyTitle(heading, location, fingerprint);
    if (!records.has(fingerprint)) records.set(fingerprint, []);
    records.get(fingerprint).push({ id, head, scope, full, title });
  }
  return records;
}
