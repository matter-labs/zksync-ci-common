import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Parser } from "commonmark";
import { COMMENT_MARKER, MAX_COMMENT_BYTES } from "../scripts/comment-contract.mjs";
import { findingNote, HIGH_MARKER, historyNotice } from "../scripts/finding-history.mjs";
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

function runPublication({
  comments = [],
  result,
  comment,
  currentHeadSha = headSha,
  reviewedHeadSha = headSha,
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
if (process.argv.some((value) => value.endsWith("/pulls/42"))) process.stdout.write(process.env.FAKE_GH_HEAD);
else {
  const comments = JSON.parse(readFileSync(process.env.FAKE_GH_COMMENTS_FILE, "utf8"));
  if (args.includes("--paginate")) {
    const selected = spawnSync("jq", ["-r", args[args.indexOf("--jq") + 1]], {
      input: JSON.stringify(comments), encoding: "utf8"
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
      if (method === "POST") comments.push({ id: Math.max(0, ...comments.map((comment) => comment.id)) + 1, user: { login: "github-actions[bot]" }, body });
      else if (method === "PATCH" && index !== -1) comments[index].body = body;
      else throw new Error("Unexpected comment mutation");
      process.stdout.write(String(method === "POST" ? comments.at(-1).id : id));
    }
    writeFileSync(process.env.FAKE_GH_COMMENTS_FILE, JSON.stringify(comments));
  }
}
`
  );
  chmodSync(fakeGh, 0o755);
  if (result !== undefined) writeFileSync(path.join(resultDirectory, "result.json"), JSON.stringify(result));
  if (comment !== undefined) writeFileSync(path.join(resultDirectory, "comment.md"), comment);

  const processResult = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      PREPARE_RESULT: "success",
      PREPARE_CLI_RESULT: "success",
      HAS_BATCHES: "true",
      REVIEW_RESULT: "success",
      VERIFY_RESULT: "success",
      GITHUB_RUN_ATTEMPT: "1",
      ...stages,
      FAKE_GH_COMMENTS_FILE: commentsFile,
      FAKE_GH_HEAD: currentHeadSha,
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
      assert.equal(fixture.comments.at(-1).body, renderComment(nextResult));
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
  assert.ok(fixture.calls.some((call) => call.includes("--paginate") && call.at(-1).includes(comment.split("\n")[0])));
  const payload = JSON.parse(readFileSync(path.join(fixture.temporaryRoot, "ai-security-review-comment.json"), "utf8"));
  assert.match(payload.body, /Human review requested for 9 recorded HIGH findings/u);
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
  for (const [comment, message] of [
    [`<!-- matter-labs-ai-security-review -->\n${"😀".repeat(15_000)}`, /exceeds 60000 bytes/u],
    ["## Wrong marker\n", /invalid marker/u]
  ]) {
    const fixture = runPublication({ result: { status: "complete", head_sha: headSha, findings: [{}] }, comment });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.notEqual(fixture.processResult.status, 0);
    assert.match(fixture.processResult.stderr.toString(), message);
    assert.ok(
      !fixture.calls.some((call) => call.includes("POST") || call.includes("PATCH") || call.includes("DELETE"))
    );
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
        FAKE_GH_LOG: path.join(fixture.temporaryRoot, "stale-gh-calls.jsonl"),
        GH_TOKEN: "test-token",
        HEAD_SHA: headSha,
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

test("publication rejects unredacted or inconsistent comment artifacts before any mutation", (t) => {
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
    assert.match(fixture.processResult.stderr, /does not match the safely rendered result/u);
    assert.ok(!fixture.processResult.stderr.includes(secret));
    assert.ok(
      !fixture.calls.some((call) => call.includes("POST") || call.includes("PATCH") || call.includes("DELETE"))
    );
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
      baseSha: "b".repeat(40),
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
    "d".repeat(36),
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
    assert.ok(sticky().indexOf("Human review requested") < sticky().indexOf("No reportable"));
    assert.match(sticky(), /This run did not report 1 of them/u);
  }
  const next = { ...clean, head_sha: "b".repeat(40) };
  assert.equal(publish(next).processResult.status, 0);
  assert.ok(sticky().includes(`#issuecomment-${original.id}`));
  assert.equal(publish(next, { stages: { VERIFY_RESULT: "failure" } }).processResult.status, 1);
  assert.match(sticky(), /Human review requested/u);
  assert.doesNotMatch(sticky(), /This run did not report/u);
  assert.deepEqual(
    comments.find((c) => c.id === original.id),
    original
  );
  comments.find((c) => c.id === original.id).body = original.body.replace("- [ ]", "- [x]") + "\nfixture reviewer text";
  assert.equal(publish(next).processResult.status, 0);
  assert.match(sticky(), /Human review complete.*1 recorded HIGH finding/u);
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
    if (result === first) assert.deepEqual(fixture.comments[0], comments[0]);
    comments = fixture.comments;
  }
  assert.equal(comments.filter((c) => c.body.startsWith(HIGH_MARKER)).length, 2);
  assert.match(comments[0].body, /This run did not report 1 of them/u);
});

