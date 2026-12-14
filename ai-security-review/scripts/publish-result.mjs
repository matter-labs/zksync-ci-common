import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  assertCommentBody,
  COMMENT_MARKER,
  comparisonId,
  MAX_COMMENT_BYTES,
  readSummaryHistory,
  summaryHistory
} from "./comment-contract.mjs";
import {
  findingNote,
  HIGH_MARKER,
  historyRows,
  INDEX_MARKER,
  INDEX_PAGE_ROWS,
  PENDING_MARKER,
  pendingNote,
  readHistory,
  SUMMARY_ROWS,
  TITLE_MARKER,
  summaryTitle,
  verificationLink,
  verifiedHighs
} from "./finding-history.mjs";
import { displayRef, renderComment } from "./rendering.mjs";
import { reviewStageFailure } from "./review-stage-failure.mjs";
import { requiredEnvironment } from "./script-utils.mjs";

const headSha = requiredEnvironment("HEAD_SHA");
const prNumber = requiredEnvironment("PR_NUMBER");
const repository = requiredEnvironment("REPOSITORY");
const resultDirectory = path.resolve(requiredEnvironment("RESULT_DIRECTORY"));
const runUrl = requiredEnvironment("RUN_URL");
const runnerTemp = path.resolve(requiredEnvironment("RUNNER_TEMP"));

const reviewed = { head: headSha, base: requiredEnvironment("BASE_SHA"), baseRef: requiredEnvironment("BASE_REF") };
const scope = comparisonId(reviewed);
const gitSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
if (!gitSha.test(reviewed.base) || !gitSha.test(headSha)) throw new Error("Invalid reviewed commit pair.");
if (!/^\d+$/u.test(prNumber)) throw new Error("PR_NUMBER must be numeric");
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) throw new Error("REPOSITORY is invalid");

const publishingAttempt = Number(requiredEnvironment("GITHUB_RUN_ATTEMPT"));
verificationLink({ run_url: runUrl, run_attempt: publishingAttempt }, runUrl, repository);
const runLink = `[the publishing attempt](${runUrl}/attempts/${publishingAttempt})`;
const verificationAttempt = process.env.VERIFICATION_ATTEMPT ? Number(process.env.VERIFICATION_ATTEMPT) : undefined;
if (
  verificationAttempt !== undefined &&
  (!Number.isSafeInteger(verificationAttempt) || verificationAttempt < 1 || verificationAttempt > publishingAttempt)
)
  throw new Error("Invalid verification attempt.");
const workflow = requiredEnvironment("GITHUB_WORKFLOW_REF").split("@refs/")[0];
const runNumber = Number(requiredEnvironment("GITHUB_RUN_NUMBER"));
if (!Number.isSafeInteger(runNumber) || runNumber < 1) throw new Error("Invalid workflow run number.");

function sameBase(a, b) {
  return a.base === b.base && a.baseRef === b.baseRef;
}

function sameComparison(a, b) {
  return sameBase(a, b) && a.head === b.head;
}

function gh(arguments_) {
  return execFileSync("gh", arguments_, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }).trim();
}

function readPull() {
  const pull = JSON.parse(
    gh([
      "api",
      `repos/${repository}/pulls/${prNumber}`,
      "--jq",
      "{head: .head.sha, base: .base.sha, baseRef: .base.ref, private: .base.repo.private}"
    ])
  );
  if (!gitSha.test(pull.head) || !gitSha.test(pull.base) || typeof pull.baseRef !== "string" || !pull.baseRef)
    throw new Error("Invalid PR commit.");
  return pull;
}

function containsReviewedCommit(tip) {
  const mergeBase = gh([
    "api",
    `repos/${repository}/compare/${headSha}...${tip}?per_page=1`,
    "--jq",
    ".merge_base_commit.sha"
  ]);
  if (!gitSha.test(mergeBase)) throw new Error("Could not verify the reviewed commit's ancestry.");
  return mergeBase === headSha;
}

