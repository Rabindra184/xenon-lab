# Dashboard design system

Status: adopted 2026-11-21. Applies to every screen in `packages/hub/web` and to any report or
status page the Hub serves. New UI follows this document; existing screens move to it as they are
touched (see "Migration").

## Sources and what we take from each

| Source (kept by the product owner, not in the repo) | What we take                                                                                                                                                                                   | What we leave out                                                                                                                                                                                                                           |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Geist design-language analysis (`DESIGN-vercel.md`) | The foundation: near-white canvas and near-black ink, grey text ladder, 1px hairlines before shadows, Geist Sans and Geist Mono, tight display tracking, 4px spacing, 6px controls, 12px cards | The hero mesh gradient and the develop/preview/ship gradients (marketing decoration; we are an app), marketing pill buttons, logo strips and CTA bands                                                                                      |
| Vercel report-website guidance (`vercel-skill.md`)  | Judgement for evidence and reports: hierarchy before surfaces, monochrome by default, color only with meaning plus a non-color cue, table and chart rules, stillness, accessibility checklist  | Everything that marks Vercel authorship: the Vercel wordmark and triangle, the `vercel-brand.css` foundation and its `vbg-*` classes, and the authorship shell. Xenon Lab is not a Vercel product and must not use Vercel's marks or assets |
| InsightDeck (`insightdeck-DESIGN.md`)               | The data palette (teal, purple, pink plus semantic colors) for charts and status, "every chart has a title and a one-line insight", at most 5 colors per chart, a presentation mode            | Teal as the color of chrome (buttons, navigation): chrome stays ink                                                                                                                                                                         |

## Decisions where the sources disagree

| Question                    | Decision                                                                                                                                                                                                                                                                                                                                              | Why                                                                                                                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome color                | Ink for text and lines and for the brand role (`--brand`): the primary button, the selected-nav marker, the logo tile and inline links are ink, with no hue; the sidebar uses the page's own surfaces, light in the light theme and dark in the dark one (`--nav*`); `--rail*`, dark in both themes, is for the Live devices wall. Updated 2026-11-28 | The first brand hue (an indigo) was tried and dropped: the product owner prefers the earlier ink-and-grey look. `--brand` stays a token, so a hue can be set again in one place; colour still carries state only |
| Where color lives           | Only in data (charts) and state (device, session, node status, errors), always with a text label or shape                                                                                                                                                                                                                                             | Keeps status readable at a glance on a wall of devices; color alone fails colour-blind users and dark mode                                                                                                       |
| Themes                      | Light and dark; System (the default) follows the operating system (`prefers-color-scheme`), and the account menu's Light and Dark override it, kept in this browser (`data-theme` on `<html>`)                                                                                                                                                        | Report guidance; labs run dashboards on wall screens in dark rooms, engineers on light desktops                                                                                                                  |
| Section labels              | No all-caps or tracked eyebrows. Sentence-case headings that say what the section shows                                                                                                                                                                                                                                                               | The report guidance rejects eyebrows; the Geist analysis's mono eyebrows are marketing styling                                                                                                                   |
| Geist Mono                  | Only for identifiers and machine text: UDIDs, serials, session and lease ids, key prefixes, fencing tokens, paths, commands, log lines, timestamps in logs                                                                                                                                                                                            | Matches both sources and suits a device farm, where identifiers are copied and compared                                                                                                                          |
| Button shape                | 6px radius for every control. No pills                                                                                                                                                                                                                                                                                                                | We have no marketing surface                                                                                                                                                                                     |
| Status chips                | A small dot plus a text label, not a filled pill                                                                                                                                                                                                                                                                                                      | Report guidance avoids pills for ordinary labels; dot + word keeps a colour-independent cue                                                                                                                      |
| Decorative gradients, glows | None. A gradient appears only as a labelled continuous data scale (e.g. a heatmap legend)                                                                                                                                                                                                                                                             | Both sources                                                                                                                                                                                                     |

## Tokens

Defined once as CSS variables in `packages/hub/web/src/tokens.css` and mirrored in
`tailwind.config.js`. Names below are the token names to use; never hard-code hex values in
components.

### Surfaces, text and lines

