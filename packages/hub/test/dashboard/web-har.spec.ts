import { expect } from 'chai';
import {
  harFailed,
  harMatches,
  harNotDecrypted,
  harNotTls,
  harRequestFailed,
  harRows,
  mergeHarRows,
  visibleRows,
} from '../../web/src/har';

const entry = (over: Record<string, unknown> = {}) => ({
  startedDateTime: '2026-11-27T10:00:00.000Z',
  time: 123.4,
  request: {
    method: 'POST',
    url: 'https://api.example.test/v1/login?next=%2Fhome',
    headers: [{ name: 'Content-Type', value: 'application/json' }],
    postData: { mimeType: 'application/json', text: '{"user":"a"}' },
  },
  response: {
    status: 200,
    statusText: 'OK',
    headers: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }],
    content: { size: 42, mimeType: 'application/json; charset=utf-8', text: '{"ok":true}' },
  },
  ...over,
});

describe('Network capture rows (har.ts)', () => {
  it('reads an entry into a row: host, path with query, type without parameters', () => {
    const [row] = harRows({ log: { version: '1.2', entries: [entry()] } });
    expect(row).to.include({
      index: 0,
      method: 'POST',
      host: 'api.example.test',
      path: '/v1/login?next=%2Fhome',
      status: 200,
      mimeType: 'application/json',
      size: 42,
      timeMs: 123.4,
      requestBody: '{"user":"a"}',
      responseBody: '{"ok":true}',
    });
    expect(row!.requestHeaders).to.deep.equal([
      { name: 'Content-Type', value: 'application/json' },
    ]);
  });

  it('gives no rows for something that is not a HAR, and skips junk entries', () => {
    expect(harRows(null)).to.deep.equal([]);
    expect(harRows({ log: { entries: 'x' } })).to.deep.equal([]);
    expect(harRows({ log: { entries: [null, 3, entry()] } })).to.have.length(1);
  });

  it('copes with a missing response, a relative URL and a binary body', () => {
    const [row] = harRows({
      log: {
        entries: [
          {
            request: { method: 'GET', url: '/relative' },
            response: { content: { encoding: 'base64', text: 'AAAA' } },
          },
        ],
      },
    });
    expect(row).to.include({ status: 0, host: '', path: '/relative', responseBody: null });
    expect(harFailed(row!)).to.equal(true);
  });

  it('counts a host the app would not let the Node decrypt apart from failed requests', () => {
    const rows = harRows({
      log: {
        entries: [
          entry({
            request: { method: 'CONNECT', url: 'https://shop.example.test/' },
            response: { status: 0, content: {} },
            _failure: 'not_decrypted',
          }),
          entry({ response: { status: 0, content: {} }, _failure: 'upstream_refused' }),
        ],
      },
    });
    // Still marked on its row, so it is not mistaken for a clean exchange.
    expect(rows.map(harFailed)).to.deep.equal([true, true]);
    expect(rows.map(harNotDecrypted)).to.deep.equal([true, false]);
    expect(rows.map(harRequestFailed)).to.deep.equal([false, true]);
  });

  it('does not count an HTTPS attempt on a plain-HTTP port as a failed request', () => {
    const rows = harRows({
      log: {
        entries: [
          entry({
            request: { method: 'CONNECT', url: 'https://staging.example.test:8098/' },
            response: { status: 0, content: {} },
            _failure: 'not_tls',
          }),
        ],
      },
    });
    expect(rows.map(harFailed)).to.deep.equal([true]);
    expect(rows.map(harNotTls)).to.deep.equal([true]);
    expect(rows.map(harRequestFailed)).to.deep.equal([false]);
  });

  it('counts no response and 4xx/5xx as failed, and matches every word of a query', () => {
    const rows = harRows({
      log: {
        entries: [
          entry(),
          entry({ response: { status: 404, content: {} } }),
          entry({ response: { status: 503, content: {} } }),
        ],
      },
    });
    expect(rows.map(harFailed)).to.deep.equal([false, true, true]);
    expect(rows.map(harRequestFailed)).to.deep.equal([false, true, true]);
    expect(harMatches(rows[1]!, 'login 404')).to.equal(true);
    expect(harMatches(rows[1]!, 'login 500')).to.equal(false);
    expect(harMatches(rows[0]!, '')).to.equal(true);
  });

  it('reads the Node pass-through marks: a working tunnel is not a failure, a refusal is', () => {
    const [tunnel, refused] = harRows({
      log: {
        entries: [
          {
            request: { method: 'CONNECT', url: 'https://example.com:443' },
            response: { status: 0, content: {} },
            comment: 'passed through without decryption',
            _passthrough: true,
            _failure: null,
          },
          {
            request: { method: 'CONNECT', url: 'https://pinned.test:443' },
            response: { status: 0, content: {} },
            _passthrough: true,
            _failure: 'not_decrypted',
          },
        ],
      },
    });
    expect(tunnel).to.include({ passthrough: true, failure: null });
    expect(harFailed(tunnel!)).to.equal(false);
    expect(refused).to.include({ passthrough: true, failure: 'not_decrypted' });
    expect(harFailed(refused!)).to.equal(true);
  });

  it('reads timings, with -1 as a phase that did not happen (DBG-011)', () => {
    const [https, plain, none] = harRows({
      log: {
        entries: [
          entry({
            timings: {
              blocked: -1,
              dns: 2,
              connect: 40,
              ssl: 25.5,
              send: 0.1,
              wait: 30,
              receive: 4,
            },
          }),
          entry({
            timings: { blocked: -1, dns: -1, connect: 3, ssl: -1, send: 0, wait: 9, receive: 1 },
          }),
          entry({ timings: 'nonsense' }),
        ],
      },
    });
    expect(https!.timings).to.deep.equal({
      dns: 2,
      connect: 40,
      ssl: 25.5,
      send: 0.1,
      wait: 30,
      receive: 4,
    });
    expect(plain!.timings).to.include({ dns: null, ssl: null, connect: 3, send: 0 });
    expect(none!.timings).to.equal(null);
  });

  it('merges live reads by id: a changed exchange replaces its row in place, new ones follow', () => {
    const live = (id: string, over: Record<string, unknown> = {}) =>
      entry({ _id: id, _open: false, ...over });
    let rows = mergeHarRows(
      [],
      [live('s-1', { _open: true, _passthrough: true, response: { status: 0 } }), live('s-2')],
    );
    expect(rows.map((r) => [r.id, r.index, r.open])).to.deep.equal([
      ['s-1', 0, true],
      ['s-2', 1, false],
    ]);
    // The tunnel closes and a third request arrives: same row, same key, now closed.
    rows = mergeHarRows(rows, [
      live('s-1', { _passthrough: true, response: { status: 0 }, time: 900 }),
      live('s-3'),
      null,
      'junk',
    ]);
    expect(rows.map((r) => [r.id, r.index, r.open])).to.deep.equal([
      ['s-1', 0, false],
      ['s-2', 1, false],
      ['s-3', 2, false],
    ]);
    expect(rows[0]!.timeMs).to.equal(900);
    // At most `max` rows: the oldest go first, keys stay unique.
    const capped = mergeHarRows(rows, [live('s-4'), live('s-5')], 3);
    expect(capped.map((r) => r.id)).to.deep.equal(['s-3', 's-4', 's-5']);
    expect(new Set(capped.map((r) => r.index)).size).to.equal(3);
  });

  it('draws a live view’s newest rows past the limit, a finished capture’s first ones', () => {
    const rows = mergeHarRows(
      [],
      Array.from({ length: 7 }, (_, i) => entry({ _id: `s-${i}` })),
    );
    expect(visibleRows(rows, 3, true).map((r) => r.id)).to.deep.equal(['s-4', 's-5', 's-6']);
    expect(visibleRows(rows, 3, false).map((r) => r.id)).to.deep.equal(['s-0', 's-1', 's-2']);
    expect(visibleRows(rows, 10, true)).to.have.length(7);
  });
});