function eligiblePull() {
  let pull = readPull();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!sameBase(pull, reviewed)) return null;
    if (pull.private === true || pull.head === headSha) return pull;
    const reachable = containsReviewedCommit(pull.head) && !containsReviewedCommit(pull.base);
    const latest = readPull();
    if (sameComparison(pull, latest)) return reachable ? latest : null;
    pull = latest;
  }
  throw new Error("The PR kept changing during publication. Retry the failed job.");
}

const initialPull = readPull();
const commentsEndpoint = `repos/${repository}/issues/${prNumber}/comments`;
const payloadFile = path.join(runnerTemp, "ai-security-review-comment.json");

function listComments(selector) {
  const rows = [];
  for (let page = 1; ; page++) {
    const [count, ...matches] = gh([
      "api",
      `${commentsEndpoint}?per_page=100&page=${page}`,
      "--jq",
      `length, (.[] | select(.user.login == "github-actions[bot]") | ${selector})`
    ]).split("\n");
    if (!/^\d+$/u.test(count)) throw new Error("Invalid comment page.");
    rows.push(...matches);
    if (Number(count) < 100) return rows;
  }
}

function writeComment(method, endpoint, body) {
  writeFileSync(payloadFile, JSON.stringify({ body }));
  return gh(["api", "--method", method, endpoint, "--input", payloadFile, "--jq", ".id"]);
}

function readBotSummary(nodeId) {
  if (!nodeId) return null;
  const { data } = JSON.parse(
    gh([
      "api",
      "graphql",
      "-f",
      `id=${nodeId}`,
      "-f",
      "query=query($id: ID!) { node(id: $id) { ... on IssueComment { body author { login } editor { login } lastEditedAt } } }"
    ])
  );
  const comment = data.node;
  if (!comment?.author || ((comment.editor || comment.lastEditedAt) && comment.editor?.login !== comment.author.login))
    return null;
  return comment.body;
}

const resultFile = path.join(resultDirectory, "result.json");
const commentFile = path.join(resultDirectory, "comment.md");
const failedStage =
  reviewStageFailure(process.env) ??
  (process.env.DOWNLOAD_RESULT === "success" ? null : "Download complete review result");
function readPublication() {
  if (failedStage) return null;
  try {
    const result = JSON.parse(readFileSync(resultFile, "utf8"));
    if (
      result?.status !== "complete" ||
      result.head_sha !== headSha ||
      result.base_sha !== reviewed.base ||
      (verificationAttempt !== undefined &&
        result.run_attempt !== undefined &&
        result.run_attempt !== verificationAttempt) ||
      (result.repository !== undefined && result.repository !== repository) ||
      !Array.isArray(result.findings) ||
      String(result.findings.length) !== process.env.FINDING_COUNT
    )
      return null;
    if (!existsSync(commentFile) || statSync(commentFile).size > MAX_COMMENT_BYTES) return null;
    const body = readFileSync(commentFile, "utf8");
    assertCommentBody(body);
    if (body !== renderComment(result)) return null;
    const highs = verifiedHighs(result);
    const source = verificationLink(result, runUrl, repository);
    for (const finding of highs.values()) findingNote(finding, headSha, source, null, { id: scope, ...reviewed });
    return { result, highs, source };
  } catch {
    return null;
  }
}

const publication = readPublication();
const currentHighs = publication?.highs;
if (sameBase(initialPull, reviewed) && initialPull.head !== headSha && !currentHighs?.size) {
  if (!publication) throw new Error("AI security review did not complete for the earlier commit.");
  process.exit(0);
}

// Compare run numbers only within the same caller workflow.
const callerId = createHash("sha256").update(workflow).digest("hex");
// A retry can fail to download the same verification that a later retry publishes successfully.
const attempt = verificationAttempt ?? publication?.result.run_attempt ?? publishingAttempt;
const stamp = `<!-- ai-security-review-publication ${callerId} ${runNumber} ${attempt} -->`;
function stampBody(body) {
  return body.replace(COMMENT_MARKER + "\n", COMMENT_MARKER + "\n" + stamp + "\n");
}

