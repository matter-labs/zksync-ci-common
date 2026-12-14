import { assert } from "./assert.mjs";
import { assertCommentBody } from "./comment-contract.mjs";
import { renderFinding } from "./rendering.mjs";

export const HIGH_MARKER = "<!-- matter-labs-ai-review-high ";
export const REVIEWED_TASK = "Human review complete";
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

export function findingNote(finding, headSha, sourceLink, { originalId, checkboxId } = {}) {
  const heading = originalId ? "Previously reported HIGH requires confirmation" : "Verified HIGH for human review";
  const details = originalId
    ? `Review the [original finding](#issuecomment-${originalId}) and confirm the outcome for this commit.`
    : renderFinding(finding);
  const body = [
    `${HIGH_MARKER}${finding.fingerprint} ${headSha}${checkboxId ? " evidence" : ""} -->`,
    `### ${heading}`,
    "",
    checkboxId ? `[Review checkbox for this commit](#issuecomment-${checkboxId}).` : `- [ ] ${REVIEWED_TASK}`,
    "",
    details,
    "",
    `Verified on commit \`${headSha.slice(0, 12)}\` in ${sourceLink}.`,
    ...(checkboxId ? [] : ["", "Record your decision on the PR and check the box after reviewing this commit."])
  ].join("\n");
  assertCommentBody(body, HIGH_MARKER);
  return body;
}

export function historyNotice(records, currentHighs, headSha) {
  if (!records.size) return "";
  const pending = new Map();
  for (const [fingerprint, notes] of records) {
    const checkboxHeads = new Set(notes.filter((note) => !note.evidenceOnly).map((note) => note.head));
    const open = notes.filter((note) => !note.reviewed && !(note.evidenceOnly && checkboxHeads.has(note.head)));
    if (open.length) pending.set(fingerprint, open);
  }
  if (!pending.size) {
    const notes = records.values().next().value;
    const id = (notes.find((note) => note.full) ?? notes[0]).id;
    return `**Human review complete** for ${records.size} recorded HIGH ${records.size === 1 ? "finding" : "findings"}. [View finding history](#issuecomment-${id}).`;
  }
  const absent = currentHighs && [...pending.keys()].filter((fingerprint) => !currentHighs.has(fingerprint)).length;
  const currentCommitLinks = [];
  const latestPendingLinks = [];
  const remainingLinks = [];
  let findingNumber = 0;
  for (const [fingerprint, notes] of pending) {
    findingNumber++;
    const preferred = notes.findLast((note) => note.head === headSha) ?? notes.at(-1);
    const fullId = records.get(fingerprint).find((note) => note.full)?.id;
    for (const note of notes.toReversed()) {
      const label = note.head ? `Finding ${findingNumber} at ${note.head.slice(0, 12)}` : `Finding ${findingNumber}`;
      let link = `[${label}](#issuecomment-${note.id})`;
      if (note === preferred && fullId && fullId !== note.id && fullId !== note.originalId) {
        link += ` ([full finding](#issuecomment-${fullId}))`;
      }
      if (note !== preferred) remainingLinks.push(link);
      else if (note.head === headSha) currentCommitLinks.push(link);
      else latestPendingLinks.push(link);
    }
  }
  const links = currentCommitLinks.concat(latestPendingLinks, remainingLinks);
  return [
    `**Human review requested for ${pending.size} recorded HIGH ${pending.size === 1 ? "finding" : "findings"}.**`,
    ...(absent ? [`This run did not report ${absent} of them as HIGH.`] : []),
    links.slice(0, 5).join(" · "),
    ...(links.length > 5 ? ["Additional pending reviews have their own notes in this conversation."] : [])
  ].join(" ");
}

export function readHistory(rows) {
  const records = new Map();
  for (const row of rows.split("\n").filter(Boolean)) {
    const [id, fingerprint, head, originalId, reviewed, full] = row.split("\t");
    assert(
      /^\d+$/u.test(id) &&
        fingerprintPattern.test(fingerprint) &&
        (!head || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) &&
        (!originalId || /^\d+$/u.test(originalId)) &&
        ["true", "false", "evidence"].includes(reviewed) &&
        ["true", "false"].includes(full),
      "Invalid finding history metadata."
    );
    const evidenceOnly = reviewed === "evidence";
    if (evidenceOnly && full !== "true") continue;
    if (!records.has(fingerprint)) records.set(fingerprint, []);
    records
      .get(fingerprint)
      .push({ id, head, reviewed: reviewed === "true", evidenceOnly, full: full === "true", originalId });
  }
  return records;
}