| Token                   | Light     | Dark      | Use                                                 |
| ----------------------- | --------- | --------- | --------------------------------------------------- |
| `--surface-canvas`      | `#fafafa` | `#0a0a0a` | page background                                     |
| `--surface-raised`      | `#ffffff` | `#111111` | cards, tables, inputs, menus                        |
| `--surface-inset`       | `#f2f2f2` | `#1a1a1a` | wells, code blocks, selected rows, the device frame |
| `--text-primary`        | `#171717` | `#ededed` | headings, values, primary button fill               |
| `--text-secondary`      | `#4d4d4d` | `#a1a1a1` | body copy, nav links                                |
| `--text-muted`          | `#6b6b6b` | `#878787` | captions, metadata, table headers, counts           |
| `--text-faint`          | `#a1a1a1` | `#5c5c5c` | disabled text and decoration (chevrons, separators) |
| `--text-placeholder`    | `#737373` | `#878787` | input placeholders                                  |
| `--line`                | `#ebebeb` | `#262626` | every 1px border and divider of layout              |
| `--line-strong`         | `#d4d4d4` | `#3d3d3d` | focused or hovered borders                          |
| `--line-control`        | `#c9c9c9` | `#4a4a4a` | the border of buttons, inputs, selects, segments    |
| `--line-control-strong` | `#a3a3a3` | `#5e5e5e` | a control's border on hover or focus                |
| `--on-primary`          | `#ffffff` | `#0a0a0a` | text on the ink button                              |
| `--focus`               | `#0070f3` | `#3291ff` | focus ring and inline links only                    |
| `--brand`               | `#171717` | `#ededed` | primary button fill, selected-nav marker, logo tile |
| `--brand-ink`           | `#171717` | `#ededed` | primary button hover                                |
| `--on-brand`            | `#ffffff` | `#0a0a0a` | text on the brand fill                              |
| `--brand-soft`          | `#f2f2f2` | `#1f1f1f` | selected backgrounds (reserved)                     |
| `--rail`                | `#0f1218` | `#0d0f14` | navigation rail background, both themes             |
| `--rail-2`              | `#1b2029` | `#181b23` | rail hover and selected item                        |
| `--rail-ink`            | `#d7dae3` | `#d7dae3` | rail text                                           |
| `--rail-muted`          | `#8b92a3` | `#8b92a3` | rail group labels and counts                        |
| `--rail-line`           | `#252b36` | `#232834` | rail borders                                        |

### State (always paired with a word or icon)

| Token           | Light     | Dark      | Device / session meaning          |
| --------------- | --------- | --------- | --------------------------------- |
| `--state-ok`    | `#10b981` | `#34d399` | Available, connected, passed      |
| `--state-busy`  | `#0d9488` | `#2dd4bf` | Leased, executing, streaming      |
| `--state-held`  | `#9333ea` | `#c084fc` | Reserved                          |
| `--state-warn`  | `#f59e0b` | `#fbbf24` | Maintenance, degraded, recovering |
| `--state-error` | `#ef4444` | `#f87171` | Quarantined, failed, errors       |
| `--state-off`   | `#8f8f8f` | `#5c5c5c` | Disconnected, offline, ended      |

These colors are for dots, bars and fills. A word or number in a state color (a failure count, a
warning line, a log level) uses the matching `--state-*-text` token (`text-state-error-text` in
Tailwind): the light theme's state colors fall below 4.5:1 as text, so the text tokens are a darker
step there (`ok #047857`, `busy #0f766e`, `held #9333ea`, `warn #a35200`, `error #c81e1e`,
`off #6b6b6b`), sized to pass on `--surface-inset`, the darkest light surface. In dark they equal
the state colors, except `off`, `#878787`.

### Data series (charts)

`--chart-1` teal `#0d9488` · `--chart-2` purple `#9333ea` · `--chart-3` pink `#ec4899` ·
`--chart-4` blue `#3b82f6` · `--chart-5` amber `#f59e0b`. Dark mode uses the lighter step of each
(`#2dd4bf`, `#c084fc`, `#f472b6`, `#60a5fa`, `#fbbf24`). At most five series per chart; beyond that,
group or split the chart.

### Type

Geist Sans for everything except identifiers; Geist Mono for identifiers (see decisions). Load both
from Google Fonts (`Geist:wght@400..600`, `Geist+Mono:wght@400..600`); fall back to `Inter` and
`ui-monospace`.