function isNewer(previous) {
  const match = /^<!-- ai-security-review-publication ([a-f0-9]{64}) (\d+) (\d+) -->$/mu.exec(previous?.before ?? "");
  if (match?.[1] !== callerId) return false;
  const previousRun = Number(match[2]);
  if (previousRun !== runNumber) return previousRun > runNumber;
  const comparableAttempt =
    previous.currentHighs === null && verificationAttempt === undefined ? publishingAttempt : attempt;
  return Number(match[3]) > comparableAttempt;
}

const highSelector = String.raw`(.body | split("\n") | map(rtrimstr("\r"))) as $lines |
  ($lines[0] | capture("^${HIGH_MARKER}(?<fingerprint>[a-f0-9]{16})( (?<head>[a-f0-9]{40}|[a-f0-9]{64}))?(?<evidence> evidence)?(?: scope=(?<scope>[a-f0-9]{64}))? -->$")) as $marker |
  (["### HIGH: ", "**Location:** ", "**Why this is vulnerable:** ", "**Evidence:** ", "**Attack scenario:** ",
    "**Impact:** ", "**Suggested remediation:** "] as $fields |
    all(range(0; $fields | length); . as $i | ($lines[5 + 2 * $i] // "") |
      startswith($fields[$i]) and (ltrimstr($fields[$i]) | test("\\S")))) as $full |
  ([($lines[1] // "") | capture("^### (Verified HIGH|Verified HIGH again|Verified HIGH for human review|Previously reported HIGH requires confirmation) ${TITLE_MARKER}(?<title>[A-Za-z0-9+/=]{1,880}) -->$").title] | first // "") as $title |
  [.id | tostring] + [$marker.fingerprint, ($marker.head // ""), ($marker.scope // ""),
    $full, $title, (if $full and $title == "" then ($lines[5] | ltrimstr("### HIGH: ") | .[:1200]) else "" end),
    (if $full and $title == "" then ($lines[7] | .[:2000]) else "" end)] | @json`;
const pendingSelector = String.raw`(.body | split("\n")[0] | rtrimstr("\r") | capture("^${PENDING_MARKER}(?<scope>[a-f0-9]{64}) (?<head>[a-f0-9]{40}|[a-f0-9]{64}) (?<ids>[a-f0-9]{16}(?: [a-f0-9]{16})*) -->$")) as $m | [.id, $m.head, $m.scope, $m.ids] | @tsv`;
const pageSelector = String.raw`(.body | split("\n")[0] | rtrimstr("\r")) as $marker |
  (if $marker == "${COMMENT_MARKER}" then "0"
   else ($marker | capture("^${INDEX_MARKER}(?<page>[1-9][0-9]{0,8}) -->$") | .page) end) as $page | [$page, .id, .node_id] | @tsv`;
const metadata = listComments(`if (.body | startswith("${HIGH_MARKER}")) then (${highSelector} | "high " + .)
  elif (.body | startswith("${PENDING_MARKER}")) then (${pendingSelector} | "pending " + .)
  else (${pageSelector} | "page " + .) end`);
const records = readHistory(metadata.filter((line) => line.startsWith("high ")).map((line) => line.slice(5)));
const pendingNotes = [];
function addPending(id, head, scope, fingerprints) {
  if (!/^\d+$/u.test(id)) throw new Error("Invalid pending comment ID.");
  pendingNotes.push({ id, scope, fingerprints });
  for (const fingerprint of fingerprints) {
    const notes = records.get(fingerprint) ?? [];
    if (!hasEvidence(fingerprint, scope) && !notes.some((note) => note.pending && note.scope === scope)) {
      notes.push({ id, head, scope, pending: true });
    }
    records.set(fingerprint, notes);
  }
}
for (const row of metadata.filter((line) => line.startsWith("pending "))) {
  const [id, head, scope, ids] = row.slice(8).split("\t");
  addPending(id, head, scope, ids.split(" "));
}
function hasEvidence(fingerprint, scope) {
  const notes = records.get(fingerprint) ?? [];
  return notes.some((note) => note.full) && notes.some((note) => note.scope === scope && !note.pending);
}
const pageIds = new Map();
let summaryNode;
for (const row of metadata.filter((line) => line.startsWith("page "))) {
  const [page, id, nodeId] = row.slice(5).split("\t");
  if (!/^\d+$/u.test(page) || !/^\d+$/u.test(id)) throw new Error("Invalid summary comment metadata.");
  if (page === "0" && !pageIds.has(page)) summaryNode = nodeId;
  if (!pageIds.has(page)) pageIds.set(page, []);
  pageIds.get(page).push(id);
}

