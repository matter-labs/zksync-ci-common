export function reviewStageFailure(env) {
  if (env.PREPARE_RESULT !== "success") return "Prepare review plan";
  if (env.PREPARE_CLI_RESULT !== "success") return "Prepare pinned Claude CLI";
  if (!["true", "false"].includes(env.HAS_BATCHES)) return "Prepare review plan";
  const expectedReview = env.HAS_BATCHES === "true" ? "success" : "skipped";
  if (env.REVIEW_RESULT !== expectedReview) return "Review batches";
  if (env.VERIFY_RESULT !== "success") return "Verify candidates";
  return null;
}
