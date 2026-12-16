import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Parser } from "commonmark";
import { COMMENT_MARKER, comparisonId, MAX_COMMENT_BYTES } from "../scripts/comment-contract.mjs";
import {
  findingNote,
  HIGH_MARKER,
  historyRows,
  INDEX_MARKER,
  PENDING_MARKER,
  pendingNote
} from "../scripts/finding-history.mjs";
import { MAX_VERIFIABLE_CANDIDATES } from "../scripts/review-contract.mjs";
import { renderComment, renderFinding } from "../scripts/rendering.mjs";
import {
  buildFinalResult,
  mergeCandidateLists,
  validateCandidateOutput,
  validateVerdictOutput
} from "../scripts/review-results.mjs";
import { batch, candidateOutput, commentBoundaryOutput } from "./candidate-fixture.mjs";

const script = fileURLToPath(new URL("../scripts/publish-result.mjs", import.meta.url));
const headSha = "a".repeat(40);

const baseSha = "d".repeat(40);
const workflowRef = "matter-labs/fixture/.github/workflows/review.yml@refs/pull/42/merge";
function renderPublished(result) {
  return renderComment({ ...result, base_sha: baseSha }, "", {
    scope: comparisonId({ baseRef: "main", base: baseSha, head: result.head_sha }),
    baseRef: "main"
  });
}
function runPublication({
  comments = [],
  result,
  comment,
  currentHeadSha = headSha,
  reviewedHeadSha = headSha,
  privateRepo = false,
  ancestor = true,
  inBase = false,
  headSequence = [],
  baseSequence = [],
  refSequence = [],
  failNote = 0,
  headAfterNote,
  uncertainWrite = false,
  reachableHeads = [],
  reviewedBaseRef = "main",
  reviewedBaseSha = baseSha,
  stages = {}
}) {
  const temporaryRoot = mkdtempSync(path.join(tmpdir(), "ai-security-review-publish-"));
  const binaryDirectory = path.join(temporaryRoot, "bin");
  const resultDirectory = path.join(temporaryRoot, "result");
  const logFile = path.join(temporaryRoot, "gh-calls.jsonl");
  const commentsFile = path.join(temporaryRoot, "comments.json");
  if (typeof comments === "string") {
    comments = comments
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((id) => ({
        id: Number(id),
        user: { login: "github-actions[bot]" },
        body: COMMENT_MARKER
      }));
  }
  writeFileSync(commentsFile, JSON.stringify(comments));
  mkdirSync(binaryDirectory);
  mkdirSync(resultDirectory);
  const fakeGh = path.join(binaryDirectory, "gh");
  writeFileSync(
    fakeGh,
    `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + "\\n");
if (args.some((value) => value.endsWith("/pulls/42"))) {
  const reads = readFileSync(process.env.FAKE_GH_LOG, "utf8").trim().split("\\n").filter(line => JSON.parse(line).some(value => value.endsWith("/pulls/42"))).length;
  const sequence = JSON.parse(process.env.FAKE_HEAD_SEQUENCE || "[]");
  const atRead = (values, fallback) => values[Math.min(values.length, reads)-1] || fallback;
  const posted = JSON.parse(readFileSync(process.env.FAKE_GH_COMMENTS_FILE, "utf8")).some(c => c.body.startsWith("<!-- matter-labs-ai-review-high "));
  const head = posted && process.env.FAKE_AFTER_NOTE || atRead(sequence, process.env.FAKE_GH_HEAD);
  process.stdout.write(JSON.stringify({
    head, base: atRead(JSON.parse(process.env.FAKE_BASE_SEQUENCE || "[]"), process.env.BASE_SHA),
    baseRef: atRead(JSON.parse(process.env.FAKE_REF_SEQUENCE || "[]"), process.env.BASE_REF), private: process.env.FAKE_PRIVATE === "true"
  }));
} else if (args.some(value => value.includes("/compare/"))) {
  if (process.env.FAKE_ANCESTOR === "error") process.exit(1);
  const inBase = args.some(value => value.includes("..." + "d".repeat(40) + "?"));
  const reachable = JSON.parse(process.env.FAKE_REACHABLE || "[]");
  const inHead = reachable.length ? String(reachable.some(sha=>args.some(value=>value.includes("..."+sha+"?")))) : process.env.FAKE_ANCESTOR;
  const contains = inBase ? process.env.FAKE_IN_BASE : inHead;
  process.stdout.write(contains === "true" ? process.env.HEAD_SHA : "f".repeat(40));
}
else {
  const comments = JSON.parse(readFileSync(process.env.FAKE_GH_COMMENTS_FILE, "utf8"));
  if (args[1] === "graphql") {
    const nodeId = args.find(arg => arg.startsWith("id=")).slice(3);
    const comment = comments.find(entry => "comment-" + entry.id === nodeId);
    const node = comment && { body: comment.body, author: comment.user, editor: comment.editor ?? null, lastEditedAt: comment.lastEditedAt ?? null };
    process.stdout.write(JSON.stringify({data: {node}}));
  } else if (args.some(value => value.includes("?per_page=100&page="))) {
    const page = Number(args.find(value => value.includes("&page=")).split("&page=")[1]);
    const selected = spawnSync("jq", ["-r", args[args.indexOf("--jq") + 1]], {
      input: JSON.stringify(comments.slice((page-1)*100, page*100).map(entry => ({...entry, node_id: "comment-" + entry.id}))), encoding: "utf8"
    });
    if (selected.status !== 0) throw new Error(selected.stderr || "Comment selector failed");
    process.stdout.write(selected.stdout);
  } else {
    const method = args[args.indexOf("--method") + 1];
    const endpoint = args.find((value) => value.startsWith("repos/"));
    const id = Number(endpoint.split("/").at(-1));
    const index = comments.findIndex((comment) => comment.id === id);
    if (method === "DELETE") {
      if (index === -1) throw new Error("Comment not found");
      comments.splice(index, 1);
    } else {
      const { body } = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8"));
      if (method === "POST" && body.startsWith("<!-- matter-labs-ai-review-high ") && comments.filter(c=>c.body.startsWith("<!-- matter-labs-ai-review-high ")).length + 1 === Number(process.env.FAKE_FAIL_NOTE)) process.exit(1);
      if (method === "POST") comments.push({ id: Math.max(0, ...comments.map((comment) => comment.id)) + 1, user: { login: "github-actions[bot]" }, body });
      else if (method === "PATCH" && index !== -1) {
        comments[index].body = body;
        delete comments[index].editor;
        delete comments[index].lastEditedAt;
      }
      else throw new Error("Unexpected comment mutation");
      process.stdout.write(String(method === "POST" ? comments.at(-1).id : id));
    }
    writeFileSync(process.env.FAKE_GH_COMMENTS_FILE, JSON.stringify(comments));
    if (method === "POST" && process.env.FAKE_UNCERTAIN === "true" && comments.at(-1)?.body.startsWith("<!-- matter-labs-ai-review-high ")) process.exit(1);
  }
}
`
  );
  chmodSync(fakeGh, 0o755);
  if (result !== undefined)
    writeFileSync(path.join(resultDirectory, "result.json"), JSON.stringify({ base_sha: reviewedBaseSha, ...result }));
  if (comment !== undefined) writeFileSync(path.join(resultDirectory, "comment.md"), comment);

  const processResult = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      DOWNLOAD_RESULT: "success",
      PREPARE_RESULT: "success",
      PREPARE_CLI_RESULT: "success",
      HAS_BATCHES: "true",
      REVIEW_RESULT: "success",
      VERIFY_RESULT: "success",
      GITHUB_RUN_ATTEMPT: String(result?.run_attempt || 1),
      VERIFICATION_ATTEMPT: String(result?.run_attempt || 1),
      GITHUB_WORKFLOW_REF: workflowRef,
      GITHUB_RUN_NUMBER: "1",
      FINDING_COUNT: String(result?.findings?.length ?? 0),
      ...stages,
      BASE_SHA: reviewedBaseSha,
      BASE_REF: reviewedBaseRef,
      FAKE_BASE_SEQUENCE: JSON.stringify(baseSequence),
      FAKE_REF_SEQUENCE: JSON.stringify(refSequence),
      FAKE_FAIL_NOTE: String(failNote),
      FAKE_AFTER_NOTE: headAfterNote || "",
      FAKE_UNCERTAIN: String(uncertainWrite),
      FAKE_REACHABLE: JSON.stringify(reachableHeads),
      FAKE_GH_COMMENTS_FILE: commentsFile,
      FAKE_GH_HEAD: currentHeadSha,
      FAKE_HEAD_SEQUENCE: JSON.stringify(headSequence),
      FAKE_PRIVATE: String(privateRepo),
      FAKE_ANCESTOR: String(ancestor),
      FAKE_IN_BASE: String(inBase),
      FAKE_GH_LOG: logFile,
      GH_TOKEN: "test-token",
      HEAD_SHA: reviewedHeadSha,
      PATH: `${binaryDirectory}:${process.env.PATH}`,
      PR_NUMBER: "42",
      REPOSITORY: "matter-labs/fixture",
      RESULT_DIRECTORY: resultDirectory,
      RUNNER_TEMP: temporaryRoot,
      RUN_URL: "https://github.com/matter-labs/fixture/actions/runs/1"
    }
  });
  const calls = readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    temporaryRoot,
    processResult,
    calls,
    comments: JSON.parse(readFileSync(commentsFile, "utf8"))
  };
}