const priorBody = readBotSummary(summaryNode);
function previousSummary(pull) {
  return readSummaryHistory(priorBody, comparisonId(pull));
}

function requireComparison(pull) {
  if (!sameComparison(readPull(), pull)) throw new Error("The PR changed during publication. Retry the failed job.");
}

const updatedPages = new Set();
function updatePage(page, body, pull) {
  assertCommentBody(body, page === 0 ? COMMENT_MARKER : `${INDEX_MARKER}${page} -->`);
  requireComparison(pull);
  const key = String(page);
  const existing = pageIds.get(key)?.[0];
  const id = existing
    ? writeComment("PATCH", `repos/${repository}/issues/comments/${existing}`, body)
    : writeComment("POST", commentsEndpoint, body);
  if (!/^\d+$/u.test(id)) throw new Error("Invalid published comment ID.");
  if (!existing) pageIds.set(key, [id]);
  updatedPages.add(key);
  return id;
}

function statusBody(pull, heading, detail, notice = "") {
  return [
    COMMENT_MARKER,
    heading,
    "",
    `PR head \`${pull.head.slice(0, 12)}\`, base \`${pull.base.slice(0, 12)}\` on ${displayRef(pull.baseRef)}.`,
    detail,
    "",
    summaryHistory(comparisonId(pull), notice),
    ""
  ].join("\n");
}

const missingFindings = [...(currentHighs ?? [])].filter(([id]) => !hasEvidence(id, scope));
const eligible = missingFindings.length ? eligiblePull() : null;
if (eligible) {
  const missing = missingFindings
    .map(([id]) => id)
    .filter((id) => !pendingNotes.some((note) => note.scope === scope && note.fingerprints.includes(id)));
  if (missing.length) {
    const receipt = pendingNote(
      missing.map((id) => currentHighs.get(id)),
      headSha,
      scope,
      publication.source
    );
    addPending(writeComment("POST", commentsEndpoint, receipt), headSha, scope, missing);
  }
  const previous = previousSummary(eligible);
  const historical = !sameComparison(eligible, reviewed) || isNewer(previous);
  const pending = `Publication of verified HIGH findings is incomplete. See ${runLink}.`;
  const priorRows = historyRows(records, previous?.currentHighs, eligible.head, comparisonId(eligible));
  const priorNotice =
    previous?.notice?.replace(/^Publication of verified HIGH findings is incomplete\.[^\n]*(?:\n\n)?/u, "") ||
    priorRows.slice(0, SUMMARY_ROWS).join("\n");
  const detail =
    historical && previous
      ? previous.before + [pending, priorNotice].filter(Boolean).join("\n\n") + previous.after
      : statusBody(eligible, "## AI security review publication in progress", pending, priorNotice);
  updatePage(0, historical ? detail : stampBody(detail), eligible);
  for (const [fingerprint, finding] of missingFindings) {
    const notes = records.get(fingerprint) ?? [];
    const originalId = notes.find((note) => note.full)?.id;
    const body = findingNote(finding, headSha, publication.source, originalId, { id: scope, ...reviewed });
    if (!eligiblePull()) break;
    const id = writeComment("POST", commentsEndpoint, body);
    if (!/^\d+$/u.test(id)) throw new Error("GitHub returned an invalid finding note ID");
    records.set(fingerprint, [
      ...notes.filter((note) => !(note.pending && note.scope === scope)),
      { id, head: headSha, scope, full: !originalId, title: summaryTitle(finding.title) }
    ]);
  }
}

