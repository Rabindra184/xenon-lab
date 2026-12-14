import type { nodeProtocol } from '@xenon-device-management/core';

/** Why a Node did not put its capture CA in a device's trust store (XEN-136). */
export const CA_REASONS: ReadonlySet<string> = new Set([
  'real_device',
  'android_14_or_later',
  'no_root',
  'install_failed',
  'user_ca',
]);

/**
 * How a capturing session's device trusts the Node's CA (docs/adr/0034), kept on its `Session`
 * row so its Network panel can say what to do about HTTPS it could not read: `installed`, a
 * reason from `CA_REASONS`, `ios_profile` (an iPhone trusts it through the profile its setup
 * made, never at a start: the Hub's own word, not one a Node answers) or `unknown` (an older Node
 * that said nothing, or an answer the Hub does not read).
 */
export function captureCaOf(
  answer: nodeProtocol.CaptureStartAnswer | undefined,
  platform: string | null | undefined,
): string {
  if ((platform ?? '').toLowerCase() === 'ios') return 'ios_profile';
  if (answer?.ca === 'installed') return 'installed';
  if (answer?.ca === 'not_installed' && answer.reason && CA_REASONS.has(answer.reason)) {
    return answer.reason;
  }
  return 'unknown';
}