test("human acknowledgment applies to the reported commit through edits, reruns and a recurrence", (t) => {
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
  original.body = original.body.replaceAll("\n", "\r\n") + "\r\n\r\n```md\r\n- [x] Human review complete\r\n```";
  const checked = original.body.replace("- [ ]", "- [X]");
  assert.match(publish({ ...first, findings: [] }), /Human review requested/u);
  assert.match(publish(first), /Human review requested/u);
  assert.equal(comments.length, 2);
  comments.find((entry) => entry.id === original.id).body = checked;
  assert.match(publish(first), /Human review complete/u);

  assert.match(publish(next), /Human review requested for 1 recorded HIGH finding/u);
  const recurrence = comments.find((entry) => entry.body.startsWith(HIGH_MARKER) && entry.id !== original.id);
  assert.ok(recurrence.body.includes(`#issuecomment-${original.id}`));
  assert.ok(recurrence.body.includes(next.head_sha));
  assert.doesNotMatch(recurrence.body, /\*\*Evidence:\*\*/u);
  assert.equal(comments.find((entry) => entry.id === original.id).body, checked);
  const medium = { ...next, findings: next.findings.map((f) => ({ ...f, severity: "MEDIUM" })) };
  const summary = publish(medium);
  assert.match(summary, /did not report 1 of them as HIGH/u);
  assert.match(summary, /### MEDIUM:/u);
  assert.ok(summary.includes(`#issuecomment-${recurrence.id}`));
  assert.match(publish(next), /Human review requested/u);
  assert.equal(comments.length, 3);
  comments.find((entry) => entry.id === recurrence.id).body = recurrence.body.replace("- [ ]", "- [x]");
  assert.match(publish(next), /Human review complete/u);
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
  assert.match(incompatible.processResult.stderr, /does not match the safely rendered result/u);
  assert.deepEqual(incompatible.comments, []);
  for (const overrides of [{ run_attempt: 0 }, { run_url: "https://github.com/matter-labs/fixture/actions/runs/2" }]) {
    const artifact = { ...result, ...overrides };
    const fixture = runPublication({ result: artifact, comment: renderComment(artifact) });
    t.after(() => rmSync(fixture.temporaryRoot, { recursive: true, force: true }));
    assert.equal(fixture.processResult.status, 1);
    assert.deepEqual(fixture.comments, []);
  }
});

test("previously published checkboxes retain their status while appended checklists are ignored", (t) => {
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
      assert.match(fixture.comments.at(-1).body, checked ? /Human review complete/u : /Human review requested/u);
    }
  }
});