const live = currentHighs?.size ? readPull() : initialPull;
const liveScope = comparisonId(live);
const previous = previousSummary(live);
const obsoleteBase = !sameBase(live, reviewed);
const superseded = isNewer(previous);
const late = !sameComparison(live, reviewed) || superseded;
if ((obsoleteBase && previous) || (superseded && !currentHighs?.size)) {
  if (obsoleteBase || !publication) throw new Error("This review is unavailable for the current PR comparison.");
  process.exit(0);
}
const hasRecordedHigh = [...(currentHighs?.keys() ?? [])].some((id) =>
  records.get(id)?.some((note) => note.scope === scope)
);
if (!obsoleteBase && currentHighs?.size && !hasRecordedHigh) process.exit(0);
const rows = historyRows(records, late ? previous?.currentHighs : currentHighs, live.head, liveScope);
let indexId;
if (rows.length > SUMMARY_ROWS) {
  const pages = Math.ceil(rows.length / INDEX_PAGE_ROWS);
  for (let page = pages; page >= 1; page--) {
    const marker = `${INDEX_MARKER}${page} -->`;
    const lines = [
      marker,
      `## Recorded HIGH findings · page ${page} of ${pages}`,
      "",
      ...rows.slice((page - 1) * INDEX_PAGE_ROWS, page * INDEX_PAGE_ROWS)
    ];
    if (indexId) lines.push("", `[Next page](#issuecomment-${indexId})`);
    const pageBody = lines.join("\n");
    indexId = updatePage(page, pageBody, live);
  }
}
const notice = rows.length
  ? [
      `**Recorded HIGH findings (${rows.length})**`,
      "",
      ...(late && !obsoleteBase && hasRecordedHigh
        ? [
            `An earlier review reported a HIGH on \`${headSha.slice(0, 12)}\`. Check whether it still applies to \`${live.head.slice(0, 12)}\`.`,
            ""
          ]
        : []),
      ...rows.slice(0, SUMMARY_ROWS),
      ...(indexId ? ["", `[View all recorded HIGHs](#issuecomment-${indexId})`] : [])
    ].join("\n")
  : "";
let body;
if (late) {
  body = previous
    ? previous.before + notice + previous.after
    : statusBody(
        live,
        "## AI security review",
        `A review result for commit \`${live.head.slice(0, 12)}\` is unavailable in this summary. [Check workflow status](https://github.com/${repository}/pull/${prNumber}/checks).`,
        notice
      );
} else if (publication) {
  body = renderComment(publication.result, notice, { scope, baseRef: reviewed.baseRef, stamp });
} else {
  const detail = [
    `The review did not completely analyze commit \`${headSha.slice(0, 7)}\`.`,
    failedStage
      ? `Open the workflow run and inspect the failed stage (**${failedStage}**).`
      : "The verified result artifact is missing or invalid.",
    "This failure does not represent a clean security result.",
    `Open ${runLink}. Re-run failed jobs while their artifacts remain available.`
  ].join("\n");
  body = stampBody(statusBody(live, "## AI security review did not complete", detail, notice));
}
updatePage(0, body, live);
const completedReceipts = pendingNotes
  .filter((note) => note.fingerprints.every((id) => hasEvidence(id, note.scope)))
  .map((note) => note.id);
const obsoletePages = [...pageIds].flatMap(([page, ids]) => (updatedPages.has(page) ? ids.slice(1) : ids));
for (const id of [...obsoletePages, ...completedReceipts]) {
  requireComparison(live);
  gh(["api", "--method", "DELETE", `repos/${repository}/issues/comments/${id}`]);
}
if (obsoleteBase) throw new Error("The PR target changed. A fresh review of its current base is required.");
if (!publication) throw new Error("AI security review did not complete.");
