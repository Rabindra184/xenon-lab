/**
 * The dashboard's pages in the address bar: `#/devices`, `#/sessions`, ... so a page can be linked,
 * bookmarked and reloaded, and the browser's back and forward move between pages. The hash is the
 * page; `xenon.route` in localStorage only remembers the last one for a bare `/xenon/`.
 *
 * A page may name the one thing it has open: a device or a session by its id in the path
 * (`#/devices/<id>`), a build by its name in the query (`#/builds?name=<name>`, as the API takes
 * it: a build's name is any text, so it is never a path). A build's comparison with another is in
 * the query too (`&tab=insights&baseline=<name>&change=new_failure`).
 *
 * Other hash routes are not pages and are left alone: `#/wall`, `#/watch/<token>`,
 * `#/oauth/consent/<id>`, `#/invite/<token>`, `#/reset/<token>`, `#/sso-denied` and `#/sso-test`.
 * Nothing secret ever goes in a page's hash.
 */

import { changeKey } from './testInsightsModel';
import type { Change } from './testInsightsModel';

export const ROUTE_KEYS = [
  'overview',
  'lab',
  'sessions',
  'builds',
  'healing',
  'devices',
  'remote',
  'live',
  'nodes',
  'reservations',
  'tunnels',
  'apps',
  'webhooks',
  'ai',
  'sso',
  'retention',
  'account',
  'organization',
  'audit',
] as const;

export type RouteKey = (typeof ROUTE_KEYS)[number];

const KEYS: ReadonlySet<string> = new Set(ROUTE_KEYS);

// Pages that were folded into others: Runs into Sessions (its recordings are a filter there),
// Settings into Account.
const RENAMED: Readonly<Record<string, RouteKey>> = {
  recordings: 'sessions',
  settings: 'account',
};

/** A stored or linked page name as a page, or null when it names none. */
export function routeKey(name: string | null | undefined): RouteKey | null {
  if (!name) return null;
  const key = Object.prototype.hasOwnProperty.call(RENAMED, name) ? RENAMED[name] : name;
  return KEYS.has(key) ? (key as RouteKey) : null;
}

// Pages whose hash may name one item: a device's drawer (`Device.id`) and a session's evidence
// panel (its id). Ids are uuids or WebDriver session ids; anything else names no item.
const ITEM_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>(['devices', 'sessions']);
const ITEM = /^[A-Za-z0-9_.-]{1,128}$/;

// A build is named in the query. The Hub reads a build by a name of at most this (`MAX_TEXT` in
// v1-build.router.ts); a longer one opens the page alone.
const BUILD_NAME_MAX = 200;

/** A build's name from a hash's query, or null when it names none this dashboard can open. */
function buildNameOf(query: string | undefined): string | null {
  if (!query) return null;
  return buildName(new URLSearchParams(query).get('name'));
}

const buildName = (name: string | null): string | null =>
  name && name.length <= BUILD_NAME_MAX ? name : null;

/**
 * A build's Insights tab: the build it is compared with, and the change its list is cut to. The
 * other tabs are not in the address: which one a build opens on depends on what it holds.
 */
export interface InsightsPlace {
  baseline: string | null;
  change: Change | null;
}

/** The comparison a build's hash names, or null when it names none. */
function insightsOf(query: string, name: string): InsightsPlace | null {
  const params = new URLSearchParams(query);
  if (params.get('tab') !== 'insights') return null;
  const baseline = buildName(params.get('baseline'));
  // A build is never its own baseline, and without one there is nothing to filter.
  if (!baseline || baseline === name) return { baseline: null, change: null };
  return { baseline, change: changeKey(params.get('change')) };
}

export interface AppLocation {
  route: RouteKey;
  /** The one device, session (its id) or build (its name) the hash opens, or null. */
  item: string | null;
  /** The build's comparison, only when the hash names one. */
  insights?: InsightsPlace;
}

/**
 * The page and item a hash names (`#/devices`, `#/devices/<id>`, either with a trailing slash or a
 * query), or null for anything that is not a page: an empty hash, the other hash routes, or a name
 * no page has. A part after a page that has no items, or an id that cannot be one, opens the page
 * alone.
 */
export function parseAppLocation(hash: string | null | undefined): AppLocation | null {
  const m = /^#\/([a-z]+)(?:\/([^/?#]*))?\/?(?:\?(.*))?$/.exec(hash ?? '');
  const route = m ? routeKey(m[1]) : null;
  if (!route) return null;
  if (route === 'builds') {
    const name = m![2] ? null : buildNameOf(m![3]);
    const insights = name ? insightsOf(m![3], name) : null;
    return { route, item: name, ...(insights && { insights }) };
  }
  const item = m![2] && ITEM_ROUTES.has(route) && ITEM.test(m![2]) ? m![2] : null;
  return { route, item };
}