test("fresh verification restores missing full evidence and preserves the existing review checkbox", (t) => {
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
  for (const [prior, result, reviewed] of [
    [legacy, first, true],
    [confirmation, next, false],
    [partial, first, false]
  ]) {
    const restored = publish([prior], result);
    const evidence = notes(restored).find((note) => note.body.includes(details));
    assert.ok(evidence, "one surviving comment must contain the full verified finding");
    assert.deepEqual(
      restored.find((entry) => entry.id === prior.id),
      prior
    );
    assert.ok(evidence.body.includes(`#issuecomment-${prior.id}`));
    assert.doesNotMatch(evidence.body, /- \[[ xX]\] Human review complete/u);
    const retried = publish(restored, result);
    assert.deepEqual(notes(retried), notes(restored));
    const clean = publish(retried, { ...result, findings: [] });
    assert.deepEqual(notes(clean), notes(restored));
    assert.match(summary(clean), reviewed ? /Human review complete/u : /Human review requested/u);
    assert.ok(summary(clean).includes(`#issuecomment-${evidence.id}`));
    const future = highResult("c".repeat(40));
    const recurrence = notes(publish(clean, future)).find((note) => note.body.split("\n")[0].includes(future.head_sha));
    assert.ok(recurrence.body.includes(`#issuecomment-${evidence.id}`));
    assert.ok(recurrence.body.includes("- [ ] Human review complete"));
  }
  const otherHead = publish([legacy], next);
  const full = notes(otherHead).find((note) => note.id !== legacy.id);
  assert.ok(full.body.includes(details));
  assert.ok(full.body.includes("- [ ] Human review complete"));
  assert.deepEqual(
    otherHead.find((entry) => entry.id === legacy.id),
    legacy
  );

  const evidenceOnly = notes(publish([legacy], first)).filter((note) => note.id !== legacy.id);
  const afterDeletion = publish(evidenceOnly, { ...first, findings: [] });
  assert.match(summary(afterDeletion), /Human review requested/u);
  assert.ok(summary(afterDeletion).includes(`#issuecomment-${evidenceOnly[0].id}`));
  const newCheckbox = notes(publish(afterDeletion, first)).find((note) => note.id !== evidenceOnly[0].id);
  assert.ok(newCheckbox.body.includes("- [ ] Human review complete"));
  assert.ok(newCheckbox.body.includes(`#issuecomment-${evidenceOnly[0].id}`));
});

test("the summary links each distinct pending HIGH before older occurrences of the same finding", () => {
  const repeated = Array.from({ length: 6 }, (_, index) => ({ id: index + 10, head: String(index).repeat(40) }));
  const other = { id: 30, head: "a".repeat(40) };
  const notice = historyNotice(
    new Map([
      ["repeated", repeated],
      ["other", [other]]
    ]),
    new Map(),
    "b".repeat(40)
  );
  assert.match(notice, /2 recorded HIGH findings/u);
  assert.deepEqual(
    [...notice.matchAll(/#issuecomment-(\d+)/gu)].map((match) => match[1]),
    ["15", "30", "14", "13", "12"]
  );
});

test("a late HIGH keeps the current commit's pending checkbox in a five-link summary", (t) => {
  const olderSha = "b".repeat(40);
  const current = highResult();
  const bot = { login: "github-actions[bot]" };
  const comments = Array.from({ length: 4 }, (_, index) => ({
    id: index + 1,
    user: bot,
    body: findingNote(
      highResult(olderSha, `Earlier finding ${index}`).findings[0],
      olderSha,
      "the verification attempt"
    )
  }));
  comments.push({ id: 5, user: bot, body: findingNote(current.findings[0], headSha, "the verification attempt") });
  const older = { ...current, head_sha: olderSha };
  const late = runPublication({ comments, result: older, comment: renderComment(older), reviewedHeadSha: olderSha });
  t.after(() => rmSync(late.temporaryRoot, { recursive: true, force: true }));
  assert.equal(late.processResult.status, 0, late.processResult.stderr);
  assert.equal(late.comments.at(-1).id, 6);

  const clean = { ...current, findings: [] };
  for (const checked of [false, true]) {
    if (checked) {
      const currentNote = late.comments.find((entry) => entry.id === 5);
      currentNote.body = currentNote.body.replace("- [ ]", "- [x]");
    }
    const published = runPublication({ comments: late.comments, result: clean, comment: renderComment(clean) });
    t.after(() => rmSync(published.temporaryRoot, { recursive: true, force: true }));
    assert.equal(published.processResult.status, 0, published.processResult.stderr);
    const summary = published.comments.find((entry) => entry.body.startsWith(COMMENT_MARKER)).body;
    const ids = [...summary.matchAll(/#issuecomment-(\d+)/gu)].map((match) => Number(match[1]));
    assert.deepEqual(ids, checked ? [1, 2, 3, 4, 6] : [5, 1, 2, 3, 4]);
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
