/**
 * Seifert's reference LLM reviewer (ARCHITECTURE.md, "The reference reviewer (S11b)"): the
 * reviewer side of the managed review protocol, deciding with Claude. A Node program like the
 * runner, on the far side of the `Reviewer` port: entry points `./lambda` (the hosted function,
 * `reviewer-lambda`'s target) and `./http` (for `reviewer-http`, local use); `./claude-cli` is a
 * test-only model backend.
 */
export {
  answerOf,
  anthropicBackend,
  errorReason,
  FALLBACK_BETA,
} from "./anthropic.js";
export type { ModelAnswer, ModelBackend, ModelInput } from "./backend.js";
export {
  generateVerdictJwk,
  hmacKeyOf,
  jwkVerdictKey,
  kmsVerdictKey,
  secretString,
  type VerdictKeyPair,
} from "./keys.js";
export { localReviewer } from "./local.js";
export {
  abstainVerdict,
  DELIVERY_RESERVE_MS,
  ReferenceReviewer,
  type ReferenceReviewerOptions,
  type ReviewLog,
  type ReviewResult,
  verdictOf,
} from "./review.js";
