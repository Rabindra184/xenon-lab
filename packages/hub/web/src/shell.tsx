// App shell: sidebar navigation, topbar, routing, tweaks panel.
// Owns the page-level state and renders the selected screen.

import { PRODUCT_NAME, XenonMark } from './brand';
import { useEffect, useRef, useState, Fragment } from 'react';
import type { ComponentType, CSSProperties, ReactNode } from 'react';

import {
  LayoutDashboard,
  Bell,
  Monitor,
  Moon,
  Sun,
  Hammer,
  Smartphone,
  MonitorSmartphone,
  LayoutGrid,
  Server,
  CalendarClock,
  Cable,
  Box,
  Webhook,
  ChevronsLeft,
  Search,
  RefreshCw,
  SlidersHorizontal,
  Code,
  X,
  ChevronDown,
  Check,
  LogOut,
  UserRound,
  Building2,
  ScrollText,
  Stethoscope,
  Activity,
  Menu,
  Sparkles,
  ShieldCheck,
  Archive,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { STATE_COLOR, StatusDot, Btn, Kbd, useFocusTrap } from './primitives';
import { getApiKey, refreshAll, setApiKey, useLabHealth } from './api';
import type { LabAlert } from './api';
import { relTime } from './format';
import { signOut, selectOrganization, useMe } from './LoginGate';
import { useRealtime } from './realtime';
import type { Density } from './types';
import { getTheme, setTheme } from './theme';
import type { Theme } from './theme';

// =============== Route registry ===============
interface IconComponentProps {
  size?: number;
  style?: CSSProperties;
  className?: string;
}

export interface Route {
  key: string;
  label: string;
  icon: LucideIcon | ComponentType<IconComponentProps>;
  group: string;
}

export const ROUTES: readonly Route[] = [
  { key: 'overview', label: 'Overview', icon: LayoutDashboard, group: 'monitor' },
  { key: 'lab', label: 'Lab', icon: Activity, group: 'monitor' },
  { key: 'sessions', label: 'Sessions', icon: Monitor, group: 'monitor' },
  { key: 'builds', label: 'Builds', icon: Hammer, group: 'monitor' },
  { key: 'healing', label: 'Selector health', icon: Stethoscope, group: 'monitor' },
  { key: 'devices', label: 'Devices', icon: Smartphone, group: 'fleet' },
  { key: 'remote', label: 'Remote control', icon: MonitorSmartphone, group: 'fleet' },
  { key: 'live', label: 'Live devices', icon: LayoutGrid, group: 'fleet' },
  { key: 'nodes', label: 'Nodes', icon: Server, group: 'fleet' },
  { key: 'reservations', label: 'Reservations', icon: CalendarClock, group: 'fleet' },
  { key: 'tunnels', label: 'Tunnels', icon: Cable, group: 'fleet' },
  { key: 'apps', label: 'Apps', icon: Box, group: 'assets' },
  // Reached from the account menu, not the sidebar.
  { key: 'account', label: 'Account', icon: UserRound, group: 'admin' },
  { key: 'organization', label: 'Organisation', icon: Building2, group: 'admin' },
  { key: 'webhooks', label: 'Webhooks', icon: Webhook, group: 'admin' },
  { key: 'ai', label: 'AI settings', icon: Sparkles, group: 'admin' },
  { key: 'sso', label: 'Single sign-on', icon: ShieldCheck, group: 'admin' },
  { key: 'retention', label: 'Data retention', icon: Archive, group: 'admin' },
  { key: 'audit', label: 'Audit log', icon: ScrollText, group: 'admin' },
];

/** Sentence-case names of the navigation groups. */
export const GROUP_LABEL: Record<string, string> = {
  monitor: 'Monitor',
  fleet: 'Fleet',
  assets: 'Library',
  admin: 'Organisation',
};

// =============== XENON LOGO ===============
export { XenonMark } from './brand';
export type { XenonMarkProps } from './brand';

// =============== Sidebar ===============
export interface SidebarProps {
  route: string;
  setRoute: (r: string) => void;
  collapsed: boolean;
  setCollapsed: (c: boolean) => void;
  counts: Partial<Record<string, number | null>>;
  /** Below 1024px the navigation is a drawer; these open state and close it. */
  drawerOpen: boolean;
  onCloseDrawer: () => void;
}

const navItem = (active: boolean) =>
  `w-full flex items-center gap-2.5 h-8 px-2.5 rounded-control text-[13px] transition-colors duration-150 ease-out ${
    active
      ? 'bg-nav-2 text-ink font-medium shadow-[inset_2px_0_0_var(--brand)]'
      : 'text-nav-ink hover:text-ink hover:bg-nav-2'
  }`;

/** Routes that need a permission to be worth showing; the Hub refuses them anyway. */
const ROUTE_PERMISSION: Partial<Record<string, string>> = {
  audit: 'audit:read',
  webhooks: 'webhooks:manage',
  ai: 'ai:manage',
  sso: 'sso:manage',
  tunnels: 'network_tunnels:use',
};

/** Whether this person may see a route: the Hub refuses the rest anyway. */
const routeVisible = (r: Route, can: (permission: string) => boolean): boolean => {
  // Organisation is for those who manage members or keys.
  if (r.key === 'organization') return can('members:manage') || can('keys:manage');
  const perm = ROUTE_PERMISSION[r.key];
  return !perm || can(perm);
};

/**
 * Navigation. At 1024px and wider it is a sidebar beside the content (full or icons only);
 * narrower, it is hidden and opens as a drawer over the content from the top bar's menu button.
 */
export const Sidebar = ({
  route,
  setRoute,
  collapsed,
  setCollapsed,
  counts,
  drawerOpen,
  onCloseDrawer,
}: SidebarProps) => {
  const { can } = useMe();
  // The admin group lives in the account menu.
  const visible = ROUTES.filter((r) => r.group !== 'admin' && routeVisible(r, can));
  return (
    <>
      {collapsed ? (
        <aside className="hidden lg:flex w-14 flex-none bg-nav border-r border-nav-line flex-col z-20">
          <button
            onClick={() => setCollapsed(false)}
            className="h-14 flex items-center justify-center border-b border-nav-line text-ink"
            aria-label="Expand sidebar"
          >
            <span className="grid h-7 w-7 place-items-center rounded-control bg-brand text-on-brand">
              <XenonMark size={18} />
            </span>
          </button>
          <nav aria-label="Main" className="flex-1 py-3 px-2 space-y-0.5 overflow-y-auto">
            {visible.map((r) => {
              const Ic = r.icon as LucideIcon;
              const active = r.key === route;
              return (
                <button
                  key={r.key}
                  onClick={() => setRoute(r.key)}
                  title={r.label}
                  aria-label={r.label}
                  aria-current={active ? 'page' : undefined}
                  className={`${navItem(active)} justify-center !px-0`}
                >
                  <Ic size={16} />
                </button>
              );
            })}
          </nav>
          <SidebarFooter collapsed />
        </aside>
      ) : (
        <aside className="hidden lg:flex w-[216px] flex-none bg-nav border-r border-nav-line flex-col z-20">
          <SidebarBrand
            action={
              <button
                onClick={() => setCollapsed(true)}
                className="p-1.5 rounded-control hover:bg-nav-2 transition-colors duration-150 text-nav-muted hover:text-ink"
                aria-label="Collapse sidebar"
              >
                <ChevronsLeft size={16} />
              </button>
            }
          />
          <SidebarNav visible={visible} route={route} setRoute={setRoute} counts={counts} />
          <SidebarFooter collapsed={false} />
        </aside>
      )}
      {drawerOpen && (
        <NavDrawer onClose={onCloseDrawer}>
          <SidebarBrand
            action={
              <button
                onClick={onCloseDrawer}
                className="p-1.5 rounded-control hover:bg-nav-2 transition-colors duration-150 text-nav-muted hover:text-ink"
                aria-label="Close navigation"
              >
                <X size={16} />
              </button>
            }
          />
          <SidebarNav
            visible={visible}
            route={route}
            setRoute={(r) => {
              setRoute(r);
              onCloseDrawer();
            }}
            counts={counts}
          />
          <SidebarFooter collapsed={false} />
        </NavDrawer>
      )}
    </>
  );
};

const SidebarBrand = ({ action }: { action: ReactNode }) => (
  <div className="flex items-center justify-between pl-4 pr-3 h-14 flex-none border-b border-nav-line">
    <div className="flex items-center gap-2.5 text-ink">
      <span className="grid h-7 w-7 place-items-center rounded-control bg-brand text-on-brand">
        <XenonMark size={18} />
      </span>
      <span className="text-[16px] font-semibold tracking-[-0.32px]">{PRODUCT_NAME}</span>
    </div>
    {action}
  </div>
);

interface SidebarNavProps {
  visible: readonly Route[];
  route: string;
  setRoute: (r: string) => void;
  counts: Partial<Record<string, number | null>>;
}

const SidebarNav = ({ visible, route, setRoute, counts }: SidebarNavProps) => (
  <nav aria-label="Main" className="flex-1 py-3 px-2.5 space-y-4 overflow-y-auto">
    {['monitor', 'fleet', 'assets'].map((g) => (
      <div key={g}>
        <div className="px-2.5 mb-1 text-xs leading-4 font-medium text-nav-muted">
          {GROUP_LABEL[g]}
        </div>
        <div className="space-y-0.5">
          {visible
            .filter((r) => r.group === g)
            .map((r) => {
              const Ic = r.icon as LucideIcon;
              const active = r.key === route;
              const n = counts[r.key];
              const showCount = typeof n === 'number' && n > 0;
              return (
                <button
                  key={r.key}
                  onClick={() => setRoute(r.key)}
                  aria-current={active ? 'page' : undefined}
                  className={navItem(active)}
                >
                  <Ic size={16} className={active ? 'text-ink' : 'text-nav-muted'} />
                  <span>{r.label}</span>
                  {showCount && (
                    <span className="ml-auto text-xs text-nav-muted font-normal tabnum">{n}</span>
                  )}
                </button>
              );
            })}
        </div>
      </div>
    ))}
  </nav>
);

/**
 * The navigation as a modal drawer below 1024px. Escape and the backdrop close it; focus moves
 * into it on open and back to the menu button on close. It never shows at desktop width, so a
 * window widened while it is open is not left with two navigations.
 */
const NavDrawer = ({ onClose, children }: { onClose: () => void; children: ReactNode }) => {
  const panel = useRef<HTMLDivElement>(null);
  useFocusTrap(panel);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const nav = panel.current;
    (
      nav?.querySelector<HTMLElement>('nav [aria-current="page"]') ??
      nav?.querySelector<HTMLElement>('nav button')
    )?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    // Close if the window grows past the breakpoint, where the sidebar takes over.
    const wide = window.matchMedia('(min-width: 1024px)');
    const onWide = () => wide.matches && onClose();
    window.addEventListener('keydown', onKey);
    wide.addEventListener('change', onWide);
    return () => {
      window.removeEventListener('keydown', onKey);
      wide.removeEventListener('change', onWide);
      before?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="lg:hidden fixed inset-0 z-50">
      <div
        className="absolute inset-0"
        style={{ background: 'color-mix(in srgb, var(--surface-canvas) 70%, transparent)' }}
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        className="absolute inset-y-0 left-0 w-[280px] max-w-[85vw] bg-nav border-r border-nav-line flex flex-col"
        style={{ boxShadow: 'var(--shadow-menu)' }}
      >
        {children}
      </div>
    </div>
  );
};

const SidebarFooter = ({ collapsed }: { collapsed: boolean }) => {
  const { state } = useRealtime();
  // Refused the stream (no `devices:read`): the Hub is there, live updates are just not for us.
  const tone = state === 'connected' ? 'ok' : state === 'forbidden' ? 'off' : 'error';
  const word =
    state === 'connected'
      ? 'Hub connected'
      : state === 'forbidden'
        ? 'Live updates off'
        : 'Hub offline';
  if (collapsed) {
    return (
      <div className="py-3 border-t border-nav-line flex justify-center" title={word}>
        <StatusDot color={STATE_COLOR[tone]} />
        <span className="sr-only">{word}</span>
      </div>
    );
  }
  return (
    <div className="px-5 py-3.5 border-t border-nav-line flex items-center gap-2 text-xs leading-4 text-nav-ink">
      <StatusDot color={STATE_COLOR[tone]} size={6} />
      {word}
    </div>
  );
};

// =============== Topbar ===============
export interface TopbarProps {
  breadcrumbs?: readonly string[];
  title?: string;
  right?: ReactNode;
  onOpenTweaks: () => void;
  tweaksAvailable: boolean;
  onBreadcrumb?: (index: number) => void;
  onOpenPalette?: () => void;
  /**
   * Running sessions and requests waiting for a device. Left undefined until read, or when the
   * viewer cannot read them, so the top bar never shows a zero it does not know.
   */
  active?: number;
  queue?: number;
  /** Opens where API keys are made (Account); without it the API button is hidden. */
  onOpenApi?: () => void;
  /** Opens the navigation drawer; the button shows below 1024px only. */
  onOpenNav: () => void;
  /** Opens the Lab page, from the bell; without it there is no bell. */
  onOpenLab?: () => void;
}

export const Topbar = ({
  title,
  breadcrumbs,
  right,
  onOpenTweaks,
  tweaksAvailable,
  onBreadcrumb,
  onOpenPalette,
  active,
  queue,
  onOpenApi,
  onOpenNav,
  onOpenLab,
}: TopbarProps) => {
  // The Hub's connection is said once, in the sidebar's footer (SidebarFooter), not here too.
  const showCounts = active !== undefined && queue !== undefined;
  return (
    <header className="h-14 flex-none border-b border-line flex items-center gap-2 md:gap-3 px-2 md:px-6 bg-raised sticky top-0 z-10">
      <Btn
        variant="ghost"
        size="md"
        title="Open navigation"
        onClick={onOpenNav}
        icon={<Menu size={16} />}
        className="lg:hidden flex-none !px-2"
      />
      {/* From 768px the trail takes its own width but may shrink: a long last crumb (a build's
          name) is cut, never pushing the bar's controls off the page. */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-2 text-sm min-w-0 flex-1 md:flex-initial"
      >
        {breadcrumbs ? (
          breadcrumbs.map((c, i) => {
            const last = i === breadcrumbs.length - 1;
            const linkable = !last && !!onBreadcrumb && i > 0;
            // Below 768px only the page itself is named; the trail is in the drawer.
            const narrow = last ? '' : 'hidden md:inline';
            return (
              <Fragment key={i}>
                {i > 0 && (
                  <span className="text-text-faint hidden md:inline" aria-hidden="true">
                    /
                  </span>
                )}
                {linkable ? (
                  <button
                    onClick={() => onBreadcrumb!(i)}
                    className={`text-text-muted hover:text-ink transition-colors ${narrow}`}
                  >
                    {c}
                  </button>
                ) : (
                  <span
                    className={last ? 'text-ink font-medium truncate' : `text-text-muted ${narrow}`}
                    aria-current={last ? 'page' : undefined}
                  >
                    {c}
                  </span>
                )}
              </Fragment>
            );
          })
        ) : (
          <span className="text-ink font-medium truncate">{title}</span>
        )}
      </nav>

      {/* The palette: a search field from 768px, an icon button below. */}
      <div className="hidden md:block ml-auto w-40 xl:w-56 2xl:w-72 flex-none">
        <button
          onClick={onOpenPalette}
          aria-label="Open command palette"
          className="relative w-full h-8 flex items-center pl-9 pr-14 bg-canvas border border-line-control rounded-control text-left text-sm text-text-muted hover:border-line-control-strong transition-colors duration-150 ease-out"
        >
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" />
          {/* The field is 160px below 1280px: the short label fits beside the shortcut. */}
          <span className="truncate whitespace-nowrap xl:hidden">Jump to…</span>
          <span className="hidden truncate whitespace-nowrap xl:inline">Jump to anywhere…</span>
          <span className="absolute right-2 top-1/2 -translate-y-1/2">
            <Kbd>⌘K</Kbd>
          </span>
        </button>
      </div>

      <div className="flex items-center gap-1 md:gap-3 ml-auto md:ml-0 flex-none">
        {showCounts && (
          <>
            <div className="hidden xl:flex items-center gap-4 mr-2 text-sm">
              <Count label="Active" value={active} />
              <Count label="Queue" value={queue} />
            </div>
            <div className="hidden xl:block w-px h-5 bg-line" />
          </>
        )}
        <div className="flex items-center gap-1">
          <Btn
            variant="ghost"
            size="md"
            title="Search"
            onClick={onOpenPalette}
            icon={<Search size={16} />}
            className="md:hidden !px-2"
          />
          <Btn
            variant="ghost"
            size="md"
            title="Refresh"
            onClick={refreshAll}
            icon={<RefreshCw size={16} />}
            className="!px-2 md:!px-3"
          />
          {tweaksAvailable && (
            <Btn
              variant="ghost"
              size="md"
              onClick={onOpenTweaks}
              title="Tweaks"
              ariaLabel="Tweaks"
              icon={<SlidersHorizontal size={16} />}
              className="!px-2 md:!px-3"
            ></Btn>
          )}
          {onOpenApi && (
            <Btn
              variant="ghost"
              size="md"
              icon={<Code size={16} />}
              onClick={onOpenApi}
              title="API keys for scripts and CI"
              ariaLabel="API keys"
              className="hidden md:inline-flex !px-2"
            />
          )}
          {onOpenLab && <NotificationBell onOpenLab={onOpenLab} />}
        </div>
        {right}
      </div>
    </header>
  );
};

function Count({ label, value }: { label: string; value: number }) {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="text-text-muted">{label}</span>
      <span className="text-ink font-medium tabnum" aria-live="polite" aria-atomic="true">
        {value}
      </span>
    </span>
  );
}

// =============== Notification bell ===============
const ALERT_TITLE: Record<string, string> = {
  node_offline: 'Node offline',
  device_offline: 'Device offline',
  queue_stalled: 'Queue stalled',
};

/** The lab's open alerts (docs/adr/0033), polled every 30 s; hidden for anyone who cannot read them. */
const NotificationBell = ({ onOpenLab }: { onOpenLab: () => void }) => {
  const { health, error } = useLabHealth();
  const data = (health?.alerts ?? []) as LabAlert[];
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  // Nothing to show to someone who cannot read the lab's health.
  if (error && !health) return null;
  const alerts = data.filter((a) => a.state === 'open');
  return (
    <div ref={ref} className="relative">
      <Btn
        variant="ghost"
        size="md"
        title={alerts.length ? `${alerts.length} open lab alerts` : 'No open lab alerts'}
        ariaLabel={alerts.length ? `${alerts.length} open lab alerts` : 'Notifications'}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        icon={<Bell size={16} />}
        className="relative !px-2 md:!px-3"
      />
      {alerts.length > 0 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-1.5 top-1.5 h-2 w-2 rounded-full"
          style={{ background: 'var(--state-error)', boxShadow: '0 0 0 2px var(--surface-raised)' }}
        />
      )}
      {open && (
        <div
          role="dialog"
          aria-label="Lab alerts"
          className="absolute right-0 mt-2 w-80 max-w-[calc(100vw-16px)] bg-raised border border-line-menu rounded-card overflow-hidden z-50"
          style={{ boxShadow: 'var(--shadow-menu)' }}
        >
          <div className="flex items-baseline justify-between px-3 py-2.5 border-b border-line">
            <span className="text-sm font-medium text-ink">Lab alerts</span>
            <span className="text-xs text-text-muted">{alerts.length} open</span>
          </div>
          {alerts.length === 0 ? (
            <div className="px-3 py-6 text-sm text-text-muted">
              Every device and Node is reachable.
            </div>
          ) : (
            <ul className="m-0 list-none p-0 max-h-72 overflow-y-auto">
              {alerts.slice(0, 8).map((a) => (
                <li key={a.id} className="px-3 py-2.5 border-b border-line last:border-b-0">
                  <div className="flex items-center gap-2">
                    <StatusDot color="var(--state-error)" size={6} />
                    <span className="text-sm font-medium text-ink">
                      {ALERT_TITLE[a.kind] ?? a.kind}
                    </span>
                    <span className="ml-auto text-xs text-text-muted tabnum">
                      {relTime(Date.parse(a.openedAt))}
                    </span>
                  </div>
                  {a.subjectName && (
                    <div className="mono pl-3.5 text-xs text-text-secondary truncate">
                      {a.subjectName}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="px-3 py-2 border-t border-line">
            <button
              type="button"
              className="text-[13px] font-medium text-ink hover:underline"
              onClick={() => {
                setOpen(false);
                onOpenLab();
              }}
            >
              Open Lab
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

// =============== Tweaks Panel ===============
export interface Tweaks {
  density: Density;
  sidebarCollapsed: boolean;
}

export interface TweaksPanelProps {
  open: boolean;
  onClose: () => void;
  state: Tweaks;
  setState: (t: Tweaks) => void;
}

/**
 * Closes Tweaks on Escape, and only Tweaks: it floats over the page's own side panels, so it takes
 * the key first (capture) and marks it handled, which those panels' useEscapeToClose skip. A
 * component so a panel that returns early can still hold the listener.
 */
const CloseOnEscape = ({ onClose }: { onClose: () => void }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return null;
};

export const TweaksPanel = ({ open, onClose, state, setState }: TweaksPanelProps) => {
  const { mode } = useMe();
  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-label="Tweaks"
      style={{
        position: 'fixed',
        right: 16,
        bottom: 16,
        width: 288,
        maxWidth: 'calc(100vw - 32px)',
        background: 'var(--surface-raised)',
        border: '1px solid var(--line-menu)',
        borderRadius: 12,
        boxShadow: 'var(--shadow-menu)',
        zIndex: 100,
        fontSize: 14,
      }}
    >
      <CloseOnEscape onClose={onClose} />
      <div
        style={{
          padding: '12px 16px',
          borderBottom: '1px solid var(--line)',
          display: 'flex',
          alignItems: 'center',
        }}
      >
        <span style={{ flex: 1, fontWeight: 600, fontSize: 16, letterSpacing: '-0.32px' }}>
          Tweaks
        </span>
        <button
          onClick={onClose}
          aria-label="Close tweaks panel"
          style={{ color: 'var(--text-muted)', display: 'inline-flex' }}
        >
          <X size={16} />
        </button>
      </div>
      <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
        <TweakRow label="Density">
          <SegGroup<Density>
            value={state.density}
            options={[
              ['compact', 'Dense'],
              ['balanced', 'Med'],
              ['comfortable', 'Roomy'],
            ]}
            onChange={(v) => setState({ ...state, density: v })}
          />
        </TweakRow>
        <TweakRow label="Sidebar (1024px and wider)">
          <SegGroup<'expanded' | 'collapsed'>
            value={state.sidebarCollapsed ? 'collapsed' : 'expanded'}
            options={[
              ['expanded', 'Open'],
              ['collapsed', 'Icon'],
            ]}
            onChange={(v) => setState({ ...state, sidebarCollapsed: v === 'collapsed' })}
          />
        </TweakRow>
        {mode === 'key' && (
          // Only under key sign-in: a cookie session keeps no secret in this browser.
          <TweakRow label="API key">
            <ApiKeyField />
          </TweakRow>
        )}
      </div>
    </div>
  );
};

const ApiKeyField = () => {
  const [val, setVal] = useState<string>(() => getApiKey() ?? '');
  const save = () => {
    setApiKey(val || null);
    window.location.reload(); // the transport and the live events pick the key up on load
  };
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <input
        type="password"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        placeholder="X-Xenon-API-Key"
        style={{
          flex: 1,
          minWidth: 0,
          height: 32,
          padding: '0 10px',
          background: 'var(--surface-raised)',
          border: '1px solid var(--line)',
          borderRadius: 6,
          color: 'var(--text-primary)',
          fontSize: 13,
          fontFamily: 'var(--font-mono)',
        }}
      />
      <Btn variant="secondary" size="sm" onClick={save}>
        Save
      </Btn>
    </div>
  );
};

interface TweakRowProps {
  label: string;
  children: ReactNode;
}

const TweakRow = ({ label, children }: TweakRowProps) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    <span style={{ color: 'var(--text-muted)', fontSize: 12, lineHeight: '16px', fontWeight: 500 }}>
      {label}
    </span>
    <div>{children}</div>
  </div>
);

interface SegGroupProps<T extends string> {
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (v: T) => void;
}

const SegGroup = <T extends string>({ value, options, onChange }: SegGroupProps<T>) => (
  <div
    style={{
      display: 'inline-flex',
      background: 'var(--surface-inset)',
      border: '1px solid var(--line)',
      borderRadius: 6,
      padding: 2,
    }}
  >
    {options.map(([k, l]) => (
      <button
        key={k}
        onClick={() => onChange(k)}
        aria-pressed={value === k}
        style={{
          padding: '2px 10px',
          fontSize: 13,
          fontWeight: 500,
          color: value === k ? 'var(--text-primary)' : 'var(--text-muted)',
          background: value === k ? 'var(--surface-raised)' : 'transparent',
          boxShadow: value === k ? '0 0 0 1px var(--line-control)' : 'none',
          borderRadius: 4,
        }}
      >
        {l}
      </button>
    ))}
  </div>
);

// =============== Account menu ===============
const ROLE_LABEL: Record<string, string> = {
  org_admin: 'Org admin',
  engineer: 'Engineer',
  viewer: 'Viewer',
  platform_admin: 'Platform admin',
};

export const roleLabel = (role: string | undefined): string =>
  (role && ROLE_LABEL[role]) ?? role ?? '';

/** Two letters for the avatar: the name's initials, or the first two of what there is. */
export const initialsOf = (who: string): string => {
  const name = who.includes('@') ? who.split('@')[0] : who;
  const parts = name.split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] ?? '').slice(0, 2);
  return letters.toUpperCase() || '?';
};

/** Who is signed in, the organisation switcher, and sign out. */
export const AccountMenu = ({ route, onNav }: { route: string; onNav: (key: string) => void }) => {
  const { me, mode, can } = useMe();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [theme, setThemeState] = useState<Theme>(getTheme);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const who =
    me.email ??
    (me.actor.type === 'bootstrap'
      ? mode === 'open'
        ? 'Open dev mode'
        : 'Bootstrap key'
      : me.actor.type === 'service_account'
        ? 'Service account'
        : me.actor.id);
  const orgName = me.organization?.name ?? me.organization?.id;
  const canSwitch = mode === 'cookie' && (me.organizations?.length ?? 0) > 1;

  const switchTo = async (id: string) => {
    setError(null);
    try {
      await selectOrganization(id);
    } catch (err: any) {
      setError(err?.message ?? 'Could not switch organisation');
    }
  };

  const item =
    'w-full flex items-center gap-2 px-3 h-8 text-left text-sm text-text-secondary hover:bg-inset hover:text-ink transition-colors disabled:cursor-default';

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-2 pl-1.5 pr-1.5 py-1 rounded-control hover:bg-inset transition-colors text-left"
      >
        <div
          aria-hidden="true"
          className="w-8 h-8 rounded-full bg-ink text-canvas flex items-center justify-center text-xs font-medium flex-none"
        >
          {initialsOf(who)}
        </div>
        {/* The name from 1536px only: below, the top bar has no room for it beside the counts. */}
        <div className="hidden 2xl:block min-w-0 max-w-[180px]">
          <div className="text-sm leading-5 text-ink font-medium truncate">{who}</div>
          <div className="text-xs leading-4 text-text-muted truncate">
            {orgName} · {roleLabel(me.role)}
          </div>
        </div>
        <ChevronDown size={16} className="hidden 2xl:block text-text-muted" />
        <span className="sr-only 2xl:hidden">Account</span>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 mt-2 w-72 max-w-[calc(100vw-16px)] bg-raised border border-line-menu rounded-card overflow-hidden z-50"
          style={{ boxShadow: 'var(--shadow-menu)' }}
        >
          <div className="px-3 py-3 border-b border-line">
            <div className="text-sm text-ink font-medium truncate">{who}</div>
            <div className="text-xs leading-4 text-text-muted mt-0.5">
              {mode === 'cookie'
                ? 'Signed in with password'
                : mode === 'key'
                  ? 'Signed in with an API key'
                  : 'No XENON_API_KEY set: everyone is admin'}
            </div>
          </div>
          {canSwitch && (
            <div className="py-1 border-b border-line">
              <div className="px-3 pt-1.5 pb-1 text-xs leading-4 font-medium text-text-muted">
                Organisation
              </div>
              {me.organizations.map((o) => {
                const current = o.id === me.organization?.id;
                return (
                  <button
                    key={o.id}
                    role="menuitem"
                    className={item}
                    disabled={current}
                    onClick={() => void switchTo(o.id)}
                  >
                    <span className="w-4 flex-none">
                      {current && <Check size={16} className="text-ink" />}
                    </span>
                    <span className={`flex-1 truncate ${current ? 'text-ink' : ''}`}>{o.name}</span>
                    <span className="text-xs text-text-muted">{roleLabel(o.role)}</span>
                  </button>
                );
              })}
              {error && <div className="px-3 py-1 text-xs text-state-error-text">{error}</div>}
            </div>
          )}
          <div className="py-1 border-b border-line">
            {ROUTES.filter((r) => r.group === 'admin' && routeVisible(r, can)).map((r) => {
              const Ic = r.icon as LucideIcon;
              return (
                <button
                  key={r.key}
                  role="menuitem"
                  className={
                    r.key === route
                      ? item.replace('text-text-secondary', 'text-ink font-medium')
                      : item
                  }
                  aria-current={r.key === route ? 'page' : undefined}
                  onClick={() => {
                    setOpen(false);
                    onNav(r.key);
                  }}
                >
                  <Ic size={16} />
                  {r.label}
                </button>
              );
            })}
          </div>
          <div className="px-3 py-2.5 border-b border-line">
            <div className="text-xs leading-4 font-medium text-text-muted mb-1.5">Theme</div>
            <div
              role="radiogroup"
              aria-label="Theme"
              className="flex h-8 items-center rounded-control bg-inset p-0.5"
            >
              {(
                [
                  ['light', 'Light', Sun],
                  ['dark', 'Dark', Moon],
                  ['system', 'System', Monitor],
                ] as const
              ).map(([value, label, Ic]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={theme === value}
                  onClick={() => {
                    setTheme(value);
                    setThemeState(value);
                  }}
                  className={`flex h-full flex-1 items-center justify-center gap-1.5 rounded text-xs font-medium transition-colors duration-150 ${
                    theme === value ? 'bg-raised text-ink' : 'text-text-muted hover:text-ink'
                  }`}
                  style={
                    theme === value
                      ? { boxShadow: 'inset 0 0 0 1px var(--line-control)' }
                      : undefined
                  }
                >
                  <Ic size={14} aria-hidden="true" />
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="py-1">
            <button role="menuitem" className={item} onClick={() => void signOut(mode)}>
              <LogOut size={16} /> {mode === 'open' ? 'Sign in' : 'Sign out'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
