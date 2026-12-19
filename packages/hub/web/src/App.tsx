import { useCallback, useState, useEffect, useRef } from 'react';
import { AccountMenu, Sidebar, Topbar, TweaksPanel } from './shell';
import { OverviewScreen } from './screens/Overview';
import { SessionsPage, BuildsPage } from './screens/History';
import { NodesScreen } from './screens/Nodes';
import { DevicesScreen } from './screens/Devices';
import { WebhooksScreen } from './screens/Webhooks';
import { AiSettingsScreen } from './screens/AiSettings';
import { RetentionScreen } from './screens/Retention';
import { SsoSettingsScreen } from './screens/SsoSettings';
import { ReservationsScreen } from './screens/Reservations';
import { TunnelsScreen } from './screens/Tunnels';
import { AppsScreen } from './screens/Apps';
import { RemoteControlScreen } from './screens/RemoteControl';
import { AccountScreen } from './screens/Account';
import { OrganizationScreen } from './screens/Organization';
import { AuditScreen } from './screens/Audit';
import { SelectorHealthScreen } from './screens/SelectorHealth';
import { LabScreen } from './screens/Lab';
import { WallScreen } from './screens/Wall';
import { LiveGridScreen } from './screens/LiveGrid';
import { useMe } from './LoginGate';
import { useLabHealth, useSidebarCounts } from './api';
import { CommandPalette } from './CommandPalette';
import { Toaster } from './toast';
import type { DashboardBuild, Density, V1Session } from './types';
import {
  initialRoute,
  mayWriteRoute,
  pageHash,
  parseAppLocation,
  keptLinkedPage,
  forgetLinkedItem,
  type InsightsPlace,
  type RouteKey,
} from './routing';
import { tabStore } from './consentReturn';

/** What a page has open: the item its address names and, for a build, its comparison. */
interface OpenItem {
  item: string | null;
  insights: InsightsPlace | null;
}

interface Tweaks {
  density: Density;
  sidebarCollapsed: boolean;
}

const TWEAK_DEFAULTS: Tweaks = {
  density: 'balanced',
  sidebarCollapsed: false,
};

const BREADCRUMBS: Record<RouteKey, [string, string]> = {
  overview: ['Xenon', 'Overview'],
  lab: ['Xenon', 'Lab'],
  sessions: ['Xenon', 'Sessions'],
  builds: ['Xenon', 'Builds'],
  healing: ['Xenon', 'Selector health'],
  devices: ['Xenon', 'Devices'],
  remote: ['Xenon', 'Remote control'],
  live: ['Xenon', 'Live devices'],
  nodes: ['Xenon', 'Nodes'],
  reservations: ['Xenon', 'Reservations'],
  tunnels: ['Xenon', 'Tunnels'],
  apps: ['Xenon', 'Apps'],
  webhooks: ['Xenon', 'Webhooks'],
  ai: ['Xenon', 'AI settings'],
  sso: ['Xenon', 'Single sign-on'],
  retention: ['Xenon', 'Data retention'],
  account: ['Xenon', 'Account'],
  organization: ['Xenon', 'Organisation'],
  audit: ['Xenon', 'Audit log'],
};

