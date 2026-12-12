// Where a WebDriver session got to, worked out from its command timeline (docs/adr/0026): the
// session panel's Overview shows it as three stages so a tester sees at once where a run stopped.
// Only what the timeline recorded is said; a stage it says nothing about is "not reached".

import type { TimelineEntry } from './types';

export type StageState = 'done' | 'failed' | 'running' | 'not_reached';

export interface ExecutionStage {
  key: 'started' | 'commands' | 'ended';
  label: string;
  state: StageState;
  /** One short line under the stage: what happened there; empty when there is nothing to add. */
  note: string;
  /** The timeline row the stage opens, when it has one. */
  entryId: string | null;
}

const CREATE = 'new session';
const DELETE = 'end session';
const ENDED = 'session ended';

const failedCommand = (e: TimelineEntry) => e.kind === 'command' && (e.status ?? 0) >= 400;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The stages of a `/wd/hub` session, or null when the timeline has no session create (a lease
 * only session, such as take control, or one the legacy path ran): there is nothing to stage.
 */
export function executionStages(
  session: { status: string; endedAt: number | null },
  entries: TimelineEntry[],
): ExecutionStage[] | null {
  const create = entries.find((e) => e.kind === 'command' && e.name === CREATE);
  if (!create) return null;
  const running = session.status === 'running' && session.endedAt === null;
  const started = !failedCommand(create);

  const commands = entries.filter((e) => e.kind === 'command' && e !== create && e.name !== DELETE);
  const failures = commands.filter(failedCommand);
  const ends = entries.filter(
    (e) => (e.kind === 'command' && e.name === DELETE) || (e.kind === 'status' && e.name === ENDED),
  );
  const end = ends[ends.length - 1] ?? null;

  const commandStage: ExecutionStage = !started
    ? {
        key: 'commands',
        label: 'Test commands',
        state: 'not_reached',
        note: 'Never ran',
        entryId: null,
      }
    : failures.length > 0
      ? {
          key: 'commands',
          label: 'Test commands',
          state: 'failed',
          note: `${plural(commands.length, 'command', 'commands')}, ${failures.length} failed`,
          entryId: failures[0].id,
        }
      : {
          key: 'commands',
          label: 'Test commands',
          state: running ? 'running' : 'done',
          note:
            commands.length === 0
              ? running
                ? 'None yet'
                : 'None ran'
              : running
                ? `${plural(commands.length, 'command', 'commands')} so far`
                : plural(commands.length, 'command', 'commands'),
          entryId: commands[0]?.id ?? null,
        };

  const endStage: ExecutionStage = running
    ? {
        key: 'ended',
        label: 'Session end',
        state: 'not_reached',
        note: 'Still running',
        entryId: null,
      }
    : {
        key: 'ended',
        label: 'Session end',
        // As the Sessions list reads it: older rows say error or timeout for a failure.
        state: ['failed', 'error', 'timeout'].includes(session.status) ? 'failed' : 'done',
        note:
          end?.kind === 'status'
            ? (end.detail ?? 'Ended by the lab')
            : end
              ? 'Ended by the test'
              : '',
        entryId: end?.id ?? null,
      };

  return [
    {
      key: 'started',
      label: 'Appium started',
      state: started ? 'done' : 'failed',
      note: started
        ? 'The session was created'
        : [create.status, create.error].filter((v) => v !== null && v !== undefined).join(' ') ||
          'No reply',
      entryId: create.id,
    },
    commandStage,
    endStage,
  ];
}
