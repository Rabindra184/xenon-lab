import { expect } from 'chai';
import { executionStages } from '../../web/src/executionStages';
import type { TimelineEntry } from '../../web/src/types';

let seq = 0;
const entry = (over: Partial<TimelineEntry>): TimelineEntry =>
  ({
    id: `e${++seq}`,
    seq,
    kind: 'command',
    at: '2026-12-12T10:00:00.000Z',
    durationMs: 10,
    method: 'POST',
    path: '',
    name: 'find element',
    detail: null,
    status: 200,
    error: null,
    message: null,
    screenshotArtifactId: null,
    correlation: {
      appiumSessionId: null,
      tunnelId: null,
      tunnelRequestId: null,
      clientRequestId: null,
    },
    ...over,
  }) as TimelineEntry;

const states = (stages: ReturnType<typeof executionStages>) =>
  stages?.map((s) => `${s.key}:${s.state}`);

describe('Where a session got to, from its timeline (executionStages.ts)', () => {
  it('has no stages for a session with no create (a lease-only or legacy session)', () => {
    expect(executionStages({ status: 'success', endedAt: 1 }, [])).to.equal(null);
    expect(
      executionStages({ status: 'success', endedAt: 1 }, [entry({ kind: 'step', name: 'log in' })]),
    ).to.equal(null);
  });

  it('stops at Appium when the create failed, and says commands never ran', () => {
    const create = entry({ name: 'new session', status: 500, error: 'unknown error' });
    const stages = executionStages({ status: 'failed', endedAt: 2 }, [create]);
    expect(states(stages)).to.deep.equal([
      'started:failed',
      'commands:not_reached',
      'ended:failed',
    ]);
    expect(stages![0]).to.include({ note: '500 unknown error', entryId: create.id });
    expect(stages![2].note).to.equal('');
    expect(stages![1].entryId).to.equal(null);
  });

  it('points the commands stage at the first failed command, never the create or the end', () => {
    const create = entry({ name: 'new session' });
    const ok = entry({ name: 'find element' });
    const bad = entry({ name: 'click', status: 404, error: 'no such element' });
    const later = entry({ name: 'click', status: 404 });
    const end = entry({ name: 'end session', method: 'DELETE' });
    const stages = executionStages({ status: 'failed', endedAt: 3 }, [create, ok, bad, later, end]);
    expect(states(stages)).to.deep.equal(['started:done', 'commands:failed', 'ended:failed']);
    expect(stages![1]).to.include({ note: `Stopped at #${bad.seq} click`, entryId: bad.id });
    expect(stages![2]).to.include({ note: 'Ended by the test', entryId: end.id });
  });

  it('says why the lab ended a session the client did not end', () => {
    const create = entry({ name: 'new session' });
    const ended = entry({ kind: 'status', name: 'session ended', detail: 'lease expired' });
    const stages = executionStages({ status: 'failed', endedAt: 4 }, [create, ended]);
    expect(stages![1]).to.include({ state: 'done', note: 'None ran' });
    expect(stages![2]).to.include({ state: 'failed', note: 'lease expired', entryId: ended.id });
  });

  it('says no command failed when the run failed only at its end', () => {
    const create = entry({ name: 'new session' });
    const ok = entry({ name: 'find element' });
    const ended = entry({ kind: 'status', name: 'session ended', detail: 'lease expired' });
    const stages = executionStages({ status: 'failed', endedAt: 5 }, [create, ok, ended]);
    expect(states(stages)).to.deep.equal(['started:done', 'commands:done', 'ended:failed']);
    expect(stages![1]).to.include({ note: 'None failed', entryId: ok.id });
  });

  it('shows a running session at its commands, with its end not reached', () => {
    const create = entry({ name: 'new session' });
    const one = entry({ name: 'get source' });
    const stages = executionStages({ status: 'running', endedAt: null }, [create, one]);
    expect(states(stages)).to.deep.equal(['started:done', 'commands:running', 'ended:not_reached']);
    expect(stages![1].note).to.equal(`At #${one.seq} get source`);
  });
});