| Role      | Size / line | Weight | Tracking | Use                                   |
| --------- | ----------- | ------ | -------- | ------------------------------------- |
| `display` | 32 / 40     | 600    | -1.28px  | one page-defining number or statement |
| `title`   | 24 / 32     | 600    | -0.96px  | page title                            |
| `heading` | 20 / 28     | 600    | -0.4px   | section heading                       |
| `subhead` | 14 / 20     | 600    | -0.14px  | card or panel heading                 |
| `body`    | 14 / 20     | 400    | 0        | default text                          |
| `dense`   | 13 / 20     | 400    | 0        | table cells, navigation, buttons      |
| `label`   | 14 / 20     | 500    | -0.28px  | control labels, emphasised names      |
| `caption` | 12 / 16     | 400    | 0        | metadata, chart captions, helper text |
| `mono`    | 13 / 20     | 400    | 0        | identifiers, logs, code               |

The dashboard is a data-dense operations tool (2026-11-27, measured against the plugin dashboard):
tables, navigation and controls use `dense`, panel headings `subhead` at 14px.

Nothing is set below the caption's 12px, and sizes stay on the scale (no 11px or 12.5px). Weights are 400, 500 and 600 only. Numbers that line up (tables, stats, counters) use
`font-variant-numeric: tabular-nums`.

### Space, radius, depth

- Spacing steps of 4px: 4, 8, 12, 16, 24, 32, 40, 64. Within a group 8–12, between cards 12,
  between page sections 16, page gutter 24 (16 on phones). Panels: header 10px by 16px, body 16px.
