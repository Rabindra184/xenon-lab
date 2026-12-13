// What the session panel's "Why it failed" card says about the reason a session ended
// (docs/adr/0036). Pure, so the rule is tested without rendering the card.

/** A reason that is only the Hub's own code for how the session ended, such as `test_failed`. */
export const isReasonCode = (reason: string) => /^[a-z][a-z0-9_]*$/.test(reason.trim());

/**
 * Whether the card shows the session's stored reason. Words always; a bare code only when
 * nothing else on the card explains the failure: a recognised category, a failed test's own
 * reason or a failed command. The copied text keeps the reason either way.
 */
export function showsReason(
  reason: string | null | undefined,
  explained: { knownCategory: boolean; failedTests: number; failedCommand: boolean },
): boolean {
  if (!reason?.trim()) return false;
  if (!isReasonCode(reason)) return true;
  return !explained.knownCategory && explained.failedTests === 0 && !explained.failedCommand;
}
