import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertCommentBody, COMMENT_MARKER, MAX_COMMENT_BYTES } from "./comment-contract.mjs";
import {
  findingNote,
  HIGH_MARKER,
  historyNotice,
  readHistory,
  REVIEWED_TASK,
  verificationLink,
  verifiedHighs
} from "./finding-history.mjs";
import { renderComment } from "./rendering.mjs";
import { reviewStageFailure } from "./review-stage-failure.mjs";
import { requiredEnvironment } from "./script-utils.mjs";

const headSha = requiredEnvironment("HEAD_SHA");
const prNumber = requiredEnvironment("PR_NUMBER");
const repository = requiredEnvironment("REPOSITORY");
const resultDirectory = path.resolve(requiredEnvironment("RESULT_DIRECTORY"));
const runUrl = requiredEnvironment("RUN_URL");
const runnerTemp = path.resolve(requiredEnvironment("RUNNER_TEMP"));

if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(headSha)) throw new Error("HEAD_SHA must be a full commit hash");
if (!/^\d+$/u.test(prNumber)) throw new Error("PR_NUMBER must be numeric");
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) throw new Error("REPOSITORY is invalid");

function gh(arguments_) {
  return execFileSync("gh", arguments_, { encoding: "utf8" }).trim();
}

const currentHeadSha = gh(["api", `repos/${repository}/pulls/${prNumber}`, "--jq", ".head.sha"]);
const commentsEndpoint = `repos/${repository}/issues/${prNumber}/comments`;
const payloadFile = path.join(runnerTemp, "ai-security-review-comment.json");

function listComments(selector) {
  return gh([
    "api",
    "--paginate",
    `${commentsEndpoint}?per_page=100`,
    "--jq",
    `.[] | select(.user.login == "github-actions[bot]") | ${selector}`
  ]);
}

function writeComment(method, endpoint, body) {
  writeFileSync(payloadFile, JSON.stringify({ body }));
  return gh(["api", "--method", method, endpoint, "--input", payloadFile, "--jq", ".id"]);
}

const resultFile = path.join(resultDirectory, "result.json");
const commentFile = path.join(resultDirectory, "comment.md");
const failedStage = reviewStageFailure(process.env);
let result = null;
if (!failedStage) {
  try {
    result = JSON.parse(readFileSync(resultFile, "utf8"));
  } catch {
    result = null;
  }
}

const validResult = result?.status === "complete" && result.head_sha === headSha && Array.isArray(result.findings);

let currentHighs = null;
if (validResult) {
  if (!existsSync(commentFile) || statSync(commentFile).size === 0) {
    throw new Error("The completed review comment artifact is empty.");
  }
  if (statSync(commentFile).size > MAX_COMMENT_BYTES)
    throw new Error(`Comment artifact exceeds ${MAX_COMMENT_BYTES} bytes.`);
  const suppliedBody = readFileSync(commentFile, "utf8");
  assertCommentBody(suppliedBody);
  if (suppliedBody !== renderComment(result))
    throw new Error("Comment artifact does not match the safely rendered result.");
  currentHighs = verifiedHighs(result);
}

const stale = currentHeadSha !== headSha;
if (stale && !currentHighs?.size) process.exit(0);

const records = readHistory(
  listComments(
    String.raw`select(.body | startswith("${HIGH_MARKER}")) | (.body | split("\n") | map(rtrimstr("\r"))) as $lines |
  ($lines[0] | capture("^${HIGH_MARKER}(?<fingerprint>[a-f0-9]{16})( (?<head>[a-f0-9]{40}|[a-f0-9]{64}))?(?<evidence> evidence)? -->$")) as $marker |
  ($lines[3] // "") as $first |
  (if ($first | startswith("**Finding:** ")) and (($lines[6] // "") | startswith("Verified on commit ")) then $lines[8]
   elif ($first | startswith("Review the [original finding](")) and (($lines[5] // "") | startswith("Verified on commit ")) then $lines[7]
   elif $lines[2] == "" and $lines[4] == "" then $first else null end) as $task |
  (["### HIGH: ", "**Location:** ", "**Why this is vulnerable:** ", "**Evidence:** ", "**Attack scenario:** ",
    "**Impact:** ", "**Suggested remediation:** "] as $fields |
    all(range(0; $fields | length); . as $i | ($lines[5 + 2 * $i] // "") |
      startswith($fields[$i]) and (ltrimstr($fields[$i]) | test("\\S")))) as $full |
  ([$lines[3], $lines[5]] | map(strings | capture("^Review the \\[original finding\\]\\(#issuecomment-(?<id>[0-9]+)\\)") | .id) | first // "") as $original |
  [.id, $marker.fingerprint, ($marker.head // ""), $original, (if $marker.evidence == " evidence" then "evidence"
    else ($task == "- [x] ${REVIEWED_TASK}" or $task == "- [X] ${REVIEWED_TASK}") end), $full] | @tsv`
  )
);
for (const [fingerprint, finding] of currentHighs ?? []) {
  const notes = records.get(fingerprint) ?? [];
  const checkboxId = notes.find((note) => note.head === headSha && !note.evidenceOnly)?.id;
  const originalId = notes.find((note) => note.full)?.id;
  if (originalId && checkboxId) continue;
  const source = verificationLink(result, runUrl, repository);
  const body = findingNote(finding, headSha, source, { originalId, checkboxId });
  const id = writeComment("POST", commentsEndpoint, body);
  if (!/^\d+$/u.test(id)) throw new Error("GitHub returned an invalid finding note ID");
  notes.push({ id, head: headSha, reviewed: false, evidenceOnly: Boolean(checkboxId), full: !originalId, originalId });
  records.set(fingerprint, notes);
}
if (stale) process.exit(0);

const notice = historyNotice(records, currentHighs, currentHeadSha);
let body;
if (validResult) {
  body = renderComment(result, notice);
} else {
  const shortSha = headSha.slice(0, 7);
  body = [
    COMMENT_MARKER,
    "## AI security review did not complete",
    "",
    ...(notice ? [notice, ""] : []),
    `The review did not completely analyze commit \`${shortSha}\`.`,
    failedStage
      ? `Open the workflow run and inspect the failed stage (**${failedStage}**).`
      : "The verified result artifact is missing or invalid.",
    "This failure does not represent a clean security result.",
    "",
    `[Open the workflow run](${runUrl}).`,
    "",
    "Fix the reported failure, then re-run failed jobs while prerequisite artifacts remain available. If artifacts are missing or expired, re-run all jobs or push a new commit.",
    ""
  ].join("\n");
}

const commentIds = listComments(`select(.body | startswith("${COMMENT_MARKER}")) | .id`).split("\n").filter(Boolean);
if (commentIds.some((id) => !/^\d+$/u.test(id))) throw new Error("GitHub returned an invalid comment ID");
if (gh(["api", `repos/${repository}/pulls/${prNumber}`, "--jq", ".head.sha"]) !== headSha) process.exit(0);
if (commentIds.length === 0) {
  writeComment("POST", commentsEndpoint, body);
} else {
  writeComment("PATCH", `repos/${repository}/issues/comments/${commentIds[0]}`, body);
  for (const commentId of commentIds.slice(1)) {
    gh(["api", "--method", "DELETE", `repos/${repository}/issues/comments/${commentId}`]);
  }
}
if (!validResult) throw new Error("AI security review did not complete; published a failure comment.");
