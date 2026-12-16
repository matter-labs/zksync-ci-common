# Changelog

For consumers evaluating an engine pin update; compare the reviewed revisions and read any migration requirements before
changing authentication trust or callers.

## Unreleased

Regenerable artifacts:

- Add the `regenerableArtifacts` repository setting for outputs that a required CI check rebuilds and verifies.
  Lockfiles, submodule pointers, `.github/` files and trusted context files always stay in review.
- Report excluded contents separately from reviewed changes to symlink targets, file types and executable bits. The PR
  comment and job summary name the configured checks for both paths of a detected rename. The verify action counts each
  excluded output once in `regenerable_artifact_count`, separately from binary assets. When the model skips every file,
  the comment says so.

Pre-release review fixes:

- Update the Claude Code CLI used by the reviewer and verifier from 2.1.296 to 2.1.346.
- Publish the full text of each verified HIGH in its own PR comment so reviewers can still read it after a clean rerun.
  List each recorded HIGH once in the summary and link to a full index on longer reviews. A HIGH that arrives late
  refreshes the history while preserving the current commit's verdict. On public PRs, suppress new finding notes from a
  late run if a force-push removed its reviewed commit.
- Bind published verdicts to the reviewed head, base commit, and target branch. The caller examples trigger a fresh
  review on retargeting. Existing callers need to adopt the edited-event trigger.
- Keep each verification attempt's complete result artifact. A successful publication retry clears download failures for
  the same verification. If publication stops, redacted HIGH excerpts stay readable on the PR after artifact expiry.
- Distinguish recorded npm workspace links from Git shorthand and remote URLs before suggesting a source approval.
- Identify the failed review stage in the PR and completion check when upstream work produces no result.

- Reject duplicate JSON/JSONC lockfile keys; apply npm and Bundler readers to `npm-shrinkwrap.json` and `gems.locked`.
- Enforce repository approval for recognized npm hosted Git sources and check Composer mirrors. Unsupported mirror
  templates or encodings now fail preparation and must be replaced with concrete supported URLs.
- Recheck separate source revision and package-identity changes; preserve human-review notices for changed explicit
  `npm:` alias targets, including substitutions that match their tarball paths.
- Neutralize backslash and protocol-relative Markdown link payloads in review comments.
- Set up Node.js 22 in every job, make machine ordering independent of ICU, and verify every engine checkout's SHA.

Initial public engine interface:

- Reusable pull-request and merge-group security review, with verified findings, human-review notices, and sanitized
  diagnostics.
- Federation or an explicitly mapped API key, with full-SHA engine pins.
- Repository configuration for profiles, focus files, grouping, and dependency-source approvals.
- Caller inputs for batch limits and optional failure on verified findings; templates for ordinary PRs, labelled drafts,
  merge queues, and required reviews.

No public release revision is recorded yet. Future entries will describe consumer-visible behavior, compatibility
changes, and required migration steps. See the [release procedure](MAINTAINING.md#release-a-reviewed-revision).