/** The page a hash names, or null; see parseAppLocation. */
export function parseAppRoute(hash: string | null | undefined): RouteKey | null {
  return parseAppLocation(hash)?.route ?? null;
}

/** The hash for a page. */
export function routeHash(route: RouteKey): string {
  return `#/${route}`;
}

/** The page to open on: the address bar's first, then the last one this browser showed. */
export function initialRoute(hash: string | null | undefined, saved: string | null): RouteKey {
  return parseAppRoute(hash) ?? routeKey(saved) ?? 'overview';
}

// The hash routes other readers own (`auth.ts`, `ssoModel.ts`, the wall view in `App.tsx`).
const NOT_A_PAGE = /^#\/(?:wall|watch|oauth|invite|reset|sso-denied|sso-test)(?:[/?]|$)/;

/**
 * Whether the dashboard may write its page into the address bar: over anything but a hash route
 * another reader owns (the wall view keeps its own). A hash that names nothing is replaced.
 */
export function mayWriteRoute(hash: string | null | undefined): boolean {
  return !NOT_A_PAGE.test(hash ?? '');
}

/**
 * The hash to write for a page (the item it has open, and a build's comparison) over the current
 * one, keeping an organisation a sign-in link carried in it (`#/?org=acme`, read by `orgSlugFrom`), so a later sign-in in this tab still asks
 * about that organisation.
 */
export function pageHash(
  route: RouteKey,
  current: string | null | undefined,
  item: string | null = null,
  insights: InsightsPlace | null = null,
): string {
  const path =
    item && ITEM_ROUTES.has(route) && ITEM.test(item)
      ? `${routeHash(route)}/${item}`
      : routeHash(route);
  const query: string[] = [];
  if (route === 'builds' && item && item.length <= BUILD_NAME_MAX) {
    query.push(`name=${encodeURIComponent(item)}`);
    if (insights) {
      query.push('tab=insights');
      if (insights.baseline) query.push(`baseline=${encodeURIComponent(insights.baseline)}`);
      if (insights.baseline && insights.change) query.push(`change=${insights.change}`);
    }
  }
  const org = /[?&]org=([^&]+)/.exec(current ?? '');
  if (org) query.push(`org=${org[1]}`);
  return query.length ? `${path}?${query.join('&')}` : path;
}

type StoreWrite = { setItem(key: string, value: string): void };
type StoreTake = { getItem(key: string): string | null; removeItem(key: string): void };

// Per tab (sessionStorage): the device or session a link had open when a sign-in left the page.
const LINKED_ITEM = 'xenon.linkedItem';

/**
 * Before a sign-in that leaves the page (Microsoft or another OpenID provider comes back to a bare
 * `/xenon/`), the page a link named becomes the remembered one, so the dashboard opens on it; the
 * device or session it had open is kept for this tab only.
 */
export function rememberLinkedPage(
  hash: string | null | undefined,
  store: StoreWrite,
  tab?: StoreWrite | null,
) {
  const linked = parseAppLocation(hash);
  if (!linked) return;
  try {
    store.setItem('xenon.route', linked.route);
    // Kept as the page's own hash without its `#/`, so a build's name reads back as one too.
    if (linked.item) {
      const kept = pageHash(linked.route, null, linked.item, linked.insights);
      tab?.setItem(LINKED_ITEM, kept.slice(2));
    }
  } catch {
    /* storage off: the dashboard opens on its default page */
  }
}

/**
 * The item a sign-in kept for this tab (and a build's comparison), if it belongs to the page the
 * dashboard opens on. Only reads: forgetLinkedItem drops it once the dashboard has opened (a React initializer may run
 * twice).
 */
export function keptLinkedPage(
  route: RouteKey,
  tab: Pick<StoreTake, 'getItem'> | null,
): AppLocation | null {
  try {
    const kept = tab?.getItem(LINKED_ITEM) ?? null;
    const at = kept === null ? null : parseAppLocation(`#/${kept}`);
    return at?.route === route && at.item ? at : null;
  } catch {
    return null;
  }
}

/** Drops the item a sign-in kept for this tab, used or not. */
export function forgetLinkedItem(tab: Pick<StoreTake, 'removeItem'> | null): void {
  try {
    tab?.removeItem(LINKED_ITEM);
  } catch {
    /* nothing kept */
  }
}
