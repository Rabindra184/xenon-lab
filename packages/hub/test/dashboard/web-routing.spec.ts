import { expect } from 'chai';
import {
  ROUTE_KEYS,
  initialRoute,
  mayWriteRoute,
  pageHash,
  parseAppLocation,
  parseAppRoute,
  rememberLinkedPage,
  forgetLinkedItem,
  keptLinkedPage,
  routeHash,
  routeKey,
} from '../../web/src/routing';
import type { InsightsPlace } from '../../web/src/routing';
import { parseConsentRoute, parseLinkRoute, parseWatchRoute } from '../../web/src/auth';
import { parseSsoRoute } from '../../web/src/ssoModel';

describe('dashboard page routes (web/src/routing)', () => {
  describe('parseAppRoute', () => {
    it('reads every page from its own hash, and the hash routeHash writes reads back', () => {
      for (const key of ROUTE_KEYS) {
        expect(parseAppRoute(`#/${key}`)).to.equal(key);
        expect(parseAppRoute(routeHash(key))).to.equal(key);
      }
    });

    it('takes a trailing slash and a query after the page', () => {
      expect(parseAppRoute('#/devices/')).to.equal('devices');
      expect(parseAppRoute('#/devices?org=acme')).to.equal('devices');
    });

    it('opens a page that was folded into another on the page that took it over', () => {
      expect(parseAppRoute('#/recordings')).to.equal('sessions');
      expect(parseAppRoute('#/settings')).to.equal('account');
    });

    it('names no page for an empty hash, an unknown name or a path two levels deep', () => {
      for (const hash of [
        '',
        '#',
        '#/',
        '#/nope',
        '#/Devices',
        '#/devices/a/b',
        'devices',
        '#devices',
      ]) {
        expect(parseAppRoute(hash), hash).to.equal(null);
      }
      expect(parseAppRoute(null)).to.equal(null);
      expect(parseAppRoute(undefined)).to.equal(null);
    });

    it('never names a page from Object.prototype', () => {
      for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
        expect(parseAppRoute(`#/${name}`), name).to.equal(null);
        expect(routeKey(name), name).to.equal(null);
      }
    });

    it('leaves every hash route that is not a page to its own reader', () => {
      const others = [
        '#/wall',
        '#/watch/xst1.abc.def',
        '#/oauth/consent/123e4567-e89b-12d3-a456-426614174000',
        '#/invite/tok_123',
        '#/reset/tok_123',
        '#/sso-denied?reason=no_role',
        '#/sso-test?role=engineer&claims=a,b',
      ];
      for (const hash of others) expect(parseAppRoute(hash), hash).to.equal(null);
      // And the other readers still claim them, so nothing is left unread.
      expect(parseWatchRoute(others[1])).to.equal('xst1.abc.def');
      expect(parseConsentRoute(others[2])).to.not.equal(null);
      expect(parseLinkRoute(others[3])).to.deep.equal({ kind: 'invite', token: 'tok_123' });
      expect(parseSsoRoute(others[5])?.kind).to.equal('denied');
    });
  });

  describe('initialRoute', () => {
    it('opens on the address bar page before the remembered one', () => {
      expect(initialRoute('#/nodes', 'devices')).to.equal('nodes');
    });

    it('falls back to the remembered page, renamed pages included, then Overview', () => {
      expect(initialRoute('', 'devices')).to.equal('devices');
      expect(initialRoute('#/wall', 'apps')).to.equal('apps');
      expect(initialRoute('', 'recordings')).to.equal('sessions');
      expect(initialRoute('#/nope', 'gone')).to.equal('overview');
      expect(initialRoute(undefined, null)).to.equal('overview');
    });
  });

  describe('mayWriteRoute', () => {
    it('writes the page over an empty hash, another page or a hash that names nothing', () => {
      for (const hash of ['', '#', '#/', '#/devices', '#/settings', '#/nope', '#/wallpaper']) {
        expect(mayWriteRoute(hash), hash).to.equal(true);
      }
    });

    it('never writes over a hash route that is not a page', () => {
      const others = [
        '#/wall',
        '#/watch/xst1.a.b',
        '#/oauth/consent/123e4567-e89b-12d3-a456-426614174000',
        '#/invite/t',
        '#/reset/t',
        '#/sso-denied?reason=no_role',
        '#/sso-test?role=x',
      ];
      for (const hash of others) {
        expect(mayWriteRoute(hash), hash).to.equal(false);
      }
    });
  });

  describe('pageHash', () => {
    it('is the page alone when the hash carries no organisation', () => {
      expect(pageHash('devices', '')).to.equal('#/devices');
      expect(pageHash('devices', '#/nodes')).to.equal('#/devices');
      expect(pageHash('devices', '#/nodes?view=grid')).to.equal('#/devices');
    });

    it('keeps the organisation a sign-in link carried, and only that', () => {
      expect(pageHash('overview', '#/?org=acme')).to.equal('#/overview?org=acme');
      expect(pageHash('apps', '#/devices?x=1&org=acme-2&y=2')).to.equal('#/apps?org=acme-2');
      expect(parseAppRoute(pageHash('apps', '#/?org=acme'))).to.equal('apps');
    });
  });

  describe('rememberLinkedPage', () => {
    const store = () => {
      const saved: Record<string, string> = {};
      return { saved, setItem: (k: string, v: string) => void (saved[k] = v) };
    };

    it('remembers the page a link named, so a sign-in that comes back bare opens on it', () => {
      const s = store();
      rememberLinkedPage('#/nodes', s);
      expect(s.saved).to.deep.equal({ 'xenon.route': 'nodes' });
      expect(initialRoute('', s.saved['xenon.route'])).to.equal('nodes');
    });

    it('leaves the remembered page alone when the link named none', () => {
      for (const hash of ['', '#/wall', '#/nope', '#/?org=acme']) {
        const s = store();
        rememberLinkedPage(hash, s);
        expect(s.saved, hash).to.deep.equal({});
      }
    });

    it('does not throw when storage refuses', () => {
      expect(() =>
        rememberLinkedPage('#/nodes', {
          setItem: () => {
            throw new Error('quota');
          },
        }),
      ).to.not.throw();
    });
  });

  describe('parseAppLocation', () => {
    const id = '6f1c2b8e-4c1a-4a52-9d0e-3b5f7a2c9e10';

    it('reads a device or a session the hash opens', () => {
      expect(parseAppLocation(`#/devices/${id}`)).to.deep.equal({ route: 'devices', item: id });
      expect(parseAppLocation(`#/sessions/${id}`)).to.deep.equal({ route: 'sessions', item: id });
      expect(parseAppLocation(`#/sessions/${id}/?org=acme`)).to.deep.equal({
        route: 'sessions',
        item: id,
      });
    });

    it('opens the page alone for a page with no items, or an id that cannot be one', () => {
      expect(parseAppLocation('#/devices')).to.deep.equal({ route: 'devices', item: null });
      expect(parseAppLocation('#/devices/')).to.deep.equal({ route: 'devices', item: null });
      expect(parseAppLocation('#/nodes/abc')).to.deep.equal({ route: 'nodes', item: null });
      for (const bad of ['%2F..', 'a%20b', 'x'.repeat(129), '<script>']) {
        expect(parseAppLocation(`#/devices/${bad}`), bad).to.deep.equal({
          route: 'devices',
          item: null,
        });
      }
    });

    it('never reads an item from a hash route another reader owns', () => {
      expect(parseAppLocation('#/watch/xst1.abc.def')).to.equal(null);
      expect(parseAppLocation('#/invite/tok_123')).to.equal(null);
      expect(parseAppLocation('#/reset/tok_123')).to.equal(null);
    });

    it('round-trips through pageHash, keeping the organisation', () => {
      expect(pageHash('devices', '', id)).to.equal(`#/devices/${id}`);
      expect(pageHash('sessions', '#/?org=acme', id)).to.equal(`#/sessions/${id}?org=acme`);
      expect(parseAppLocation(pageHash('sessions', '#/?org=acme', id))).to.deep.equal({
        route: 'sessions',
        item: id,
      });
    });

    it('writes no item for a page without items or an id that cannot be one', () => {
      expect(pageHash('nodes', '', id)).to.equal('#/nodes');
      expect(pageHash('devices', '', 'a/b')).to.equal('#/devices');
      expect(pageHash('devices', '', null)).to.equal('#/devices');
    });
  });

  describe('a build in the address (#/builds?name=)', () => {
    const name = 'acceptance 28f6cc7 / android & iOS #12?';

    it('reads a build by its name in the query, whatever text it is', () => {
      expect(parseAppLocation('#/builds?name=nightly-42')).to.deep.equal({
        route: 'builds',
        item: 'nightly-42',
      });
      expect(parseAppLocation(`#/builds?name=${encodeURIComponent(name)}`)?.item).to.equal(name);
      expect(parseAppLocation('#/builds?org=acme&name=nightly-42')?.item).to.equal('nightly-42');
    });

    it('opens the list for no name, an empty or over-long one, or a name in the path', () => {
      for (const hash of [
        '#/builds',
        '#/builds?name=',
        '#/builds?org=acme',
        `#/builds?name=${'a'.repeat(201)}`,
        '#/builds/nightly-42',
        '#/builds/nightly-42?name=other',
      ]) {
        expect(parseAppLocation(hash), hash).to.deep.equal({ route: 'builds', item: null });
      }
    });

    it('never reads a name as an item of another page', () => {
      expect(parseAppLocation('#/sessions?name=nightly-42')?.item).to.equal(null);
      expect(pageHash('sessions', '', 'has space')).to.equal('#/sessions');
    });

    it('round-trips through pageHash, keeping the organisation', () => {
      const hash = pageHash('builds', '#/devices?org=acme', name);
      expect(hash).to.equal(`#/builds?name=${encodeURIComponent(name)}&org=acme`);
      expect(parseAppLocation(hash)).to.deep.equal({ route: 'builds', item: name });
      expect(pageHash('builds', hash, null)).to.equal('#/builds?org=acme');
      expect(pageHash('builds', '', 'a'.repeat(201))).to.equal('#/builds');
    });

    it('is kept through a sign-in that leaves the page', () => {
      const m = new Map<string, string>();
      const tab = {
        setItem: (k: string, v: string) => void m.set(k, v),
        getItem: (k: string) => m.get(k) ?? null,
      };
      rememberLinkedPage(`#/builds?name=${encodeURIComponent(name)}`, tab, tab);
      expect(keptLinkedPage('builds', tab)?.item ?? null).to.equal(name);
      expect(keptLinkedPage('sessions', tab)?.item ?? null).to.equal(null);
    });
  });

  describe("a build's comparison in the address (&tab=insights)", () => {
    const name = 'nightly 43 / android & iOS';
    const baseline = 'nightly 42 &change=added?#';
    const at = (insights: InsightsPlace) => pageHash('builds', '', name, insights);
    const q = (s: string) => encodeURIComponent(s);

    it('writes the comparison in one order and reads the same one back', () => {
      const places: InsightsPlace[] = [
        { baseline: null, change: null },
        { baseline, change: null },
        { baseline, change: 'new_failure' },
      ];
      for (const insights of places) {
        const hash = pageHash('builds', '#/?org=acme', name, insights);
        expect(parseAppLocation(hash)).to.deep.equal({ route: 'builds', item: name, insights });
        expect(pageHash('builds', hash, name, parseAppLocation(hash)!.insights)).to.equal(hash);
      }
      expect(pageHash('builds', '#/?org=acme', name, places[2])).to.equal(
        `#/builds?name=${q(name)}&tab=insights&baseline=${q(baseline)}&change=new_failure&org=acme`,
      );
    });

    it('drops a baseline that is the build itself or too long, and a change nobody knows', () => {
      const none = { baseline: null, change: null };
      const read = (rest: string) =>
        parseAppLocation(`#/builds?name=${q(name)}&tab=insights${rest}`)?.insights;
      expect(read(`&baseline=${q(name)}&change=added`)).to.deep.equal(none);
      expect(read(`&baseline=${'a'.repeat(201)}`)).to.deep.equal(none);
      expect(read('&change=added')).to.deep.equal(none);
      expect(read(`&baseline=${q(baseline)}&change=toString`)).to.deep.equal({
        baseline,
        change: null,
      });
    });

    it("is only a build's, and only on its own tab", () => {
      expect(parseAppLocation(`#/builds?tab=insights&baseline=x`)).to.deep.equal({
        route: 'builds',
        item: null,
      });
      expect(parseAppLocation(`#/builds?name=a&tab=tests&baseline=x`)).to.deep.equal({
        route: 'builds',
        item: 'a',
      });
      expect(pageHash('builds', at({ baseline, change: null }), 'other')).to.equal(
        '#/builds?name=other',
      );
      expect(pageHash('sessions', '', 'abc', { baseline, change: null })).to.equal(
        '#/sessions/abc',
      );
    });

    it('is kept through a sign-in that leaves the page', () => {
      const m = new Map<string, string>();
      const tab = {
        setItem: (k: string, v: string) => void m.set(k, v),
        getItem: (k: string) => m.get(k) ?? null,
      };
      const insights: InsightsPlace = { baseline, change: 'recovered' };
      rememberLinkedPage(at(insights), tab, tab);
      expect(keptLinkedPage('builds', tab)).to.deep.equal({
        route: 'builds',
        item: name,
        insights,
      });
    });
  });

  describe('an item kept through a sign-in that leaves the page', () => {
    const id = '6f1c2b8e-4c1a-4a52-9d0e-3b5f7a2c9e10';
    const memory = () => {
      const m = new Map<string, string>();
      return {
        m,
        setItem: (k: string, v: string) => void m.set(k, v),
        getItem: (k: string) => m.get(k) ?? null,
        removeItem: (k: string) => void m.delete(k),
      };
    };

    it('remembers the page in the browser and the item in this tab until it is forgotten', () => {
      const local = memory();
      const tab = memory();
      rememberLinkedPage(`#/sessions/${id}`, local, tab);
      expect(local.m.get('xenon.route')).to.equal('sessions');
      // Read twice, as a React initializer may be, and still there.
      expect(keptLinkedPage('sessions', tab)?.item ?? null).to.equal(id);
      expect(keptLinkedPage('sessions', tab)?.item ?? null).to.equal(id);
      forgetLinkedItem(tab);
      expect(keptLinkedPage('sessions', tab)?.item ?? null).to.equal(null);
    });

    it('opens no item that belongs to another page', () => {
      const tab = memory();
      rememberLinkedPage(`#/devices/${id}`, memory(), tab);
      expect(keptLinkedPage('sessions', tab)?.item ?? null).to.equal(null);
      expect(keptLinkedPage('devices', tab)?.item ?? null).to.equal(id);
    });

    it('keeps no item for a link to a page alone, and copes with no tab storage', () => {
      const tab = memory();
      rememberLinkedPage('#/devices', memory(), tab);
      expect(tab.m.size).to.equal(0);
      expect(() => rememberLinkedPage(`#/devices/${id}`, memory(), null)).to.not.throw();
      expect(keptLinkedPage('devices', null)?.item ?? null).to.equal(null);
      expect(() => forgetLinkedItem(null)).to.not.throw();
    });
  });
});
