# Understand a Review Result

For PR authors and reviewers; start with the AI security review comment or its linked Actions run and check that the
reviewed commit matches your PR head.

> **Public repositories:** Review comments and candidate artifacts can expose attack details, including issues later
> rejected by verification. **If a finding affects deployed code, fix it privately, not in a public PR.** See
> [public visibility and data handling](security-model.md#data-handling).

## Read the Comment

A completed review identifies the reviewed commit, coverage, verified findings, human-review notices, and whether
candidate verification ran. It also states the active finding policy. No findings means that no reportable finding
survived this run's review and filtering; see the [security limitations](security-model.md#limitations).

The summary shows the latest published review. The first time the engine publishes a verified HIGH, it also posts the
full finding in a separate PR comment. That comment keeps the original title, location, explanation, evidence, attack
scenario, impact, and suggested fix. It includes a checkbox and a link to the verification attempt. A clean rerun
updates the summary. The full finding stays in the original comment, even after the result artifact expires.

Before posting, the publisher renders the stored result again. The text must match the saved comment exactly. A
compatible result without an attempt number links to the workflow run. A formatting difference between engine versions
can cause publication to fail this check.

Check **Human review complete** on the note after recording your decision for that commit. Reruns on the same commit
reuse the checkbox. If only a short note remains or the full finding was deleted, the next verification of that HIGH
posts the complete details again. If the commit already has a checkbox, the restored finding links to it and keeps the
reviewer's decision. On a new commit, a confirmation links to the surviving full finding. Each checkbox applies to the
commit shown on its note.

The summary links to up to five pending reviews, with a direct link to restored details where needed. Open checkboxes
for the current PR head appear first, followed by the most recently posted open note for each remaining finding. Any
remaining slots link to other open notes.

Clean and incomplete reviews leave pending notes open. A finding reported as MEDIUM can also have a pending HIGH from an
earlier review. Even after a force-push removes a commit, its review can finish and publish the full finding for the
first time. The next summary includes the pending note. Changes to the title, path, or line can produce a new finding ID
for the same issue.

Finding notes start with reviews published by this engine version. Earlier reviews are not backfilled. A collaborator
who can edit or delete the comments can alter the record. Each new HIGH gets its full comment even if the summary
reaches its size limit. The result artifact contains all findings from that attempt.

| Result                                     | What to do                                                                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Complete, no findings or notices           | Continue the repository's normal review process.                                                                                                |
| Verified HIGH or MEDIUM finding            | Inspect the cited path, evidence, and impact; fix or explicitly resolve the finding. Findings fail the final check when enforcement is enabled. |
| Human-review notice                        | Investigate the dependency, submodule pointer, or suspected prompt injection. Notices alone do not fail the gate.                               |
| Incomplete review or source-policy failure | Inspect the failed job; this is not a clean result. Resolve the failure before retrying.                                                        |

For a required merge check, see [finding policy and recovery paths](required-review.md). Merge-group reviews upload
artifacts without updating a PR comment.

## Investigate Human-Review Notices

- **Unclassified dependencies:** a changed lockfile entry could not be fully modeled. Ordinary pnpm bumps can produce
  this notice because they use integrity values and implicit registries. Check the original patch and recorded
  dependency changes.
- **Submodule changes:** inspect the before/after commit pointers and review the referenced code separately. The engine
  does not fetch or analyze submodule contents.
- **Prompt-injection signals:** inspect the cited instructions in source, metadata, or tool-read context. Documentation
  and fixtures can trigger the heuristic too. These warnings survive a clean model result and do not fail the gate, even
  with `fail_on_findings: true`.

Changed explicit `npm:` alias targets appear as `reviewNotice: "alias-target-change"` in `dependency_changes` and count
as unclassified records. Check the parent package's trusted manifest and the intended dependency name; a matching
registry tarball path does not prove the alias was intended. This notice survives a CLEAN review but does not itself
fail the findings gate.

## Inspect Artifacts and Diagnostics

Open the Actions run linked in the comment. Artifact names include the run ID:

| Artifact prefix                   | Contents                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------- |
| `ai-security-review-plan-`        | Changed-file manifest, unit patches, prompts, context, and bounded base snapshots.                |
| `ai-security-review-candidates-`  | Reported candidate findings with attack details, including issues later rejected by verification. |
| `ai-security-review-result-`      | `result.json` with full results and `comment.md`.                                                 |
| `ai-security-review-diagnostics-` | Sanitized reviewer/verifier failure details and numeric session metrics.                          |

When an upstream stage fails, the PR comment names the stage and links to the run. The completion check fails even when
preparation produced no outputs. Error bodies stay out of the PR comment. Failed preparation or verification may leave
no result artifact. The [central retention setting](configuration.md#central-settings) applies to every artifact.
Artifacts can contain repository source. See [data handling](security-model.md#data-handling).

Diagnostics identify the failure stage and, when available, a unit ID, invalid citation, missing-read range, turns, and
cost. Session failures may also include an error category, HTTP status, schema field, and recognized reason. These are
best-effort: neither the CLI's error format nor the API's message text is a documented contract.

A 400 without a field or reason can also indicate an organization or workspace spend limit. Check provider billing and
the [API error guidance](https://platform.claude.com/docs/en/api/errors#http-errors). Missing execution output can leave
only a generic incomplete-session message; raw transcripts and provider request IDs are not retained.

## Recover From a Failed Review

1. Open the failed job and its sanitized diagnostics. Determine whether failure occurred during preparation, model
   execution, validation, or publication.
2. Fix the cause: approved dependency source, malformed input, missing context, exhausted budget, authentication, or an
   engine defect. Model-budget and authentication changes may require the repository owner.
3. Re-run failed jobs while prerequisite artifacts remain available. If they expired or are missing, re-run all jobs or
   push a new commit.

If verification succeeded but posting the HIGH comment failed, choose **Re-run failed jobs** while the verified result
is available. This retries publication with the original result. A full rerun can produce a clean result before the
first finding has ever appeared on the PR.

**Re-run all jobs** and new pushes start fresh model reviews. The latest run determines the findings gate. A missing
HIGH in a later result means this run did not report that finding ID at HIGH severity. A human reviewer decides whether
the underlying issue is fixed. Historical notes are advisory.

Rerunning only a failed `Complete` job reuses the existing finding count. That job's finding-policy failure leaves the
completed findings comment intact.

## If a Comment Is Missing

Check whether this is a merge-group run, an unsupported fork, a skipped caller, or a failure before publication. The
publisher also skips summary updates from stale heads after a newer commit reaches the PR. Check the run's
`Publish result` and `Complete` jobs instead of treating silence as a clean review.

Publisher jobs serialize updates per repository and PR, and check the current head before writing. A cancelled
publication cannot produce successful completion. The engine updates only its own bot comments; older reviewers'
comments are not managed or removed.

<details>
<summary>Publication identity and queue behavior</summary>

Only publisher jobs share the engine's per-repository, per-PR concurrency group. Active publishers are not cancelled; up
to 100 can wait before additional queued jobs are rejected. Each checks the PR head after entering its running slot. See
[GitHub's concurrency behavior](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).

The publisher reads comments authored by `github-actions[bot]`. It updates and deduplicates summary comments with the
`<!-- matter-labs-ai-security-review -->` marker. Finding notes use a separate marker and keep the original comment ID
across publications. Free-form edits and replies are never copied into the summary.

</details>
