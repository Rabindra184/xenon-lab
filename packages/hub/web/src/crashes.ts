// A session's crashes and ANRs (docs/adr/0058): helpers for the session page's Crashes section.

import type { SessionArtifact, SessionCrash } from './types';

export const crashKindWord = (kind: SessionCrash['kind']): string =>
  kind === 'anr' ? 'Not responding' : 'Crash';

/** The first line with text, trimmed: what a collapsed row shows. */
export function firstLine(summary: string): string {
  for (const line of summary.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

/**
 * The lab's own helpers on a phone, which drive it for the test (the Node's farm apps,
 * crates/xenon-node/src/apps.rs). Exact names only, so no app under test is ever taken for one.
 */
const LAB_HELPERS: Record<string, string> = {
  'io.appium.uiautomator2.server': 'UiAutomator2 server',
  'io.appium.uiautomator2.server.test': 'UiAutomator2 server',
  'io.appium.settings': 'Appium Settings',
  'dev.xenon.agent': 'Xenon agent',
  'dev.xenon.InputAgent': 'Xenon input runner',
  'dev.xenon.InputAgent.xctrunner': 'Xenon input runner',
};

/**
 * Which of the lab's helpers crashed, or null for anything else: a crash the Node knows is the
 * app's own never is. WebDriverAgent goes by its runner's name, whatever bundle id it was built
 * with (com.facebook.…, or a team's own).
 */
export function labHelper(crash: Pick<SessionCrash, 'process' | 'app'>): string | null {
  if (crash.app === true) return null;
  return (
    LAB_HELPERS[crash.process] ??
    (/WebDriverAgentRunner/.test(crash.process) ? 'WebDriverAgent' : null)
  );
}

/** The Crashes section's note: how many, and how many of them were the lab's own helpers. */
export function crashNote(total: number, fromHelpers: number): string {
  const said = `${total} during the session`;
  if (fromHelpers === 0) return said;
  const helpers = `the lab’s own ${fromHelpers === 1 ? 'helper' : 'helpers'}`;
  return fromHelpers === total
    ? `${said}, from ${helpers}`
    : `${said}, ${fromHelpers} from ${helpers}`;
}

/** Oldest first, ties by id so the order is stable between polls. */
export const sortCrashes = (crashes: readonly SessionCrash[]): SessionCrash[] =>
  [...crashes].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

/**
 * The device log a crash's "Open crash report" opens: `artifact` is the stored report's file
 * name, so it is found by name among the session's device logs. Null when the crash names no
 * report or the report is not (yet) among them.
 */
export function crashReportLogId(
  crash: Pick<SessionCrash, 'artifact'>,
  logs: readonly Pick<SessionArtifact, 'id' | 'name'>[] | null,
): string | null {
  if (!crash.artifact || !logs) return null;
  return logs.find((l) => l.name === crash.artifact)?.id ?? null;
}
