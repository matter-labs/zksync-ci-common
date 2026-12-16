import path from "node:path";
import { compareStrings } from "./ordering.mjs";
import { assert } from "./assert.mjs";
import {
  assertCommentBody,
  COMMENT_MARKER,
  MAX_COMMENT_BYTES,
  MAX_HISTORY_BYTES,
  summaryHistory
} from "./comment-contract.mjs";
import { redactSecretMaterial } from "./redaction.mjs";

export const PLAN_ROOT_TOKEN = "{{PLAN_ROOT}}";

export function renderPlanPrompt(template, planDirectory, sourceDirectory) {
  assert(typeof template === "string", "prompt template must be a string");
  assert(path.isAbsolute(planDirectory), "plan directory must be absolute");
  assert(path.isAbsolute(sourceDirectory), "source directory must be absolute");
  return [
    `Source checkout (untrusted): ${JSON.stringify(sourceDirectory)}. Resolve repository paths against this directory, not the session working directory.`,
    template.replaceAll(PLAN_ROOT_TOKEN, planDirectory)
  ].join("\n\n");
}

function safeMarkdownText(value, { artifactLabel = false } = {}) {
  const punctuation = artifactLabel ? /[\\`[\]()!*_~|]/gu : /[\\`[\]()!]/gu;
  return redactSecretMaterial(value)
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/@/gu, "@\u200b")
    .replace(/:\/\//gu, ":&#8203;//")
    .replace(/\/\//gu, "/&#8203;/")
    .replace(/\bwww\./giu, "www&#8203;.")
    .replace(punctuation, "\\$&")
    .replace(/\s+/gu, " ")
    .trim();
}

export function markdownCode(text) {
  const runs = text.match(/`+/gu) ?? [];
  const fence = "`".repeat(1 + Math.max(0, ...runs.map((run) => run.length)));
  const pad = /[^ ]/u.test(text) && /^[ `]|[ `]$/u.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function renderLocation(file, line) {
  const displayedFile = redactSecretMaterial(file).replace(/[\r\n]/gu, " ");
  return markdownCode(`${displayedFile}:${line}`);
}

export function renderFinding(finding) {
  return [
    `### ${finding.severity}: ${safeMarkdownText(finding.title)}`,
    "",
    `**Location:** ${renderLocation(finding.file, finding.line)} · \`${safeMarkdownText(finding.fingerprint)}\``,
    "",
    `**Why this is vulnerable:** ${safeMarkdownText(finding.description)}`,
    "",
    `**Evidence:** ${safeMarkdownText(finding.evidence)}`,
    "",
    `**Attack scenario:** ${safeMarkdownText(finding.attack_scenario)}`,
    "",
    `**Impact:** ${safeMarkdownText(finding.impact)}`,
    "",
    `**Suggested remediation:** ${safeMarkdownText(finding.remediation)}`
  ].join("\n");
}

function commentFooter(omittedFindings, failOnFindings) {
  return [
    ...(omittedFindings > 0
      ? [
          `${omittedFindings} additional verified ${omittedFindings === 1 ? "finding is" : "findings are"} available in the workflow artifact.`,
          ""
        ]
      : []),
    failOnFindings
      ? "Policy: verified HIGH or MEDIUM findings fail the workflow. Source-policy violations and incomplete reviews also fail the workflow."
      : "Policy: verified findings are advisory. Source-policy violations and incomplete reviews fail the workflow.",
    ""
  ];
}

export function displayRef(ref) {
  return markdownCode(
    redactSecretMaterial(ref)
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .slice(0, 256)
  );
}

function artifactText(value) {
  return safeMarkdownText(value.replace(/\p{Cf}/gu, " "), { artifactLabel: true });
}

function artifactDetail(file) {
  const label = (filePath, check) => `${artifactText(filePath)} (${artifactText(check)})`;
  const current = label(file.path, file.verified_by);
  const paths = file.previous_path ? `${label(file.previous_path, file.previous_verified_by)} → ${current}` : current;
  return `- ${file.content_excluded ? "Git metadata only" : "Skipped rename"} — ${paths}`;
}

export function renderArtifactCoverage(result) {
  const metadata = result.metadata_only_files ?? [];
  const partial = metadata.filter((file) => file.content_excluded);
  const skipped = (result.skipped_files ?? []).filter((file) => file?.reason === "regenerable-artifact");
  const count = skipped.length + partial.length;
  const metadataNotice = metadata.length
    ? [
        `The review covered only Git metadata for ${metadata.length} generated ${metadata.length === 1 ? "file" : "files"}.`
      ]
    : [];
  if (!count) return { count, metadataNotice, lines: [] };

  const checks = new Set();
  for (const file of [...partial, ...skipped]) {
    checks.add(file.verified_by);
    if (file.previous_path) checks.add(file.previous_verified_by);
  }
  const names = [...checks].sort(compareStrings).map(artifactText);
  const lines = [
    `Generated content excluded for ${count} ${count === 1 ? "file" : "files"}. Check the regeneration results in GitHub Checks: ${names.join(", ")}.`
  ];
  const details = [...partial, ...skipped.filter((file) => file.previous_path)];
  let remainingBytes = 8 * 1024;
  for (const file of details) {
    const row = artifactDetail(file);
    remainingBytes -= Buffer.byteLength(row) + 1;
    if (remainingBytes < 0) break;
    lines.push(row);
  }
  lines.push("", "See the result artifact for all excluded paths and their checks.");
  return { count, metadataNotice, lines };
}

function reviewHeadline(findingCount, { allSkipped, onlyMetadata, published }) {
  if (!findingCount && allSkipped) return ["AI review skipped all changed files."];
  if (!findingCount && onlyMetadata) return [];
  const noun = findingCount === 1 ? "finding" : "findings";
  if (published) return [`This run reported ${findingCount} verified ${noun}.`];
  if (findingCount) return [`Found ${findingCount} high-confidence security ${noun}.`];
  return ["No reportable security findings were identified. This is not a guarantee that the change is secure."];
}

export function renderComment(result, historyNotice, comparison) {
  assert(Array.isArray(result.findings), "comment findings must be an array");
  assert(
    result.fail_on_findings === undefined || typeof result.fail_on_findings === "boolean",
    "invalid finding policy"
  );
  const unclassified = result.dependency_review?.unclassified ?? 0;
  assert(Number.isSafeInteger(unclassified) && unclassified >= 0, "invalid unclassified dependency count");
  for (const field of ["skipped_files", "metadata_only_files", "lockfile_source_changes"]) {
    assert(result[field] === undefined || Array.isArray(result[field]), "comment metadata must contain arrays");
  }
  const skipped = result.skipped_files ?? [];
  const binaryAssets = skipped.filter((file) => file?.reason === "verified-binary-asset").length;
  const metadataCount = result.metadata_only_files?.length ?? 0;
  const onlyMetadata = metadataCount > 0 && metadataCount === result.eligible_files?.length;
  const coverage = renderArtifactCoverage(result);
  const allSkipped = skipped.length > 0 && result.eligible_files?.length === 0 && result.reviewed_units?.length === 0;
  const warnings = result.review_warnings ?? [];
  const submodules = result.submodule_changes ?? [];
  assert(Array.isArray(warnings) && Array.isArray(submodules), "invalid review warnings");
  let runLink = null;
  if (result.run_url !== undefined) {
    assert(
      typeof result.run_url === "string" &&
        /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+$/u.test(result.run_url),
      "invalid workflow run URL"
    );
    runLink = `[Workflow run](${result.run_url}).`;
  }

  const history =
    historyNotice === undefined
      ? ""
      : summaryHistory(
          comparison.scope,
          historyNotice,
          result.findings.filter((finding) => finding.severity === "HIGH").map((finding) => finding.fingerprint)
        );
  const reserved = history ? MAX_HISTORY_BYTES - Buffer.byteLength(history) : 0;
  const lines = [
    COMMENT_MARKER,
    ...(comparison?.stamp ? [comparison.stamp] : []),
    "## AI security review",
    "",
    ...reviewHeadline(result.findings.length, { allSkipped, onlyMetadata, published: historyNotice !== undefined }),
    ...coverage.metadataNotice,
    ...(result.head_sha
      ? [`${allSkipped ? "Commit" : "Reviewed commit"}: \`${safeMarkdownText(result.head_sha.slice(0, 12))}\`.`]
      : []),
    ...(history
      ? [
          `${allSkipped ? "Base" : "Reviewed base"}: \`${safeMarkdownText(result.base_sha.slice(0, 12))}\` on ${displayRef(comparison.baseRef)}.`
        ]
      : []),
    ...(history ? ["", history, ""] : []),
    ...(Array.isArray(result.eligible_files) && Array.isArray(result.reviewed_units)
      ? [
          metadataCount
            ? `Files sent for review: ${result.eligible_files.length}. Review units: ${result.reviewed_units.length}.`
            : `Reviewed ${result.eligible_files.length} files across ${result.reviewed_units.length} units.`
        ]
      : []),
    ...(typeof result.verifier_ran === "boolean"
      ? [
          result.verifier_ran
            ? "Candidate verification ran."
            : "Candidate verification was skipped because no candidates required verification."
        ]
      : []),
    ...(warnings.length
      ? [
          `Potential prompt-injection instructions were detected in ${warnings.length} review input records. Human review is required.`,
          "This deterministic warning cannot be dismissed by the model. Benign repository content can also trigger it; see review_warnings in the result artifact."
        ]
      : []),
    ...(submodules.length
      ? [
          `${submodules.length} submodule path changes require human review. The review covers pointer changes, not the code at the referenced commits. See submodule_changes in the result artifact.`
        ]
      : []),
    ...(runLink ? [runLink] : []),
    ...(binaryAssets
      ? [`Verified binary assets excluded from model review: ${binaryAssets}. See the result artifact.`]
      : []),
    ...coverage.lines,
    ...(result.lockfile_source_changes?.length
      ? [
          `Recognized lockfile source changes checked: ${result.lockfile_source_changes.length}. See the result artifact.`
        ]
      : []),
    ...(unclassified > 0
      ? [
          `${unclassified} dependency change records remain unclassified by deterministic source checks. Their context was included in the completed AI review; this is not source approval.`,
          "Human review is required. See dependency_changes in the result artifact for evidence and coverage limitations."
        ]
      : []),
    ""
  ];

  const severityOrder = { HIGH: 0, MEDIUM: 1 };
  for (const finding of result.findings) {
    assert(finding && Object.hasOwn(severityOrder, finding.severity), "invalid publishable severity");
    assert(Number.isSafeInteger(finding.line) && finding.line >= 1, "invalid finding line");
    assert(typeof finding.file === "string", "finding file must be a string");
  }
  const orderedFindings = [...result.findings].sort((left, right) => {
    return (
      severityOrder[left.severity] - severityOrder[right.severity] ||
      compareStrings(left.file, right.file) ||
      left.line - right.line
    );
  });
  let renderedFindings = 0;
  for (const finding of orderedFindings) {
    const section = [renderFinding(finding), ""];
    const remaining = result.findings.length - renderedFindings - 1;
    const projected = [...lines, ...section, ...commentFooter(remaining, result.fail_on_findings)].join("\n");
    if (Buffer.byteLength(projected, "utf8") + reserved > MAX_COMMENT_BYTES) {
      break;
    }
    lines.push(...section);
    renderedFindings += 1;
  }

  const comment = [...lines, ...commentFooter(result.findings.length - renderedFindings, result.fail_on_findings)].join(
    "\n"
  );
  assertCommentBody(comment);
  return comment;
}