- Table rows: 32px by default ("Med" in Tweaks); 28px ("Dense") and 40px ("Roomy") on request.
- Sidebar 216px (56px as icons). Content up to 1280px wide.
- Empty lists that are good news ("Nothing needs attention") take one line, not a block.
- A page's list leads. Its counts are its filters: one row of count tabs at the top of the
  list's panel (`CountTabs`, a `heading`-size number over its word, a status dot where the word is
  a state), never a row of figures above it and tabs that repeat them. The row ends with the one
  figure the counts do not hold (a pass rate, with its change and the median in a caption) and the
  button that opens the chart of them, remembered in the browser (Sessions and Builds; the
  performance trend on Sessions and on a build's page opens the same way). Filters that only
  apply to one count appear under the toolbar when that count is chosen (Sessions' failure
  reasons under Failed). Updated 2026-12-12. A page about one thing
  (a build) starts with a few labelled lines, not a row of boxes; where two lists describe it
  (tests, sessions) they are tabs of one panel, and its filters sit in that panel's toolbar.
- Radius: 6px controls and inputs, 12px cards and panels, full circle for avatars and status dots.
- Depth: a 1px `--line` border first. Menus, popovers and dialogs add one soft layered shadow
  (`0 2px 2px rgb(0 0 0 / 4%), 0 8px 16px -4px rgb(0 0 0 / 8%)`; in dark mode, a lighter border
  instead of a shadow). No other shadows.

## The mark

The mark is the Xe tile: xenon as an element of the lab, with a dot for a device that is online.
In the dashboard `XenonMark` (`web/src/brand.tsx`) draws the letters in ink on the logo tile, like
the rest of the brand role, and the browser tab icon is the same tile (`web/index.html`). The
green tile and the `Xenon Lab` wordmark (`assets/mark.svg`, `assets/logo-light.svg`,
`assets/logo-dark.svg`) are for the README, the docs and anything outside the product; never
inside the dashboard.

## Components

- **Buttons.** Primary: ink fill, `--on-primary` text. Secondary: `--surface-raised` with a
  `--line-control` border (a step darker than layout hairlines, so a button reads as one on a raised
  card), `--line-control-strong` on hover. Destructive: `--state-error-text` text on a raised button;
  a filled red button only inside the confirming dialog. Ghost (no border, no fill) only for icon
  buttons: a button with a word in it always has a border or a fill, never a bare label. Height 28px
  in tables and toolbars, 32px elsewhere, 36px in forms; 6px radius, label weight 500.
- **Inputs.** Raised surface, 1px `--line-control` border, 6px radius, visible label above, helper
  or error below in caption size. Errors use `--state-error-text` text and an icon, and keep the entered value.
- **Status.** Dot (8px circle in the state color) followed by the state word. Never color alone.
- **Result edge.** A row with an outcome (a session, a build, a test) carries its state as a 3px
  bar down its left edge (`data-tone` on a `.ds-table` row, or `.ds-edge` on any other row; the
  session panel's header carries its session's). It is the cue seen from across the room; the
  dot and word stay in the row. Ended and no-verdict rows have none. Chosen 2026-12-12 over a
  brand hue: colour still means state only.
- **Session panel.** Its tabs are pages of one session (drawn from a Magic Patterns study,
  2026-12-12, revised 2026-12-13): a raised header and tab strip over a canvas-coloured body,
  content in one column at most 1000px wide on every tab, set under the tab strip (not centred),
  so switching tabs never moves it. A tab has one 20px heading, its title; every heading inside
  it, and each section of the Overview, is 14px semibold. Red is kept for two places, the
  header's edge and the one failing row (the failed command, a failed request); everywhere else a
  failure is a red dot and a word, and the error's own text is ink. In the command timeline only
  the failed command carries an edge; a passing row's green dot says it passed. Details is a plain
  list under a hairline, not a card; the bug report is one "Download report" menu in the header
  (whole session, last 60 s); the failed command's box has its own copy icon. Actions used less
  often sit in a "⋯" menu (burning marks into a copy, the proof bundle). A log file's row opens
  and closes it, with a chevron; a chart's limit is named once, on its dashed line. The first
  failed command's screenshot sits beside it on the Overview; on Screenshots it is shown large
  with its context, and the others below it at one size, under "Earlier". One clock on every
  tab (`web/src/sessionClock.ts`): a moment is `m:ss` since the session began, the wall clock
  only on hover, so one event never shows as different times. The result is said by the header
  and the Timeline tab's badge, not again in the status line or a subtitle. On a phone the title
  takes its own line and the actions sit in "More actions". The Network tab says "(off)" when an
  ended session kept no capture; a crash's report opens from its crash, not listed twice. At full width the panel is the session's page beside
  the sidebar, never over it, and its header sits in the same 1000px column as its content. A
  fact is said once: the status line counts the commands, the stages say where the run stopped,
  and Details leaves out what the session does not have. Nothing in the panel is invented: a likely cause
  only from the organisation's AI provider, no comparison with other runs until the Hub serves
  one.
- **Tables.** Semantic `<table>`, full width of their section, row label column wide enough not to
  wrap, numeric columns and their headers right-aligned with tabular numerals, identifiers in mono,
  body cells aligned to the first text baseline, no zebra stripes (hover and selection use
  `--surface-inset`).
- **Charts.** Every chart has a title stating the insight and a caption saying what it does not show.
  Direct labels over legends; zero baselines for bars; one shared scale for peer bars; color only
  to separate series or show a state. Provide a table or text alternative.
- **Device tiles** (Remote control, Devices). The device screen sits in an inset frame with its
  real aspect ratio; name and OS in body, UDID in mono caption, status dot and word. The "live"
  marker is a static dot and the word Live, not a pulsing animation.
- **Empty, loading and error states.** One sentence saying what is missing and the one action that
  fixes it. Loading uses skeleton blocks in `--surface-inset`, no spinners longer than 300ms of
  wait. Permission gaps (403) say who can grant access, as the "Needs a platform administrator"
  state does.
- **Icons.** One line icon set (lucide, already installed) at 16px, in the text color, only where
  they make an action faster to recognise. No icon tiles or colored icon backgrounds.

## Layout

- App shell: left sidebar for navigation, top bar for search, organisation and account. Content
  area on `--surface-canvas`, max width 1440px for reading screens; device walls may use the full
  width.
- Every page has an address: its hash (`#/devices`, `#/sessions`, `web/src/routing.ts`), so a
  page can be linked, bookmarked and reloaded, and back and forward move between pages. Each move
  is a history entry, and the tab's title names the page. A device's drawer and a session's
  evidence panel have addresses too (`#/devices/<Device.id>`, `#/sessions/<id>`): opening or
  closing one is a history entry, and an id the viewer cannot see, or that does not exist, opens
  the page alone and drops the id. A build's page is addressed by its name in the query
  (`#/builds?name=<name>`, never in the path: a name is any text), with the same rules; the top
  bar's trail names the build, and its "Builds" crumb leads back to the list. Its comparison with
  another build follows the name (`&tab=insights&baseline=<name>&change=<change>`). Opening a bare `/xenon/` shows the
  last page this browser showed, and a sign-in through Microsoft or another provider (which comes
  back to a bare `/xenon/`) opens on the page its link named; an `org=` a sign-in link carried in the
  hash stays in it. Hash routes that are not pages (`#/wall`, share, consent,
  invitation, reset and SSO links) keep their own readers, and no secret goes in a page's hash.
- Content grid: 12 columns desktop, 6 tablet, 4 mobile. Prose blocks span 6–7 columns; tables,
  charts and device walls span 12.
- Pages are one continuous canvas. Earn a card only for a real group (a device, a form, a chart),
  never to wrap every section. No cards inside cards.

### Breakpoints

Tailwind's `md` (768px), `lg` (1024px), `xl` (1280px) and `2xl` (1536px, the top bar only). Every
screen works from 375px wide with no sideways page scroll.

| Width          | Navigation                                 | Top bar                                                                  |
| -------------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| below 768px    | drawer from the menu button                | page name only; search, refresh, Tweaks and account as icons; API hidden |
| 768 to 1023px  | drawer from the menu button                | breadcrumb and search field; Tweaks and API as icons                     |
| 1024 to 1279px | sidebar (full or icons, the user's choice) | as above; the Hub's connection is said once, in the sidebar's footer     |
| 1280px and up  | sidebar                                    | adds Active and Queue (from the lab's health) and button labels          |
| 1536px and up  | sidebar                                    | adds the account's name beside its initials                              |

- The drawer is a modal: Escape and the backdrop close it, focus starts on the current page and
  returns to the menu button.
- Below 1280px a table wider than its panel scrolls sideways inside the panel (`tokens.css`);
  never clip it. At desktop width tables must fit.
- A side rail (Overview's health and activity) sits beside the page from 1280px and follows it in
  one scroll below. A list-and-detail screen (Remote control) puts the list above the detail
  below 1024px.
- Multi-column card rows step down: four KPI cards become two below 1024px; paired panels stack.
- Responsive layout belongs in Tailwind classes or a named class in `tokens.css`; an inline
  `style` cannot take a breakpoint.

## Motion

Still by default. Motion only explains a change (a row appearing, a panel opening) and lasts at
most 150ms with ease-out. Respect `prefers-reduced-motion`. No auto-scrolling, typing effects,
parallax or pulsing indicators.

One exception, chosen by the product owner: the sign-in page's side panel (`web/src/gate.tsx`)
draws a Hub, its Nodes and phones with sessions travelling out to them, on a loop. It is
decoration on a page nobody works in, it carries no numbers, and with reduced motion it is
drawn still.

## Presentation mode

A wall view for lab screens (from InsightDeck), built in `screens/Wall.tsx` and opened at
`#/wall` (so a lab display can keep it as a bookmark), from the command palette ("Wall view") or
from Remote control. It hides the sidebar and top bar and shows every device of the organisation as
a tile sized to fill the screen, with one status dot and word per tile and a count per state at the
top. Tiles keep a stable order (by name) so nothing moves while someone reads from across the room.
"Live screens" adds each reachable device's screen; it is off by default because every live tile
makes its Node start a stream. Escape or Exit leaves it.

## Accessibility

WCAG AA contrast in both themes, visible focus (2px `--focus` ring with 2px offset), keyboard
access to every control, semantic headings and landmarks, text alternatives for charts and device
screens, never color alone.

## Migration from the current dashboard

The current dashboard is dark-only with an emerald accent and Inter / JetBrains Mono. Move in this
order so each step ships on its own:

1. Replace the tokens in `tokens.css` and `tailwind.config.js` with the tokens above (light and
   dark), keeping old token names as aliases until screens move.
2. Switch fonts to Geist Sans and Geist Mono.
3. Restyle shared primitives in `src/primitives.tsx` and `src/shell.tsx` (buttons, inputs, status,
   tables, cards) — most screens follow automatically.
4. Rework screens one by one, starting with Remote control and Devices (most used), then
   Account and Organization, then the legacy screens as XEN-070 replaces them.

All four steps are done: every dashboard screen uses these tokens (the legacy screens were
removed with XEN-070).
The old token names and the keyframe animations have been removed from `tokens.css` and
`tailwind.config.js`; use only the names above.

## Checklist for every UI change

- Chrome is ink and grey; color appears only for data or state, with a word or shape beside it.
- Works in light and dark; no hard-coded colors.
- Identifiers in Geist Mono, everything else Geist Sans; weights 400/500/600 only.
- Borders before shadows; no gradients, glows, pills for labels, eyebrows or nested cards.
- A list's counts are its tabs; rows with an outcome carry their result edge.
- Tables and charts follow the rules above.
- Keyboard, focus and contrast checked.