function unrelatedComments() {
  return [
    { id: 1, user: { login: "github-actions[bot]" }, body: "<!-- ai-security-review-status -->\nLegacy failure" },
    { id: 2, user: { login: "human-reviewer" }, body: `${COMMENT_MARKER}\nHuman discussion` },
    { id: 3, user: { login: "other-app[bot]" }, body: `${COMMENT_MARKER}\nOther bot` },
    { id: 4, user: { login: "github-actions[bot]" }, body: `Quoted marker: ${COMMENT_MARKER}` },
    { id: 5, user: { login: "github-actions[bot]" }, body: "Legacy security finding" }
  ];
}

test("publication never mutates legacy, human, other-bot, or quoted-marker comments", (t) => {
  const findings = {
    status: "complete",
    head_sha: headSha,
    findings: validateCandidateOutput(candidateOutput({ severity: "MEDIUM" }), batch)
  };
  const clean = { status: "complete", head_sha: headSha, findings: [] };
  const notice = { ...clean, dependency_review: { unclassified: 1 } };
  for (const result of [findings, clean, notice, undefined]) {
    const unrelated = unrelatedComments();
    const fixture = runPublication({
      comments: [
        ...unrelated,
        { id: 101, user: { login: "github-actions[bot]" }, body: `${COMMENT_MARKER}\nOld result` },
        { id: 102, user: { login: "github-actions[bot]" }, body: `${COMMENT_MARKER}\nDuplicate` }
      ],
      result,
      comment: result ? renderComment(result) : undefined
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, result ? 0 : 1, fixture.processResult.stderr);
    assert.deepEqual(
      fixture.comments.filter((comment) => comment.id < 100),
      unrelated
    );
    const owned = fixture.comments.filter((comment) => comment.id >= 100);
    assert.equal(owned.length, 1);
    if (owned.length) assert.equal(owned[0].id, 101);
  }
});

test("queued publishers reuse one owned comment and reject an older head after a newer result", (t) => {
  const result = {
    status: "complete",
    head_sha: headSha,
    findings: validateCandidateOutput(candidateOutput({ severity: "MEDIUM" }), batch)
  };
  const newerSha = "b".repeat(40);
  const newerResult = { ...result, head_sha: newerSha };
  let comments = unrelatedComments();
  for (const [nextResult, currentHeadSha] of [
    [result, headSha],
    [result, headSha],
    [newerResult, newerSha],
    [result, newerSha]
  ]) {
    const fixture = runPublication({
      comments,
      result: nextResult,
      comment: renderComment(nextResult),
      currentHeadSha,
      reviewedHeadSha: nextResult.head_sha
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    assert.deepEqual(fixture.comments.slice(0, 5), unrelatedComments());
    assert.equal(fixture.comments.length, 6);
    if (currentHeadSha !== nextResult.head_sha) {
      assert.deepEqual(fixture.comments, comments);
      assert.equal(fixture.calls.length, 1);
    } else {
      assert.equal(
        fixture.comments.at(-1).body.replace(/^<!-- ai-security-review-publication .* -->\n/mu, ""),
        renderPublished(nextResult)
      );
    }
    comments = fixture.comments;
  }
});

test("publication updates one bot-owned sticky comment and deletes duplicates", () => {
  const result = {
    status: "complete",
    head_sha: headSha,
    findings: validateCandidateOutput(candidateOutput({ severity: "MEDIUM" }), batch)
  };
  const fixture = runPublication({
    comments: "101\n102\n",
    result,
    comment: renderComment(result)
  });
  try {
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    assert.ok(fixture.calls.some((call) => call.includes("repos/matter-labs/fixture/issues/comments/101")));
    assert.ok(fixture.calls.some((call) => call.includes("PATCH")));
    assert.ok(fixture.calls.some((call) => call.includes("repos/matter-labs/fixture/issues/comments/102")));
    assert.ok(fixture.calls.some((call) => call.includes("DELETE")));
  } finally {
    rmSync(fixture.temporaryRoot, { recursive: true, force: true });
  }
});

test("publication updates the existing comment after a clean result", () => {
  const result = { status: "complete", head_sha: headSha, findings: [] };
  const fixture = runPublication({
    comments: "101\n",
    result,
    comment: renderComment(result)
  });
  try {
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    assert.ok(!fixture.calls.some((call) => call.includes("DELETE")));
    assert.ok(fixture.calls.some((call) => call.includes("PATCH")));
  } finally {
    rmSync(fixture.temporaryRoot, { recursive: true, force: true });
  }
});

test("publication retains the human-review notice when AI reports no findings", (t) => {
  for (const [metadata, notice] of [
    [{ dependency_review: { unclassified: 2 } }, /2 dependency change records remain unclassified/u],
    [
      { review_warnings: [{ kind: "prompt-injection", signals: ["instruction-override"] }] },
      /Potential prompt-injection instructions/u
    ],
    [
      { submodule_changes: [{ path: "lib/sub", before: "a".repeat(40), after: "b".repeat(40) }] },
      /1 submodule path changes require human review/u
    ]
  ]) {
    const result = { status: "complete", head_sha: headSha, findings: [], ...metadata };
    const fixture = runPublication({ comments: "101\n", result, comment: renderComment(result) });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    assert.ok(fixture.calls.some((call) => call.includes("PATCH")));
    assert.ok(!fixture.calls.some((call) => call.includes("DELETE")));
    const payload = JSON.parse(
      readFileSync(path.join(fixture.temporaryRoot, "ai-security-review-comment.json"), "utf8")
    );
    assert.match(payload.body, notice);
  }
});

test("publication preserves findings and blocking policy near the byte limit", (t) => {
  const result = {
    status: "complete",
    fail_on_findings: true,
    head_sha: headSha,
    findings: validateCandidateOutput(commentBoundaryOutput(), batch).map((finding) => ({
      ...finding,
      verification: { fingerprint: finding.fingerprint, verdict: "CONFIRMED", confidence: "HIGH" }
    }))
  };
  const comment = renderComment(result);
  const fixture = runPublication({ result, comment });
  t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
  assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
  assert.ok(fixture.calls.some((call) => call.includes("--jq") && call.at(-1).includes(comment.split("\n")[0])));
  const payload = JSON.parse(readFileSync(path.join(fixture.temporaryRoot, "ai-security-review-comment.json"), "utf8"));
  assert.match(payload.body, /Recorded HIGH findings \(9\)/u);
  assert.match(payload.body, /### HIGH:/u);
  const notes = fixture.comments.filter((entry) => entry.body.startsWith(HIGH_MARKER));
  assert.equal(notes.length, 9);
  for (const finding of result.findings) {
    const note = notes.find((entry) => entry.body.startsWith(HIGH_MARKER + finding.fingerprint));
    assert.ok(note.body.includes(renderFinding(finding)));
  }
  assert.match(payload.body, /HIGH or MEDIUM findings fail the workflow/u);
  assert.ok(Buffer.byteLength(payload.body, "utf8") <= 60_000);
});

test("publication independently rejects oversized and incorrectly marked artifacts", (t) => {
  for (const comment of [
    undefined,
    "",
    `<!-- matter-labs-ai-security-review -->\n${"😀".repeat(15_000)}`,
    "## Wrong marker\n"
  ]) {
    const fixture = runPublication({
      comments: "101\n",
      result: { status: "complete", head_sha: headSha, findings: [] },
      comment
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.notEqual(fixture.processResult.status, 0);
    assert.match(fixture.comments[0].body, /missing or invalid/u);
    assert.equal(fixture.comments[0].id, 101);
    assert.match(fixture.comments[0].body, /AI security review did not complete/u);
  }
});

test("publication posts a failing status when the result artifact is missing", () => {
  const fixture = runPublication({});
  try {
    assert.notEqual(fixture.processResult.status, 0);
    assert.ok(fixture.calls.some((call) => call.includes("POST")));
    const payload = JSON.parse(
      readFileSync(path.join(fixture.temporaryRoot, "ai-security-review-comment.json"), "utf8")
    );
    assert.match(payload.body, /did not completely analyze commit `aaaaaaa`/u);
    assert.match(payload.body, /does not represent a clean security result/u);
  } finally {
    rmSync(fixture.temporaryRoot, { recursive: true, force: true });
  }
});

test("preparation failure replaces an old clean result with the original failing job", (t) => {
  const result = { status: "complete", head_sha: headSha, findings: [] };
  const fixture = runPublication({
    result,
    comment: renderComment(result),
    comments: [],
    stages: { PREPARE_RESULT: "failure", HAS_BATCHES: "", REVIEW_RESULT: "skipped", VERIFY_RESULT: "skipped" }
  });
  t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
  assert.equal(fixture.processResult.status, 1);
  assert.match(fixture.comments[0].body, /inspect the failed stage \(\*\*Prepare review plan\*\*\)/u);
});

test("publication does not overwrite the current comment from a stale run", () => {
  const result = {
    status: "complete",
    head_sha: headSha,
    findings: validateCandidateOutput(candidateOutput({ severity: "MEDIUM" }), batch)
  };
  const fixture = runPublication({
    comments: "101\n",
    result,
    comment: renderComment(result)
  });
  try {
    const processResult = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        FAKE_GH_COMMENTS_FILE: path.join(fixture.temporaryRoot, "comments.json"),
        FAKE_GH_HEAD: "b".repeat(40),
        DOWNLOAD_RESULT: "success",
        PREPARE_RESULT: "success",
        PREPARE_CLI_RESULT: "success",
        REVIEW_RESULT: "success",
        VERIFY_RESULT: "success",
        HAS_BATCHES: "true",
        FAKE_GH_LOG: path.join(fixture.temporaryRoot, "stale-gh-calls.jsonl"),
        GH_TOKEN: "test-token",
        HEAD_SHA: headSha,
        BASE_SHA: baseSha,
        BASE_REF: "main",
        GITHUB_WORKFLOW_REF: workflowRef,
        GITHUB_RUN_NUMBER: "1",
        GITHUB_RUN_ATTEMPT: "1",
        FINDING_COUNT: String(result.findings.length),
        PATH: `${path.join(fixture.temporaryRoot, "bin")}:${process.env.PATH}`,
        PR_NUMBER: "42",
        REPOSITORY: "matter-labs/fixture",
        RESULT_DIRECTORY: path.join(fixture.temporaryRoot, "result"),
        RUNNER_TEMP: fixture.temporaryRoot,
        RUN_URL: "https://github.com/matter-labs/fixture/actions/runs/1"
      }
    });
    assert.equal(processResult.status, 0, processResult.stderr);
    const calls = readFileSync(path.join(fixture.temporaryRoot, "stale-gh-calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes("repos/matter-labs/fixture/pulls/42"));
  } finally {
    rmSync(fixture.temporaryRoot, { recursive: true, force: true });
  }
});

test("publication rejects unredacted or inconsistent comment artifacts without publishing artifact text", (t) => {
  const result = {
    status: "complete",
    head_sha: headSha,
    findings: validateCandidateOutput(candidateOutput({ severity: "MEDIUM" }), batch)
  };
  const secret = `glpat-${"a".repeat(20)}`;
  for (const extra of [secret, "Extra unvalidated text"]) {
    const fixture = runPublication({ comments: "101\n102\n", result, comment: `${renderComment(result)}${extra}\n` });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.notEqual(fixture.processResult.status, 0);
    assert.ok(!fixture.comments[0].body.includes(extra));
    assert.ok(!fixture.processResult.stderr.includes(secret));
    assert.match(fixture.comments[0].body, /AI security review did not complete/u);
  }
});

test("publication applies the floor independently of candidate validation", (t) => {
  const secret = "postgresql://fixture:fake-pass@db.example/app";
  const result = {
    status: "complete",
    head_sha: headSha,
    findings: [
      { ...candidateOutput({ description: secret, severity: "MEDIUM" }).findings[0], fingerprint: "ab".repeat(8) }
    ]
  };
  const comment = renderComment(result);
  assert.doesNotMatch(comment, /fake-pass/u);
  const fixture = runPublication({ result, comment });
  t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
  assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
  const payload = readFileSync(path.join(fixture.temporaryRoot, "ai-security-review-comment.json"), "utf8");
  assert.doesNotMatch(payload, /fake-pass/u);
});

test("validation through outgoing publication preserves identifiers and never quotes recognized secrets", (t) => {
  const token = `ghp_${"a".repeat(24)}`;
  const file = `src/${token}/${"ab".repeat(32)}.ts`;
  const address = `0x${"ab".repeat(20)}`;
  const pathBatch = { ...batch, units: [{ ...batch.units[0], path: file }] };
  const candidates = validateCandidateOutput(
    candidateOutput({
      file,
      title: `Credential exposure for ${address}`,
      evidence: "postgresql://fixture:fake-pass@db.example/app",
      description: `glpat-${"b".repeat(20)}`,
      attack_scenario: `Authorization: Bearer ${"c".repeat(24)}`,
      impact: `npm_${"d".repeat(36)}`,
      remediation: `-----BEGIN PRIVATE KEY-----\n${"e".repeat(100)}`
    }),
    pathBatch
  );
  assert.equal(candidates[0].file, file);
  const verdicts = validateVerdictOutput(
    {
      verdicts: [
        {
          fingerprint: candidates[0].fingerprint,
          verdict: "CONFIRMED",
          confidence: "HIGH",
          reason: `mnemonic: ${"word ".repeat(12)}`
        }
      ]
    },
    candidates
  );
  const result = buildFinalResult(
    {
      repository: "matter-labs/fixture",
      baseSha,
      headSha,
      units: pathBatch.units,
      eligibleFiles: [file],
      skippedFiles: []
    },
    mergeCandidateLists([candidates]),
    verdicts
  );
  const fixture = runPublication({ result, comment: renderComment(result) });
  t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
  assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
  const { body } = JSON.parse(
    readFileSync(path.join(fixture.temporaryRoot, "ai-security-review-comment.json"), "utf8")
  );
  const note = fixture.comments.find((comment) => comment.body.startsWith(HIGH_MARKER));
  assert.ok(note);
  for (const secret of [
    token,
    "fake-pass",
    "b".repeat(20),
    "c".repeat(24),
    "e".repeat(36),
    "e".repeat(100),
    "word word"
  ]) {
    assert.ok(!body.includes(secret));
    assert.ok(!note.body.includes(secret));
  }
  assert.ok(body.includes(address));
  assert.ok(body.includes("ab".repeat(32)));
  assert.ok(body.includes(candidates[0].fingerprint));
  assert.equal(result.findings[0].file, file);
});

function highResult(sha = headSha, title = "Review the changed permission") {
  const [finding] = validateCandidateOutput(candidateOutput({ title }), batch);
  return {
    status: "complete",
    head_sha: sha,
    run_url: "https://github.com/matter-labs/fixture/actions/runs/1",
    run_attempt: 1,
    findings: [
      {
        ...finding,
        verification: { fingerprint: finding.fingerprint, confidence: "HIGH", verdict: "CONFIRMED" }
      }
    ]
  };
}

test("a HIGH note survives clean reruns, new commits, publication retries and a failed review", (t) => {
  let comments = [{ id: 1, user: { login: "fixture-user" }, body: HIGH_MARKER + "1234567890abcdef -->" }];
  function publish(result, options = {}) {
    const fixture = runPublication({
      comments,
      result,
      reviewedHeadSha: result.head_sha,
      currentHeadSha: result.head_sha,
      comment: renderComment(result),
      ...options
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    comments = fixture.comments;
    return fixture;
  }
  const high = highResult();
  const first = publish(high, { stages: { GITHUB_RUN_ATTEMPT: "3" } });
  assert.equal(first.processResult.status, 0, first.processResult.stderr);
  const original = comments.find((c) => c.user.login === "github-actions[bot]" && c.body.startsWith(HIGH_MARKER));
  assert.match(original.body, /actions\/runs\/1\/attempts\/1/u);
  const finding = high.findings[0];
  const fullDetails = renderFinding(finding);
  assert.ok(renderComment(high).includes(fullDetails));
  assert.ok(original.body.includes(fullDetails));
  for (const field of ["title", "description", "evidence", "attack_scenario", "impact", "remediation"]) {
    assert.ok(original.body.includes(finding[field]), field);
  }
  assert.ok(original.body.includes(`${finding.file}:${finding.line}`));
  const sticky = () => comments.find((c) => c.body.startsWith(COMMENT_MARKER)).body;
  // A retry can see a note created before the status comment was written.
  comments = comments.filter((c) => !c.body.startsWith(COMMENT_MARKER));
  assert.equal(publish(high).processResult.status, 0);
  assert.equal(comments.length, 3);
  const secondHigh = { ...high, run_attempt: 2 };
  assert.equal(publish(secondHigh).processResult.status, 0);
  assert.deepEqual(
    comments.find((entry) => entry.id === original.id),
    original
  );
  const clean = { ...high, run_attempt: 3, findings: [] };
  for (let attempt = 0; attempt < 20; attempt++) {
    assert.equal(publish(clean).processResult.status, 0);
    assert.match(sticky(), /This run reported 0 verified findings\.[\s\S]*Recorded HIGH findings/u);
    assert.match(sticky(), /earlier on this commit/u);
  }
  const next = { ...clean, head_sha: "b".repeat(40) };
  assert.equal(publish(next).processResult.status, 0);
  assert.ok(sticky().includes(`#issuecomment-${original.id}`));
  assert.equal(publish(next, { stages: { VERIFY_RESULT: "failure" } }).processResult.status, 1);
  assert.match(sticky(), /Recorded HIGH findings \(1\)/u);
  assert.doesNotMatch(sticky(), /earlier on this commit/u);
  assert.deepEqual(
    comments.find((c) => c.id === original.id),
    original
  );
  comments.find((c) => c.id === original.id).body = original.body + "\nfixture reviewer text";
  assert.equal(publish(next).processResult.status, 0);
  assert.ok(sticky().includes(`[Full finding](#issuecomment-${original.id})`));
  assert.doesNotMatch(sticky(), /fixture reviewer text/u);
});

test("different HIGHs with equal counts stay distinct, including a late HIGH on an older commit", (t) => {
  const first = highResult();
  const newer = highResult("b".repeat(40), "Check the session lifetime");
  const clean = { ...newer, findings: [] };
  let comments = [];
  for (const [result, current] of [
    [clean, newer.head_sha],
    [first, newer.head_sha],
    [newer, newer.head_sha]
  ]) {
    const fixture = runPublication({
      comments,
      result,
      comment: renderComment(result),
      currentHeadSha: current,
      reviewedHeadSha: result.head_sha
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    if (result === first) {
      const summary = fixture.comments[0].body;
      assert.equal(fixture.comments[0].id, comments[0].id);
      assert.match(summary, /This run reported 0 verified findings/u);
      assert.ok(summary.includes(`Reviewed commit: \`${newer.head_sha.slice(0, 12)}\``));
      assert.ok(summary.includes(`${first.head_sha.slice(0, 12)}\` (earlier commit)`));
      assert.ok(summary.includes(`[Full finding](#issuecomment-${fixture.comments[1].id})`));
    }
    comments = fixture.comments;
  }
  assert.equal(comments.filter((c) => c.body.startsWith(HIGH_MARKER)).length, 2);
  assert.match(comments[0].body, /earlier commit/u);
});

test("a late HIGH refresh preserves the current report, including warnings, findings and failures", (t) => {
  const older = highResult();
  const newer = "b".repeat(40);
  const current = {
    ...older,
    head_sha: newer,
    fail_on_findings: true,
    dependency_review: { unclassified: 2 },
    findings: validateCandidateOutput(commentBoundaryOutput(), batch).map((finding) => ({
      ...finding,
      severity: "MEDIUM"
    }))
  };
  for (const stages of [{}, { VERIFY_RESULT: "failure" }]) {
    const published = runPublication({
      result: current,
      comment: renderComment(current),
      currentHeadSha: newer,
      reviewedHeadSha: newer,
      stages
    });
    t.after(() => rmSync(published.temporaryRoot, { recursive: true, force: true }));
    assert.equal(published.processResult.status, stages.VERIFY_RESULT ? 1 : 0, published.processResult.stderr);
    let comments = published.comments;
    for (let attempt = 0; attempt < 2; attempt++) {
      const late = runPublication({ result: older, comment: renderComment(older), currentHeadSha: newer, comments });
      t.after(() => rmSync(late.temporaryRoot, { recursive: true, force: true }));
      assert.equal(late.processResult.status, 0, late.processResult.stderr);
      const [summary, note] = late.comments;
      assert.equal(late.comments.length, 2);
      assert.ok(summary.body.includes(`[Full finding](#issuecomment-${note.id})`));
      const withoutHistory = summary.body.replace(
        /\*\*Recorded HIGH findings \(1\)\*\*\n\nAn earlier review [^\n]+\n\n- [^\n]+/u,
        ""
      );
      assert.equal(withoutHistory, published.comments[0].body);
      assert.ok(Buffer.byteLength(summary.body) <= MAX_COMMENT_BYTES);
      if (attempt) assert.deepEqual(late.comments, comments);
      comments = late.comments;
    }
  }
});

test("a late HIGH without an intact current report reports its own commit and leaves the current verdict unknown", (t) => {
  const older = highResult();
  const newer = "b".repeat(40);
  const clean = { status: "complete", head_sha: newer, findings: [] };
  const previous = { id: 8, user: { login: "github-actions[bot]" }, body: renderPublished(clean) };
  for (const comments of [
    [],
    [{ ...previous, body: renderPublished({ ...clean, head_sha: older.head_sha }) }],
    [{ ...previous, editor: { login: "reviewer" }, body: previous.body + "Edited text" }],
    [{ ...previous, lastEditedAt: "2026-01-01T00:00:00Z", body: previous.body + "Edited text" }]
  ]) {
    const late = runPublication({ result: older, comment: renderComment(older), currentHeadSha: newer, comments });
    t.after(() => rmSync(late.temporaryRoot, { recursive: true, force: true }));
    assert.equal(late.processResult.status, 0, late.processResult.stderr);
    const body = late.comments.find((entry) => entry.body.startsWith(COMMENT_MARKER)).body;
    assert.match(body, /bbbbbbbbbbbb` is unavailable in this summary/u);
    assert.match(body, /aaaaaaaaaaaa` \(earlier commit\)/u);
    assert.doesNotMatch(body, /This run reported|Edited text/u);
  }
});

test("a late HIGH that crosses the inline limit creates the index before the next current-head review", (t) => {
  const newer = "b".repeat(40);
  const older = highResult();
  const priorNotes = Array.from({ length: 5 }, (_, i) => ({
    id: i + 1,
    user: { login: "github-actions[bot]" },
    body: findingNote(highResult(newer, `Current HIGH ${i}`).findings[0], newer, "the verification attempt")
  }));
  const clean = { status: "complete", head_sha: newer, findings: [] };
  const published = runPublication({
    comments: priorNotes,
    currentHeadSha: newer,
    reviewedHeadSha: newer,
    result: clean,
    comment: renderComment(clean)
  });
  t.after(() => rmSync(published.temporaryRoot, { recursive: true, force: true }));
  assert.equal(published.processResult.status, 0, published.processResult.stderr);
  const late = runPublication({
    comments: published.comments,
    currentHeadSha: newer,
    result: older,
    comment: renderComment(older)
  });
  t.after(() => rmSync(late.temporaryRoot, { recursive: true, force: true }));
  assert.equal(late.processResult.status, 0, late.processResult.stderr);
  const summary = late.comments.find((entry) => entry.body.startsWith(COMMENT_MARKER));
  const index = late.comments.find((entry) => entry.body.startsWith(INDEX_MARKER));
  const note = late.comments.find((entry) => entry.body.startsWith(HIGH_MARKER + older.findings[0].fingerprint));
  assert.match(summary.body, /Recorded HIGH findings \(6\)/u);
  assert.ok(summary.body.includes(`[View all recorded HIGHs](#issuecomment-${index.id})`));
  assert.ok(index.body.includes(`[Full finding](#issuecomment-${note.id})`));
  assert.match(index.body, /Current HIGH 0.*earlier review of this commit/u);
});

test("a recurring HIGH links to its evidence and commit even after a later MEDIUM result", (t) => {
  const first = highResult();
  const next = highResult("b".repeat(40));
  let comments = [];
  function publish(result) {
    const fixture = runPublication({
      comments,
      result,
      reviewedHeadSha: result.head_sha,
      currentHeadSha: result.head_sha,
      comment: renderComment(result)
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    comments = fixture.comments;
    return comments.find((entry) => entry.body.startsWith(COMMENT_MARKER)).body;
  }
  publish(first);
  const original = comments.find((entry) => entry.body.startsWith(HIGH_MARKER));
  assert.match(publish(next), /Recorded HIGH findings \(1\)/u);
  const recurrence = comments.find((entry) => entry.body.startsWith(HIGH_MARKER) && entry.id !== original.id);
  assert.ok(recurrence.body.includes(`#issuecomment-${original.id}`));
  assert.ok(recurrence.body.includes(next.head_sha));
  assert.doesNotMatch(recurrence.body, /\*\*Evidence:\*\*/u);
  assert.deepEqual(
    comments.find((entry) => entry.id === original.id),
    original
  );
  const medium = { ...next, findings: next.findings.map((f) => ({ ...f, severity: "MEDIUM" })) };
  const summary = publish(medium);
  assert.match(summary, /earlier on this commit/u);
  assert.match(summary, /### MEDIUM:/u);
  assert.ok(summary.includes(`#issuecomment-${recurrence.id}`));
  assert.ok(summary.includes(`[Full finding](#issuecomment-${original.id})`));
  assert.match(publish(next), /this run/u);
  assert.equal(comments.length, 3);
  for (const comment of comments)
    assert.doesNotMatch(comment.body, /^- \[[ xX]\]|Marked reviewed|Checkbox unavailable/mu);
});

test("publish-only retries link to the producing attempt and compatible results without an attempt link to the run", (t) => {
  const result = highResult(headSha, "Check @reviewers");
  for (const [runAttempt, expected] of [
    [2, "actions/runs/1/attempts/2)"],
    [undefined, "actions/runs/1)"]
  ]) {
    const artifact = { ...result, run_attempt: runAttempt };
    const fixture = runPublication({
      result: artifact,
      comment: renderComment(artifact),
      stages: { GITHUB_RUN_ATTEMPT: "4" }
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    const note = fixture.comments.find((entry) => entry.body.startsWith(HIGH_MARKER));
    assert.ok(note.body.includes(expected));
    assert.doesNotMatch(note.body, /attempts\/4/u);
  }
  const olderResult = { ...result, run_attempt: undefined };
  const oldComment = renderComment(olderResult).replace("@\u200breviewers", "@&#8203;reviewers");
  const incompatible = runPublication({ result: olderResult, comment: oldComment });
  t.after(() => rmSync(incompatible.temporaryRoot, { recursive: true, force: true }));
  assert.equal(incompatible.processResult.status, 1);
  assert.match(incompatible.comments[0].body, /missing or invalid/u);
  for (const overrides of [{ run_attempt: 0 }, { run_url: "https://github.com/matter-labs/fixture/actions/runs/2" }]) {
    const artifact = { ...result, ...overrides };
    const fixture = runPublication({ result: artifact, comment: renderComment(artifact) });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 1);
    assert.match(fixture.comments[0].body, /missing or invalid/u);
  }
});

test("historical finding notes remain visible regardless of an old checkbox or appended checklist", (t) => {
  const clean = { status: "complete", head_sha: headSha, findings: [] };
  for (const detail of ["**Finding:** Sample\n**Location:** a.js", "Review the [original finding](#issuecomment-1)."]) {
    for (const checked of [false, true]) {
      const body = [
        `${HIGH_MARKER}1111111111111111 ${headSha} -->`,
        "### Verified HIGH",
        "",
        detail,
        "",
        "Verified on commit `aaaaaaaaaaaa` in the workflow run.",
        "",
        `- [${checked ? "X" : " "}] Human review complete`,
        "",
        "Record your decision.",
        "",
        "```md",
        "- [x] Human review complete",
        "```"
      ].join("\n");
      const fixture = runPublication({
        comments: [{ id: 1, user: { login: "github-actions[bot]" }, body }],
        result: clean,
        comment: renderComment(clean)
      });
      t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
      assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
      assert.match(fixture.comments.at(-1).body, /Recorded HIGH findings \(1\)/u);
      assert.ok(fixture.comments.at(-1).body.includes("[Finding note](#issuecomment-1)"));
      assert.doesNotMatch(fixture.comments.at(-1).body, /- \[[ xX]\]|Human review complete|Marked reviewed|\bOpen\b/u);
    }
  }
});

test("fresh verification restores missing full evidence once and later runs link to it", (t) => {
  const first = highResult();
  const next = highResult("b".repeat(40));
  const details = renderFinding(first.findings[0]);
  function publish(comments, result) {
    const fixture = runPublication({
      comments,
      result,
      currentHeadSha: result.head_sha,
      reviewedHeadSha: result.head_sha,
      comment: renderComment(result)
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    return fixture.comments;
  }
  const notes = (comments) => comments.filter((entry) => entry.body.startsWith(HIGH_MARKER));
  const summary = (comments) => comments.find((entry) => entry.body.startsWith(COMMENT_MARKER)).body;
  const withOriginal = publish([], first);
  const original = notes(withOriginal)[0];
  const withConfirmation = publish(withOriginal, next);
  const confirmation = notes(withConfirmation).find((note) => note.id !== original.id);
  const legacy = {
    ...original,
    body: [
      original.body.split("\n")[0],
      "### Verified HIGH",
      "",
      "**Finding:** Sample",
      "**Location:** a.js",
      "",
      "Verified on commit `aaaaaaaaaaaa` in the workflow run.",
      "",
      "- [X] Human review complete",
      "",
      "Reviewer decision recorded here."
    ].join("\n")
  };
  const partial = { ...original, body: original.body.replace(/^\*\*Evidence:\*\* .*$/mu, "**Evidence:** ") };
  for (const [prior, result] of [
    [legacy, first],
    [confirmation, next],
    [partial, first]
  ]) {
    const restored = publish([prior], result);
    const evidence = notes(restored).find((note) => note.body.includes(details));
    assert.ok(evidence, "one surviving comment must contain the full verified finding");
    assert.deepEqual(
      restored.find((entry) => entry.id === prior.id),
      prior
    );
    assert.ok(evidence.body.includes(`Verified on commit \`${result.head_sha.slice(0, 12)}\``));
    assert.doesNotMatch(evidence.body, /^- \[[ xX]\]/mu);
    const retried = publish(restored, result);
    assert.deepEqual(notes(retried), notes(restored));
    const clean = publish(retried, { ...result, findings: [] });
    assert.deepEqual(notes(clean), notes(restored));
    assert.match(summary(clean), /earlier on this commit/u);
    assert.ok(summary(clean).includes(`#issuecomment-${evidence.id}`));
    const future = highResult("c".repeat(40));
    const recurrence = notes(publish(clean, future)).find((note) => note.body.split("\n")[0].includes(future.head_sha));
    assert.ok(recurrence.body.includes(`#issuecomment-${evidence.id}`));
    assert.doesNotMatch(recurrence.body, /^- \[[ xX]\]/mu);
  }
  const otherHead = publish([legacy], next);
  const full = notes(otherHead).find((note) => note.id !== legacy.id);
  assert.ok(full.body.includes(details));
  assert.deepEqual(
    otherHead.find((entry) => entry.id === legacy.id),
    legacy
  );

  const evidenceOnly = notes(publish([legacy], first)).filter((note) => note.id !== legacy.id);
  const afterDeletion = publish(evidenceOnly, { ...first, findings: [] });
  assert.ok(summary(afterDeletion).includes(`#issuecomment-${evidenceOnly[0].id}`));
  assert.deepEqual(notes(publish(afterDeletion, first)), evidenceOnly);
});

test("history rows prefer the current commit even if an older review published later", () => {
  const prior = "b".repeat(40);
  const current = { id: "5", head: headSha, title: "Current finding", full: true };
  const old = { id: "6", head: prior };
  const records = new Map([
    ["older", [{ id: "1", head: prior, full: true, title: "Older finding" }]],
    ["repeated", [current, old]]
  ]);
  const before = historyRows(records, new Map(), headSha);
  assert.equal(before.length, 2);
  assert.match(before[0], /Current finding.*earlier on this commit.*#issuecomment-5/u);
  assert.match(before[1], /Older finding.*earlier commit.*#issuecomment-1/u);
});

test("public late findings require a reachable commit at publication time", (t) => {
  const result = highResult();
  const newer = "b".repeat(40);
  const newest = "c".repeat(40);
  const existing = [{ id: 8, user: { login: "github-actions[bot]" }, body: COMMENT_MARKER + "\nCurrent summary" }];
  for (const [options, expectedNotes, expectedExit] of [
    [{ ancestor: true }, 1, 0],
    [{ ancestor: true, inBase: true }, 0, 0],
    [{ ancestor: false }, 0, 0],
    [{ ancestor: "error" }, 0, 1],
    [{ ancestor: false, privateRepo: true }, 1, 0],
    [{ ancestor: false, headSequence: [headSha, newer] }, 0, 0],
    [{ ancestor: true, headSequence: [newer, newer, newest] }, 1, 0]
  ]) {
    const fixture = runPublication({
      comments: existing,
      result,
      comment: renderComment(result),
      currentHeadSha: newer,
      ...options
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, expectedExit, fixture.processResult.stderr);
    if (expectedNotes) {
      assert.match(fixture.comments[0].body, /unavailable in this summary/u);
      assert.match(fixture.comments[0].body, /Recorded HIGH findings \(1\)/u);
    } else assert.deepEqual(fixture.comments[0], existing[0]);
    assert.equal(fixture.comments.filter((entry) => entry.body.startsWith(HIGH_MARKER)).length, expectedNotes);
    assert.equal(
      fixture.calls.some((args) => args.some((arg) => arg.includes(`/compare/${headSha}...${newer}`))),
      !options.privateRepo
    );
  }
});

test("a public force-push preserves previously posted excerpts and stops new individual finding notes", (t) => {
  const first = highResult();
  const second = highResult(headSha, "Second finding");
  const result = { ...first, findings: [...first.findings, ...second.findings] };
  const existing = { id: 5, user: { login: "github-actions[bot]" }, body: COMMENT_MARKER + "\nPrevious summary" };
  const fixture = runPublication({
    comments: [existing],
    result,
    comment: renderComment(result),
    ancestor: false,
    headAfterNote: "b".repeat(40)
  });
  t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
  assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
  assert.match(fixture.comments[0].body, /Recorded HIGH findings \(2\)/u);
  const notes = fixture.comments.filter((c) => c.body.startsWith(HIGH_MARKER));
  assert.equal(notes.length, 1);
  assert.ok(notes[0].body.includes(renderFinding(first.findings[0])));
  assert.ok(fixture.comments[0].body.includes("Verification result"));
  const receipt = fixture.comments.find((c) => c.body.startsWith(PENDING_MARKER));
  assert.ok(receipt.id < notes[0].id);
  assert.ok(receipt.body.includes("Second finding"));
  assert.ok(fixture.comments.every((c) => c.id === receipt.id || !c.body.includes("Second finding")));
  assert.ok(!fixture.comments.some((c) => c.body.includes(renderFinding(second.findings[0]))));
});

test("a push after a late note is posted cannot overwrite the next head's review", (t) => {
  const result = highResult();
  const newer = "b".repeat(40);
  const newest = "c".repeat(40);
  const existing = {
    id: 8,
    user: { login: "github-actions[bot]" },
    body: renderPublished({ head_sha: newer, findings: [] })
  };
  const late = runPublication({
    comments: [existing],
    result,
    comment: renderComment(result),
    currentHeadSha: newer,
    headAfterNote: newest
  });
  t.after(() => rmSync(late.temporaryRoot, { recursive: true, force: true }));
  assert.equal(late.processResult.status, 0, late.processResult.stderr);
  assert.equal(late.comments[0].id, existing.id);
  assert.match(late.comments[0].body, /cccccccccccc` is unavailable in this summary/u);
  assert.equal(late.comments.length, 2);
  const clean = { status: "complete", head_sha: newest, findings: [] };
  const latest = runPublication({
    comments: late.comments,
    result: clean,
    comment: renderComment(clean),
    currentHeadSha: newest,
    reviewedHeadSha: newest
  });
  t.after(() => rmSync(latest.temporaryRoot, { recursive: true, force: true }));
  assert.equal(latest.processResult.status, 0, latest.processResult.stderr);
  assert.match(latest.comments[0].body, /Reviewed commit: `cccccccccccc`/u);
  assert.ok(latest.comments[0].body.includes(`[Full finding](#issuecomment-${late.comments[1].id})`));
});

test("all historical HIGHs remain reachable through a stable index after a clean rerun", (t) => {
  const bot = { login: "github-actions[bot]" };
  const clean = { status: "complete", head_sha: headSha, findings: [] };
  let comments = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { login: "someone" }, body: "Discussion" }));
  for (let i = 0; i < 27; i++) {
    const finding = highResult(headSha, `Historical finding ${i}`).findings[0];
    comments.push({ id: 101 + i, user: bot, body: findingNote(finding, headSha, "the verification attempt") });
  }
  function publish() {
    const fixture = runPublication({ comments, result: clean, comment: renderComment(clean) });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    comments = fixture.comments;
    return comments.find((entry) => entry.body.startsWith(COMMENT_MARKER)).body;
  }
  const before = publish();
  const page = (n) => comments.find((entry) => entry.body.startsWith(`${INDEX_MARKER}${n} -->`));
  const firstPageId = page(1).id;
  assert.ok(before.includes(`[View all recorded HIGHs](#issuecomment-${firstPageId})`));
  assert.equal((before.match(/^- /gmu) ?? []).length, 5);
  assert.ok(page(1).body.includes(`[Next page](#issuecomment-${page(2).id})`));
  assert.equal((page(1).body.match(/^- /gmu) ?? []).length, 25);
  assert.match(page(2).body, /Historical finding 26/u);
  comments = comments.map((c) =>
    c.body.startsWith(COMMENT_MARKER) || c.body.startsWith(INDEX_MARKER)
      ? { ...c, body: c.body.replaceAll("\n", "\r\n") }
      : c
  );
  const originalSummaryId = comments.find((c) => c.body.startsWith(COMMENT_MARKER)).id;
  assert.equal(publish(), before);
  assert.equal(comments.find((c) => c.body.startsWith(COMMENT_MARKER)).id, originalSummaryId);
  assert.equal(page(1).id, firstPageId);
  assert.match(page(1).body, /Historical finding 0.*Full finding/u);
  assert.equal(comments.filter((entry) => entry.body.startsWith(INDEX_MARKER)).length, 2);
  comments = comments.filter((entry) => !entry.body.startsWith(HIGH_MARKER) || entry.id <= 105);
  assert.doesNotMatch(publish(), /View all recorded HIGHs/u);
  assert.equal(comments.filter((entry) => entry.body.startsWith(INDEX_MARKER)).length, 0);
});

test("historical titles are literal, redacted, and checked before reuse from older notes", (t) => {
  const secret = "ghp_" + "Z".repeat(24);
  const result = highResult(headSha, `Look at \`x\` [link](https://example.invalid) ${secret}`);
  const note = findingNote(result.findings[0], headSha, "the verification attempt");
  const titleData = /<!-- matter-labs-ai-review-title ([A-Za-z0-9+/=]+) -->/u.exec(note)[1];
  assert.ok(!Buffer.from(titleData, "base64").toString().includes(secret));
  const old = highResult(headSha, "Older heading").findings[0];
  const oldBody = findingNote(old, headSha, "the verification attempt").replace(
    / <!-- matter-labs-ai-review-title [^ ]+ -->/u,
    ""
  );
  const clean = { ...result, findings: [] };
  for (const [body, expected] of [
    [note, "[REDACTED GITHUB TOKEN]"],
    [oldBody, "Older heading"],
    [oldBody.replace("### HIGH: Older heading", "### HIGH: Edited title"), old.fingerprint]
  ]) {
    const fixture = runPublication({
      comments: [{ id: 1, user: { login: "github-actions[bot]" }, body }],
      result: clean,
      comment: renderComment(clean)
    });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 0, fixture.processResult.stderr);
    const summary = fixture.comments[1].body;
    assert.ok(summary.includes(expected));
    assert.ok(!summary.includes(secret));
    assert.ok(!summary.includes("Edited title"));
    const walker = new Parser().parse(summary).walker();
    for (let event; (event = walker.next()); ) {
      if (event.entering && event.node.type === "link")
        assert.notEqual(event.node.destination, "https://example.invalid");
    }
  }
});

test("a full finding from an older publisher is reused without creating a review task", (t) => {
  const high = highResult();
  const finding = high.findings[0];
  for (const [suffix, line] of [
    ["", "- [X] Human review complete"],
    [" evidence", "[Review checkbox for this commit](#issuecomment-1)."]
  ]) {
    const body = [
      `${HIGH_MARKER}${finding.fingerprint} ${headSha}${suffix} -->`,
      "### Verified HIGH for human review",
      "",
      line,
      "",
      renderFinding(finding),
      "",
      `Verified on commit \`${headSha.slice(0, 12)}\` in the workflow run.`
    ].join("\r\n");
    const original = { id: 10, user: { login: "github-actions[bot]" }, body };
    const run = runPublication({ comments: [original], result: high, comment: renderComment(high) });
    t.after(() => rmSync(run.temporaryRoot, { recursive: true, force: true }));
    assert.equal(run.processResult.status, 0, run.processResult.stderr);
    assert.equal(run.comments.length, 3);
    assert.equal(run.comments.filter((c) => c.body.includes(renderFinding(finding))).length, 2);
    assert.deepEqual(run.comments[0], original);
    assert.ok(run.comments[1].body.includes("[Full finding](#issuecomment-10)"));
    assert.doesNotMatch(run.comments[1].body, /checkbox|Marked reviewed|Human review complete|^- \[[ xX]\]/imu);
  }
});

test("the summary and HIGH note preserve line numbers and redact credentials in Markdown paths", () => {
  const credential = `ghp_${"z".repeat(24)}`;
  for (const [file, displayedFile = file] of [
    ["src/__init__.py"],
    ["src/a``b[1].js"],
    ["`draft`"],
    ["src/trailing "],
    ["docs/private-key"],
    ["scripts/mnemonic"],
    [`fixtures/${credential}/config.json`, "fixtures/[REDACTED GITHUB TOKEN]/config.json"]
  ]) {
    const finding = { ...highResult().findings[0], file, line: 42 };
    for (const markdown of [
      renderComment({ findings: [finding] }),
      findingNote(finding, headSha, "the verification attempt")
    ]) {
      const walker = new Parser().parse(markdown).walker();
      const spans = [];
      for (let event; (event = walker.next()); ) {
        if (event.entering && event.node.type === "code") spans.push(event.node.literal);
      }
      assert.ok(spans.includes(`${displayedFile}:42`), displayedFile);
      assert.ok(!markdown.includes(credential));
    }
  }
});

test("a full HIGH note preserves all fields within the comment limit even when Markdown expands", () => {
  const finding = {
    ...highResult().findings[0],
    title: "@".repeat(160),
    file: "`".repeat(500),
    description: "@".repeat(2000),
    evidence: "@".repeat(1200),
    attack_scenario: "@".repeat(1600),
    impact: "@".repeat(1200),
    remediation: "@".repeat(1197) + "END"
  };
  const markdown = findingNote(finding, headSha, "the verification attempt");
  assert.ok(Buffer.byteLength(markdown, "utf8") <= MAX_COMMENT_BYTES);
  assert.match(markdown, /END/u);
  assert.equal((markdown.match(/@/gu) ?? []).length, 7357);
});

function publishScenario(t, result, options = {}) {
  const fixture = runPublication({ result, comment: renderComment(result), ...options });
  t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
  return fixture;
}

test("skipped and metadata-only reviews lead with coverage and retain earlier HIGH evidence", (t) => {
  const first = publishScenario(t, highResult());
  assert.equal(first.processResult.status, 0, first.processResult.stderr);
  const note = first.comments.find((c) => c.body.startsWith(HIGH_MARKER));
  const next = { ...highResult("b".repeat(40)), findings: [] };
  const file = { path: "generated/output.json", verified_by: "build" };
  for (const { coverage, headline, stages } of [
    {
      coverage: {
        eligible_files: [],
        reviewed_units: [],
        skipped_files: [{ ...file, reason: "regenerable-artifact" }]
      },
      headline: "AI review skipped all changed files.",
      stages: { HAS_BATCHES: "false", REVIEW_RESULT: "skipped" }
    },
    {
      coverage: {
        eligible_files: [file.path],
        reviewed_units: ["unit-0001"],
        metadata_only_files: [{ ...file, content_excluded: true }]
      },
      headline: "The review covered only Git metadata for 1 generated file."
    }
  ]) {
    const published = publishScenario(
      t,
      { ...next, ...coverage },
      {
        comments: first.comments,
        reviewedHeadSha: next.head_sha,
        currentHeadSha: next.head_sha,
        stages
      }
    );
    assert.equal(published.processResult.status, 0, published.processResult.stderr);
    const summary = published.comments.find((c) => c.body.startsWith(COMMENT_MARKER)).body;
    assert.ok(summary.includes(`## AI security review\n\n${headline}`));
    assert.doesNotMatch(summary, /This run reported 0|No reportable/u);
    assert.match(summary, /GitHub Checks: build\./u);
    assert.match(summary, /Recorded HIGH findings \(1\)/u);
    assert.ok(summary.includes(`[Full finding](#issuecomment-${note.id})`));
    assert.deepEqual(
      published.comments.find((c) => c.id === note.id),
      note
    );
  }
});

test("retargets invalidate the previous comparison even at an identical base SHA", (t) => {
  const high = highResult();
  const clean = { ...high, findings: [] };
  const initial = publishScenario(t, clean);
  assert.equal(initial.processResult.status, 0, initial.processResult.stderr);
  for (const change of [{ refSequence: ["release"] }, { baseSequence: ["e".repeat(40)] }]) {
    const obsolete = publishScenario(t, high, { comments: initial.comments, ...change });
    assert.equal(obsolete.processResult.status, 1);
    assert.equal(obsolete.comments.length, 1);
    assert.match(obsolete.comments[0].body, /unavailable in this summary/u);
    assert.doesNotMatch(obsolete.comments[0].body, /This run reported|Review the changed permission/u);
    const fresh = publishScenario(t, clean, {
      comments: obsolete.comments,
      reviewedBaseRef: change.refSequence?.[0] ?? "main",
      reviewedBaseSha: change.baseSequence?.[0] ?? baseSha
    });
    assert.equal(fresh.processResult.status, 0, fresh.processResult.stderr);
    const oldRetry = publishScenario(t, high, { comments: fresh.comments, ...change });
    assert.equal(oldRetry.processResult.status, 1);
    assert.deepEqual(oldRetry.comments, fresh.comments);
  }
  const recorded = publishScenario(t, high);
  const retargeted = publishScenario(t, clean, { comments: recorded.comments, reviewedBaseRef: "release" });
  assert.equal(retargeted.processResult.status, 0, retargeted.processResult.stderr);
  assert.match(
    retargeted.comments.find((c) => c.body.startsWith(COMMENT_MARKER)).body,
    /earlier review of this commit/u
  );
});

test("persistent public head changes fail visibly and a settled retry publishes the verified result", (t) => {
  const high = highResult();
  const unstable = publishScenario(t, high, { headSequence: ["b", "b", "c", "e", "f"].map((c) => c.repeat(40)) });
  assert.equal(unstable.processResult.status, 1);
  assert.match(unstable.processResult.stderr, /kept changing/u);
  assert.equal(unstable.comments.length, 0);
  const retry = publishScenario(t, high, { currentHeadSha: "b".repeat(40), stages: { GITHUB_RUN_ATTEMPT: "2" } });
  assert.equal(retry.processResult.status, 0, retry.processResult.stderr);
  assert.ok(retry.comments.some((c) => c.body.includes(renderFinding(high.findings[0]))));
});

test("a successful publication retry clears repeated download failures for the same verification", (t) => {
  const high = highResult();
  for (const result of [high, { ...high, findings: [] }]) {
    const first = publishScenario(
      t,
      result,
      result.findings.length ? { failNote: 1 } : { stages: { DOWNLOAD_RESULT: "failure" } }
    );
    assert.equal(first.processResult.status, 1);
    const failed = publishScenario(t, result, {
      comments: first.comments,
      stages: { GITHUB_RUN_ATTEMPT: "2", DOWNLOAD_RESULT: "failure" }
    });
    assert.equal(failed.processResult.status, 1);
    const status = failed.comments.find((c) => c.body.startsWith(COMMENT_MARKER));
    assert.match(status.body, /Download complete review result/u);
    assert.ok(status.body.includes("/attempts/2)"));
    const recovered = publishScenario(t, result, { comments: failed.comments, stages: { GITHUB_RUN_ATTEMPT: "3" } });
    assert.equal(recovered.processResult.status, 0, recovered.processResult.stderr);
    const summary = recovered.comments.find((c) => c.id === status.id);
    assert.ok(summary.body.includes(`This run reported ${result.findings.length} verified`));
    assert.doesNotMatch(summary.body, /did not complete|Download complete review result/u);
    const notes = recovered.comments.filter((c) => c.body.startsWith(HIGH_MARKER));
    assert.equal(notes.length, result.findings.length);
    if (notes.length) assert.ok(notes[0].body.includes("/attempts/1)"));
  }
});

test("a newer verification keeps its verdict when an earlier verification is published later", (t) => {
  const high = highResult();
  const clean = { ...high, findings: [], run_attempt: 2 };
  const latest = publishScenario(t, clean);
  assert.equal(latest.processResult.status, 0, latest.processResult.stderr);
  const earlier = publishScenario(t, high, { comments: latest.comments, stages: { GITHUB_RUN_ATTEMPT: "3" } });
  assert.equal(earlier.processResult.status, 0, earlier.processResult.stderr);
  const summary = earlier.comments.find((c) => c.body.startsWith(COMMENT_MARKER)).body;
  assert.match(summary, /This run reported 0 verified findings/u);
  assert.match(summary, /earlier on this commit/u);
  const failed = publishScenario(t, high, {
    comments: earlier.comments,
    stages: { GITHUB_RUN_ATTEMPT: "4", DOWNLOAD_RESULT: "failure" }
  });
  assert.equal(failed.processResult.status, 1);
  assert.deepEqual(failed.comments, earlier.comments);
});

test("pending HIGH excerpts fit every finding, preserve line numbers and redact before shortening", () => {
  const token = "ghp_" + "Z".repeat(32);
  const findings = Array.from({ length: MAX_VERIFIABLE_CANDIDATES }, (_, i) => ({
    ...highResult(headSha, `Finding ${i}`).findings[0],
    file: `${"文".repeat(400)}/${token}/file.ts`,
    line: 100 + i,
    evidence: `[example](https://example.invalid) ${token} ${"😀".repeat(480)}`,
    impact: `${token} ${"\`".repeat(1000)}`
  }));
  const body = pendingNote(findings, headSha, "a".repeat(64), "the verification attempt");
  assert.ok(Buffer.byteLength(body) <= MAX_COMMENT_BYTES);
  assert.ok(!body.includes(token));
  assert.ok(!body.includes("\uFFFD"));
  assert.ok(body.includes("[REDACTED GITHUB TOKEN]"));
  for (const finding of findings) {
    assert.ok(body.includes(finding.fingerprint));
    assert.ok(body.includes(`file.ts:${finding.line}`));
  }
  const walker = new Parser().parse(body).walker();
  for (let event; (event = walker.next()); ) {
    if (event.entering) assert.notEqual(event.node.type, "link");
  }
});

test("a full rerun and its publish-only retry keep evidence for every interrupted HIGH without the old artifact", (t) => {
  const first = highResult();
  const other = highResult(headSha, "A second verified finding");
  const high = { ...first, findings: [...first.findings, ...other.findings] };
  const clean = { ...first, findings: [], run_attempt: 2 };
  for (const failNote of [1, 2]) {
    const interrupted = publishScenario(t, high, { failNote });
    assert.equal(interrupted.processResult.status, 1);
    const receipt = interrupted.comments.find((c) => c.body.startsWith(PENDING_MARKER));
    assert.ok(receipt.body.includes("actions/runs/1/attempts/1"));
    assert.match(interrupted.comments.find((c) => c.body.startsWith(COMMENT_MARKER)).body, /publication in progress/u);
    const after = publishScenario(t, clean, { comments: interrupted.comments, stages: { GITHUB_RUN_ATTEMPT: "2" } });
    assert.equal(after.processResult.status, 0, after.processResult.stderr);
    const summary = after.comments.find((c) => c.body.startsWith(COMMENT_MARKER)).body;
    assert.match(summary, /This run reported 0 verified findings/u);
    assert.match(summary, /Recorded HIGH findings \(2\)/u);
    assert.ok(summary.includes(`[Verification result](#issuecomment-${receipt.id})`));
    const retry = publishScenario(t, clean, { comments: after.comments, stages: { GITHUB_RUN_ATTEMPT: "3" } });
    assert.equal(retry.processResult.status, 0, retry.processResult.stderr);
    assert.deepEqual(retry.comments, after.comments);
    const saved = retry.comments.find((c) => c.id === receipt.id);
    for (const finding of high.findings) {
      for (const field of [
        finding.fingerprint,
        finding.title,
        `${finding.file}:${finding.line}`,
        finding.evidence,
        finding.impact
      ])
        assert.ok(saved.body.includes(field), field);
    }

    const direct = publishScenario(t, high, { comments: interrupted.comments, stages: { GITHUB_RUN_ATTEMPT: "2" } });
    assert.equal(direct.processResult.status, 0, direct.processResult.stderr);
    const notes = direct.comments.filter((c) => c.body.startsWith(HIGH_MARKER));
    assert.equal(notes.length, 2);
    assert.ok(!direct.comments.some((c) => c.body.startsWith(PENDING_MARKER)));
    for (const finding of high.findings) assert.ok(notes.some((c) => c.body.includes(renderFinding(finding))));
    for (const note of interrupted.comments.filter((c) => c.body.startsWith(HIGH_MARKER)))
      assert.ok(notes.some((c) => c.id === note.id));
  }
});

test("a late run on the identical comparison cannot erase a newer verdict or its warning", (t) => {
  const high = highResult();
  const clean = { ...high, findings: [], dependency_review: { unclassified: 2 } };
  const newer = publishScenario(t, clean, { stages: { GITHUB_RUN_NUMBER: "3" } });
  const older = publishScenario(t, high, { stages: { GITHUB_RUN_NUMBER: "2" }, comments: newer.comments });
  assert.equal(older.processResult.status, 0, older.processResult.stderr);
  const summary = older.comments.find((c) => c.body.startsWith(COMMENT_MARKER)).body;
  assert.match(summary, /This run reported 0 verified findings/u);
  assert.match(summary, /2 dependency change records/u);
  assert.match(summary, /earlier on this commit/u);
  const failed = publishScenario(t, clean, {
    comments: older.comments,
    stages: { GITHUB_RUN_NUMBER: "2", VERIFY_RESULT: "failure" }
  });
  assert.equal(failed.processResult.status, 1);
  assert.deepEqual(failed.comments, older.comments);
});

test("a mismatching verifier count or source writes a safe failure linked to the publishing attempt", (t) => {
  const clean = { ...highResult(), findings: [] };
  for (const [result, stages] of [
    [clean, { FINDING_COUNT: "1" }],
    [clean, { VERIFICATION_ATTEMPT: "2" }],
    [{ ...clean, repository: "example/elsewhere" }, {}],
    [{ ...clean, base_sha: "e".repeat(40) }, {}],
    [{ ...clean, run_url: "https://github.com/example/elsewhere/actions/runs/1" }, {}]
  ]) {
    const failed = publishScenario(t, result, { comments: "101\n", stages: { GITHUB_RUN_ATTEMPT: "4", ...stages } });
    assert.equal(failed.processResult.status, 1);
    assert.equal(failed.comments[0].id, 101);
    assert.match(failed.comments[0].body, /missing or invalid/u);
    assert.match(failed.comments[0].body, /actions\/runs\/1\/attempts\/4/u);
    assert.doesNotMatch(failed.comments[0].body, /elsewhere|This run reported/u);
  }
});

test("a retry reuses a finding GitHub saved before the publisher lost the response", (t) => {
  const high = highResult();
  const interrupted = publishScenario(t, high, { uncertainWrite: true });
  assert.equal(interrupted.processResult.status, 1);
  const original = interrupted.comments.find((c) => c.body.startsWith(HIGH_MARKER));
  assert.ok(original);
  const retry = publishScenario(t, high, { comments: interrupted.comments, stages: { GITHUB_RUN_ATTEMPT: "2" } });
  assert.equal(retry.processResult.status, 0, retry.processResult.stderr);
  assert.deepEqual(
    retry.comments.filter((c) => c.body.startsWith(HIGH_MARKER)),
    [original]
  );
  assert.ok(!retry.comments.some((c) => c.body.startsWith(PENDING_MARKER)));
  assert.ok(
    retry.comments.find((c) => c.body.startsWith(COMMENT_MARKER)).body.includes(`#issuecomment-${original.id}`)
  );
});

test("a negative reachability result is retried when the PR moves during the check", (t) => {
  const first = "b".repeat(40);
  const later = "c".repeat(40);
  const high = highResult();
  const run = publishScenario(t, high, { headSequence: [first, first, later], reachableHeads: [later] });
  assert.equal(run.processResult.status, 0, run.processResult.stderr);
  assert.ok(
    run.comments.some((c) => c.body.startsWith(HIGH_MARKER) && c.body.includes(renderFinding(high.findings[0])))
  );
});

test("a retarget immediately before the final write fails without replacing the existing summary", (t) => {
  const high = highResult();
  const clean = { ...high, findings: [] };
  const existing = publishScenario(t, clean, { reviewedBaseRef: "release" });
  assert.equal(existing.processResult.status, 0, existing.processResult.stderr);
  const old = publishScenario(t, clean, { comments: existing.comments, refSequence: ["main", "release"] });
  assert.equal(old.processResult.status, 1);
  assert.deepEqual(old.comments, existing.comments);
});

test("a failed artifact download cannot publish leftover files", (t) => {
  const high = highResult();
  for (const outcome of ["failure", "skipped"]) {
    const run = publishScenario(t, high, { comments: "101\n", stages: { DOWNLOAD_RESULT: outcome } });
    assert.equal(run.processResult.status, 1);
    assert.equal(run.comments.length, 1);
    assert.match(run.comments[0].body, /Download complete review result/u);
    assert.doesNotMatch(run.comments[0].body, /Review the changed permission|This run reported/u);
  }
});