export function App() {
  const { can } = useMe();
  // The page is the address bar's hash (`#/devices`), else the last one this browser showed.
  const [route, setRoute] = useState<RouteKey>(() =>
    initialRoute(window.location.hash, localStorage.getItem('xenon.route')),
  );
  const routeRef = useRef(route);
  routeRef.current = route;
  // The one device, session or build the page has open (`#/devices/<id>`, `#/sessions/<id>`,
  // `#/builds?name=<name>`), or null.
  // A build may also have its comparison open (`&tab=insights&baseline=<name>`): it belongs to that
  // build, so the two are one state and opening anything else drops it.
  const [opened, setOpened] = useState<OpenItem>(() => {
    const at = parseAppLocation(window.location.hash);
    if (at?.route === route && at.item) return { item: at.item, insights: at.insights ?? null };
    // An item a Microsoft or OpenID sign-in carried for this tab (it came back to a bare /xenon/).
    const kept = at ? null : keptLinkedPage(route, tabStore());
    return { item: kept?.item ?? null, insights: kept?.insights ?? null };
  });
  const { item, insights } = opened;
  const openedRef = useRef(opened);
  openedRef.current = opened;
  const setItem = useCallback((id: string | null) => setOpened({ item: id, insights: null }), []);
  useEffect(() => forgetLinkedItem(tabStore()), []);
  // Set when the next address change replaces its entry instead of adding one (an id that turned
  // out to name nothing the viewer can see).
  const replaceNext = useRef(false);
  const openItem = useCallback((id: string | null, opts?: { replace?: boolean }) => {
    if (opts?.replace) replaceNext.current = true;
    setItem(id);
  }, []);
  /** Moves the open build's comparison; a late answer for a build since left changes nothing. */
  const openInsights = useCallback(
    (build: string, place: InsightsPlace | null, opts?: { replace?: boolean }) => {
      if (routeRef.current !== 'builds' || openedRef.current.item !== build) return;
      if (opts?.replace) replaceNext.current = true;
      setOpened({ item: build, insights: place });
    },
    [],
  );
  const [tweaks, setTweaks] = useState<Tweaks>(() => {
    try {
      const saved = localStorage.getItem('xenon.tweaks');
      if (!saved) return TWEAK_DEFAULTS;
      // Older builds stored a theme (now the operating system's), a mock fleet state and a live
      // switch that only the removed mock session view read. Before version 2 every browser saved
      // the old "Roomy" default without anyone choosing it, so that density is not carried over.
      const { theme: _theme, fleetState: _fleetState, live: _live, v, ...rest } = JSON.parse(saved);
      if (v !== 2) delete rest.density;
      return { ...TWEAK_DEFAULTS, ...rest };
    } catch {
      return TWEAK_DEFAULTS;
    }
  });
  const [tweaksOpen, setTweaksOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Presentation mode: the wall view at `#/wall`, so a lab screen can keep it as a bookmark.
  const [wall, setWall] = useState(() => window.location.hash === '#/wall');
  useEffect(() => {
    const onHash = () => setWall(window.location.hash === '#/wall');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const currentHash = () =>
    pageHash(
      routeRef.current,
      window.location.hash,
      openedRef.current.item,
      openedRef.current.insights,
    );
  const openWall = useCallback(() => {
    window.location.hash = '#/wall';
  }, []);
  const closeWall = useCallback(() => {
    // Back to the page's own hash, without a reload or an extra history entry.
    history.replaceState(
      null,
      '',
      window.location.pathname + window.location.search + currentHash(),
    );
    setWall(false);
  }, []);
  // The navigation drawer below 1024px.
  const [navOpen, setNavOpen] = useState(false);
  const closeNav = useCallback(() => setNavOpen(false), []);
  const counts = useSidebarCounts(undefined, can('webhooks:manage'));
  // The top bar's running and waiting sessions: the lab health the bell reads too.
  const { health } = useLabHealth();

  // ⌘K / Ctrl-K opens the palette; "/" moves to the page's search field, unless the user is
  // typing or a dialog is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
        return;
      }
      // A key a screen already handled (a device canvas sending it on) is not a shortcut.
      if (e.key !== '/' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const at = e.target as HTMLElement | null;
      if (at?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      // The first one on screen: a panel's other tabs stay in the page, hidden.
      const search = [
        ...document.querySelectorAll<HTMLInputElement>(
          'main input[placeholder^="Search" i], main input[placeholder^="Filter" i]',
        ),
      ].find((input) => input.getClientRects().length > 0);
      if (search) {
        e.preventDefault();
        search.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    localStorage.setItem('xenon.route', route);
  }, [route]);
  // The tab's title names the page, so history entries and bookmarks tell pages apart.
  const buildName = route === 'builds' ? item : null;
  useEffect(() => {
    const page = wall ? 'Wall view' : (buildName ?? BREADCRUMBS[route][1]);
    document.title = `${page} · Xenon Lab`;
  }, [route, wall, buildName]);
  // The page goes into the address bar: each move is a history entry, and opening the dashboard
  // replaces the entry it opened on. A hash route that is not a page (the wall view) is left alone.
  const written = useRef(false);
  useEffect(() => {
    const first = !written.current;
    written.current = true;
    const { hash, pathname, search } = window.location;
    const replace = replaceNext.current;
    replaceNext.current = false;
    const target = pageHash(route, hash, item, insights);
    if (hash === target || !mayWriteRoute(hash)) return;
    const url = pathname + search + target;
    if (first || replace) history.replaceState(null, '', url);
    else history.pushState(null, '', url);
  }, [route, item, insights]);
  // Back, forward, a typed or followed link: the hash names the page. pushState fires neither event,
  // so a page the dashboard wrote is not read back.
  useEffect(() => {
    const onUrl = () => {
      const { hash, pathname, search } = window.location;
      const next = parseAppLocation(hash);
      if (!next) {
        // A hash that names nothing shows the page it was on; the wall view's is its own.
        if (mayWriteRoute(hash)) {
          history.replaceState(null, '', pathname + search + currentHash());
        }
        return;
      }
      // A link written another way (a build's name unencoded, `org` before `name`) is put right
      // in the entry it made, not in a second one that Back would land on.
      const target = pageHash(next.route, hash, next.item, next.insights);
      if (target === currentHash()) {
        if (target !== hash) history.replaceState(null, '', pathname + search + target);
        return;
      }
      if (target !== hash) replaceNext.current = true;
      if (next.route !== routeRef.current) setRoute(next.route);
      setOpened({ item: next.item, insights: next.insights ?? null });
    };
    window.addEventListener('popstate', onUrl);
    window.addEventListener('hashchange', onUrl);
    return () => {
      window.removeEventListener('popstate', onUrl);
      window.removeEventListener('hashchange', onUrl);
    };
  }, []);
  useEffect(() => {
    localStorage.setItem('xenon.tweaks', JSON.stringify({ ...tweaks, v: 2 }));
  }, [tweaks]);

  // An open build is the last crumb, and "Builds" before it leads back to the list.
  const breadcrumbs: readonly string[] = buildName
    ? [...BREADCRUMBS.builds, buildName]
    : BREADCRUMBS[route];

  const goTo = (r: RouteKey) => {
    setItem(null);
    setRoute(r);
  };

  const openBuildByName = (name: string) => {
    setItem(name);
    setRoute('builds');
  };
  // A device picked in the palette opens on Remote control; the key remounts the screen so it
  // reads the choice even when it is already showing.
  const [remoteKey, setRemoteKey] = useState(0);
  const openDevice = (udid: string) => {
    try {
      localStorage.setItem('xenon.remote.udid', udid);
    } catch {
      /* the screen then opens on its last device */
    }
    setRemoteKey((k) => k + 1);
    goTo('remote');
  };
  // The live inspector attached to a running test, read only (ADR-0042, amended 2026-11-29):
  // Remote control opens on the test's device and attaches to its session.
  const [attach, setAttach] = useState<{ sessionId: string; udid: string } | null>(null);
  const inspectSession = (s: V1Session) => {
    try {
      localStorage.setItem('xenon.remote.udid', s.udid);
    } catch {
      /* the screen is told the device directly */
    }
    setAttach({ sessionId: s.id, udid: s.udid });
    setRemoteKey((k) => k + 1);
    goTo('remote');
  };
  // A v1 build is known by its name.
  const openBuild = (b: DashboardBuild) => openBuildByName(b.name);

  const screen = (
    {
      overview: <OverviewScreen onNav={(k) => goTo(k as RouteKey)} onOpenBuild={openBuild} />,
      lab: <LabScreen />,
      sessions: (
        <SessionsPage
          onOpenBuild={openBuildByName}
          onInspect={inspectSession}
          openSession={item}
          onOpenSession={openItem}
        />
      ),
      builds: (
        <BuildsPage
          open={item}
          onOpenChange={openItem}
          insights={insights}
          onInsightsChange={openInsights}
        />
      ),
      healing: <SelectorHealthScreen />,
      devices: <DevicesScreen onOpenDevice={openDevice} openId={item} onOpenChange={openItem} />,
      remote: (
        <RemoteControlScreen key={remoteKey} attach={attach} onAttachUsed={() => setAttach(null)} />
      ),
      live: <LiveGridScreen onOpenDevice={openDevice} />,
      nodes: <NodesScreen />,
      webhooks: <WebhooksScreen />,
      ai: <AiSettingsScreen />,
      sso: <SsoSettingsScreen />,
      retention: <RetentionScreen />,
      reservations: <ReservationsScreen />,
      tunnels: <TunnelsScreen />,
      apps: <AppsScreen />,
      account: <AccountScreen />,
      organization: <OrganizationScreen />,
      audit: <AuditScreen />,
    } as Record<RouteKey, JSX.Element>
  )[route];

  if (wall) return <WallScreen onExit={closeWall} />;

  return (
    <div
      data-density={tweaks.density}
      data-sidebar={tweaks.sidebarCollapsed ? 'collapsed' : 'expanded'}
      className="h-screen w-full flex bg-canvas text-ink font-sans"
    >
      <Sidebar
        route={route}
        setRoute={(r) => goTo(r as RouteKey)}
        collapsed={tweaks.sidebarCollapsed}
        setCollapsed={(c) => setTweaks({ ...tweaks, sidebarCollapsed: c })}
        counts={counts}
        drawerOpen={navOpen}
        onCloseDrawer={closeNav}
      />
      <main style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <Topbar
          breadcrumbs={breadcrumbs}
          onBreadcrumb={buildName ? () => openItem(null) : undefined}
          onOpenTweaks={() => setTweaksOpen((o) => !o)}
          tweaksAvailable
          onOpenPalette={() => setPaletteOpen(true)}
          active={health?.last24h.running}
          queue={health?.queue.waiting}
          onOpenNav={() => setNavOpen(true)}
          onOpenApi={() => goTo('account')}
          onOpenLab={() => goTo('lab')}
          right={<AccountMenu route={route} onNav={(k) => goTo(k as RouteKey)} />}
        />
        {screen}
      </main>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onJump={(k) => {
          if (k === 'wall') openWall();
          else if (k.startsWith('device:')) openDevice(k.slice('device:'.length));
          else if (k.startsWith('build:')) openBuildByName(k.slice('build:'.length));
          else goTo(k as RouteKey);
        }}
      />
      <Toaster />
      <TweaksPanel
        open={tweaksOpen}
        onClose={() => setTweaksOpen(false)}
        state={tweaks}
        setState={setTweaks}
      />
    </div>
  );
}
