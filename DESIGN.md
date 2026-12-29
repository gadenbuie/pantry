---
name: Pantry
description: Three-door enamel decision surface for fast household pantry scanning and restocking.
colors:
  mist-bg: "#f1f5f5"
  surface-white: "#ffffff"
  petrol: "#1b4f72"
  petrol-dark: "#143e5a"
  coral: "#c83c2a"
  coral-dark: "#ad3222"
  coral-soft: "#fbe6e1"
  ice: "#dce9ee"
  ice-soft: "#e6f0f5"
  ice-tint: "#e3eff6"
  field-fill: "#eef4f8"
  ink: "#18242d"
  ink-soft: "#2c4859"
  muted: "#4b5a63"
  divider: "#e8eff3"
  amber-gold: "#f7c948"
  amber-ink: "#4f3000"
typography:
  display:
    fontFamily: "'Sofia Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "2rem"
    fontWeight: 800
    lineHeight: 1.15
    letterSpacing: "-0.04em"
  headline:
    fontFamily: "'Sofia Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "1.6rem"
    fontWeight: 800
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  title:
    fontFamily: "'Sofia Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "1.2rem"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  body:
    fontFamily: "'Sofia Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "1rem"
    fontWeight: 500
    lineHeight: 1.45
    letterSpacing: "0em"
  label:
    fontFamily: "'Sofia Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "0.93rem"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "0em"
rounded:
  xs: "9px"
  sm: "10px"
  md: "12px"
  control: "13px"
  lg: "14px"
  xl: "16px"
  tile: "18px"
  card: "20px"
  sheet: "28px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  xxl: "40px"
components:
  button-primary:
    backgroundColor: "{colors.petrol}"
    textColor: "{colors.surface-white}"
    typography: "{typography.label}"
    rounded: "{rounded.lg}"
    padding: "11px 18px"
    height: "48px"
  button-primary-hover:
    backgroundColor: "{colors.petrol-dark}"
    textColor: "{colors.surface-white}"
  button-secondary:
    backgroundColor: "{colors.ice-soft}"
    textColor: "{colors.petrol}"
    typography: "{typography.label}"
    rounded: "{rounded.lg}"
    padding: "11px 18px"
    height: "48px"
  button-danger:
    backgroundColor: "{colors.coral}"
    textColor: "{colors.surface-white}"
    typography: "{typography.label}"
    rounded: "{rounded.lg}"
    padding: "11px 18px"
    height: "48px"
  tile-put-away:
    backgroundColor: "{colors.petrol}"
    textColor: "{colors.surface-white}"
    rounded: "{rounded.tile}"
    padding: "13px 12px"
    height: "100px"
  tile-use:
    backgroundColor: "{colors.coral}"
    textColor: "{colors.surface-white}"
    rounded: "{rounded.tile}"
    padding: "13px 12px"
    height: "100px"
  tile-check:
    backgroundColor: "{colors.ice}"
    textColor: "{colors.petrol}"
    rounded: "{rounded.tile}"
    padding: "13px 12px"
    height: "100px"
  card-item:
    backgroundColor: "{colors.surface-white}"
    textColor: "{colors.ink}"
    rounded: "{rounded.tile}"
    padding: "10px 11px 10px 12px"
  stepper-button:
    backgroundColor: "{colors.ice-soft}"
    textColor: "{colors.petrol}"
    rounded: "{rounded.sm}"
    width: "38px"
    height: "40px"
  badge-low:
    backgroundColor: "{colors.amber-gold}"
    textColor: "{colors.amber-ink}"
    rounded: "{rounded.pill}"
    padding: "1px 7px"
  badge-out:
    backgroundColor: "{colors.coral}"
    textColor: "{colors.surface-white}"
    rounded: "{rounded.pill}"
    padding: "1px 7px"
  chip-filter:
    backgroundColor: "{colors.surface-white}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    padding: "9px 14px"
    height: "42px"
  chip-filter-active:
    backgroundColor: "{colors.petrol}"
    textColor: "{colors.surface-white}"
    rounded: "{rounded.pill}"
    height: "42px"
  input-search:
    backgroundColor: "{colors.surface-white}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xl}"
    padding: "0 7px 0 14px"
    height: "50px"
  toast:
    backgroundColor: "{colors.surface-white}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xl}"
    padding: "12px 10px 12px 16px"
  nav-tab-active:
    backgroundColor: "{colors.ice-soft}"
    textColor: "{colors.petrol}"
    rounded: "{rounded.xl}"
---
# Design System: Pantry

## Overview

**Creative North Star: "The Three-Door Enamel Counter"**

Pantry is a three-door decision surface set on a cool enamel counter. Opaque petrol (`#1b4f72`) and deep coral (`#c83c2a`) blocks sit side by side with an ice-blue (`#dce9ee`) Check block on a cool mist ground (`#f1f5f5`), giving Put away, Use, and Check equal visual rank so a phone user starts the right scan in one thumb tap rather than navigating a stacked-card grocery dashboard.

Surfaces are smooth, solid, and lifted by soft blue-tinted ambient shadows instead of perimeter outlines. Self-hosted Sofia Sans (500–800) keeps labels compact and legible in a bright kitchen; bold tabular numerals and quiet, matched pale-ice steppers let counts change without shifting item names, while solid amber-gold Low and solid coral Out badges carry restock meaning alongside text.

The system explicitly rejects the pre-redesign warm cream/green palette, thin perimeter ("fingernail") borders on cards, pills, inputs, or steppers, left-side accent bars on rounded boxes, eyebrow/kicker labels above headings, unicode or emoji icons (inline SVGs from `Icon.svelte` only), and dark filled toast blocks. High-saturation petrol and coral are reserved for mode entry, primary confirmation, and status meaning — never spread thinly across ordinary controls.

**Key Characteristics:**
- **Equal-trio hierarchy:** three equal 3-column enamel tiles (petrol Put away, coral Use, ice-blue Check) form the first interactive row below a plain-wordmark sticky header.
- **Borderless lift:** white and ice fills separated from cool mist by soft blue-tinted shadows (`rgba(27, 79, 114, …)`), never 1px perimeter strokes.
- **Quiet, symmetric steppers:** matched pale-ice (`#e6f0f5`) `−` and `+` buttons framing fixed-width tabular counts.
- **Solid text-bearing status:** amber-gold Low (`#f7c948` / `#4f3000`) and coral Out (`#c83c2a` / `#ffffff`) pills with words, never color alone.
- **Light floating feedback:** white Undo toasts with dark ink and ice-soft Undo buttons, plus filled-tint navigation with `aria-current="page"`.
- **Tactile and offline-ready:** ≥40–48px touch targets, `touch-action: manipulation`, petrol `:focus-visible` outlines, and precached self-hosted Sofia Sans.

## Colors

Cool mist and opaque white do the quiet background work while enamel petrol, deep coral, and ice-blue carry action, with amber-gold reserved strictly for Low stock.

### Primary
- **Enamel Petrol** (#1b4f72, `--petrol`): Put away tile, primary buttons (`.primary-btn`), active filter chips, raised Scan square, petrol text on ice fills, and the legacy `--green` alias (which now resolves to petrol across primary buttons, links, stepper glyphs, and focus outlines).
- **Deep Petrol** (#143e5a, `--petrol-dark` / `--green-dark`): hover fill for primary buttons (`#143e5a`) and pressed emphasis.

### Secondary
- **Deep Coral** (#c83c2a, `--coral` / `--danger`): Use tile, solid Out badges, `.danger-btn`, Use confirm button (`.use-btn`), and zero-quantity numerals.
- **Dark Coral** (#ad3222): hover state on coral Use confirm buttons (`.use-btn:hover`).
- **Coral Wash** (#fbe6e1): soft tint behind restock cart icons, Use quick-adjust buttons in ItemSheet, and the second Usage stat card (also close kin to coral delta pills `#fbe5e0` with `#a82c1b` text).
- **Check Ice** (#dce9ee, `--ice`): Check tile fill paired with petrol text; soft secondary enamel block.
- **Ice Soft** (#e6f0f5, `--ice-soft` and `--surface-muted`): matched card stepper buttons, `.secondary-btn`, active nav tab tint, Undo buttons, toast Undo button, search barcode/clear buttons, mode-switch inactive complements, insight strips, and quick-chip active tint (`#dceaf3` in AdjustSheet).
- **Pale Blue Tint** (#e3eff6): first Usage stat card background (petrol label text) and positive delta pill tint (`#e3f0f7`).

### Tertiary
- **Amber Gold** (#f7c948, `--amber-strong-bg`): solid Low badge fill on cards and sheets, plus the `Need to buy` count pill (`.badge-warn`) on filter chips.
- **Amber Ink** (#4f3000, `--amber-strong-ink`): dark brown-ink text on amber-gold badges and count pills for legible contrast.

### Neutral
- **Cool Mist** (#f1f5f5, `--bg`): page ground, sticky header translucent blur base `rgba(241, 245, 245, 0.92)`, and the `5px` cutout ring around the raised Scan square; also `theme-color` in `index.html` and `public/manifest.webmanifest`.
- **Surface White** (#ffffff, `--surface`): item cards, restock banner, search box, filter chips (inactive), sheets, toasts, bottom nav (`rgba(255, 255, 255, 0.96)`), and desktop sidebar.
- **Field Fill** (#eef4f8): soft blue-grey fill for form text inputs in sheets, `.amount-card` quantity panels, `.mode-switch` tracks, and `.threshold-control` backgrounds.
- **Ink** (#18242d, `--ink`): primary body and heading text, item names, and all sheet/toast copy; sheets explicitly set `color: var(--ink)` on both `.sheet` and `.sheet-body`.
- **Soft Ink** (#2c4859, `--ink-soft`): secondary dark blue-ink for sidebar links, sort selects, clear-search icon, and field labels.
- **Muted** (#4b5a63, `--muted`): metadata, placeholders, brand/size lines, inactive bottom-tab icons/labels, and section captions (fully opaque on placeholders).
- **Soft Divider** (#e8eff3, `--line-soft`): internal 1px row separators and sheet-header bottom rules only; never a card or input border.

### Named Rules
**The Equal Trio Rule.** Put away, Use, and Check sit as one 3-column row of equal tiles — petrol (`#1b4f72`) Put away, coral (`#c83c2a`) Use, and ice-blue (`#dce9ee`) Check with petrol text — never stacked vertically or given unequal tile sizes on the home screen.

**The Status Solid Rule.** Low stock uses solid amber-gold (`#f7c948` background, `#4f3000` text) and Out uses solid deep coral (`#c83c2a` background, `#ffffff` text) on every surface; in-stock pills use ice-soft (`#e6f0f5` background, `#1b4f72` text). Status always carries text — compact `Low` / `Out` on cards and `statusLabel()` (`Running low` / `Out of stock` / `In stock`) in sheets.

**The Quiet Stepper Rule.** `+` and `−` buttons on pantry cards share the identical low-weight pale-ice fill (`#e6f0f5`) and petrol glyph color; never give `+` a petrol or coral fill to make adding louder than subtracting.

## Typography

**Display / Body / Label Fonts:** `Sofia Sans` (self-hosted variable WOFF2 at `public/fonts/sofia-sans/sofia-sans-latin.woff2` and `sofia-sans-latin-ext.woff2`, declared `font-weight: 500 800`, `font-display: swap`, precached by the PWA build manifest for offline use), with fallback stack `-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif` (`--font-sans`).

One family does all the work: clean, slightly rounded humanist forms with strong heavy weights (700–800) for action labels, titles, and counts, and a calmer 500–650 middle register for metadata, labels, and controls. Headings use tight negative tracking (`-0.02em` to `-0.04em`); body copy stays near `0em` tracking. There is no serif, monospace, or display accent face.

### Hierarchy
- **Display** (800, `2rem` / 32px, line-height `1.15`, tracking `-0.04em`): stat figures (`.stat-card strong`, `.qty-big`) and big summary counts; `.count-line strong` in ItemSheet steps up to `2.2rem`.
- **Headline** (800, `1.6rem` / 25.6px, line-height `1.2`, tracking `-0.025em`): sticky page header `h1` wordmark ("Pantry", "Usage & activity") — plain text, no logo tile on the main header.
- **Title** (700, `1.2rem` / 19.2px, line-height `1.3`, tracking `-0.02em`): sheet `h2` headings (`.sheet h2`). Section `h2` inside Usage cards uses `1.1rem` weight 700 tracking `-0.02em`; action tile labels use `1.06rem` weight `800` tracking `-0.015em` (rising to `1.15rem` at `≥760px`).
- **Body** (500, `1rem` / 16px, line-height `1.45`, tracking `0em`): base reading and input size — text inputs and search fields always stay at `1rem` (`16px`) or larger to prevent iOS focus zoom. Supporting copy sits at `0.84–0.89rem` with `1.4–1.5` line-height.
- **Label** (700, `0.93rem` / ~14.9px, line-height `1.2`, tracking `0em`): primary/secondary/danger buttons; filter chips use `0.85rem` weight `700`, item names use `0.95rem` weight `700` (line-height `1.25`), bottom tab labels use `0.72rem` weight `700` (`800` when active or for Scan), and compact card badges use `0.69rem` weight `800`.

**The Tabular Count Rule.** Quantity numerals on item cards use `font-variant-numeric: tabular-nums` at `1.22rem`, weight `800`, centered in a `min-width: 27px` slot in ink (`#18242d`, or coral `#c83c2a` at zero) so rapid tapping never nudges item names or thumbnails.

## Layout

Phone-first layout built around one-handed reach, compact density, and a fixed bottom tab bar with a lifted center action.

- **Page shell (`.page`):** `width: min(100%, 980px)`, centered with `margin: 0 auto`, horizontal padding `16px`, bottom padding `112px` so the fixed bottom bar never covers the last card. Minimum supported width is `320px` (`body`).
- **Sticky page header (`.sticky-page-header`):** `position: sticky; top: 0; z-index: 25`, `min-height: calc(68px + env(safe-area-inset-top, 0px))`, full-bleed via `margin: 0 -16px 18px`, inner padding `calc(12px + safe-area-top) 16px 12px`, cool-mist translucent fill `rgba(241, 245, 245, 0.92)` with `backdrop-filter: blur(14px)`. Left: plain `h1` wordmark. Right: three `.icon-btn.outlined` round white 44px buttons in an `8px`-gap row (shopping list, manual add, settings on Pantry).
- **Equal Trio row (`.action-cards`):** 3-column grid `repeat(3, minmax(0, 1fr))` with `10px` gap and `12px` bottom margin. Each `.action-card` is `min-height: 100px`, `padding: 13px 12px`, `border-radius: 18px`, flex column with `justify-content: space-between`, `align-items: flex-start`, `text-align: left` — a `27px` icon (stroke 2.5 on `+`/`−`, 2.2 on barcode) above a weight-800 label. (Built alignment is left-aligned icon-above-label rather than centered.)
- **Restock row (`.restock-banner`):** horizontal white strip (`padding: 10px 12px`, `border-radius: 16px`, `margin-bottom: 12px`, `gap: 11px`) with a 38px coral-wash icon box (`11px` radius), a flexible two-line copy button (toggles `need` filter), and a pale-ice pill `List` button (min-height 40px).
- **Inventory controls:** 50px-min-height white search box (`border-radius: 16px`, `padding: 0 7px 0 14px`), then horizontally scrolling filter chips (`gap: 8px`, hidden scrollbars, `padding: 10px 0 4px`), then a results-count + sort row (`0.84rem`, muted, `margin: 6px 2px 8px`).
- **Pantry grid (`.pantry-grid`):** single column of horizontal item cards with `9px` row gap. Card internals: `padding: 10px 11px 10px 12px`, `gap: 8px`; flexible `.item-main` button holds a `46px` thumbnail (`11px` gap) and text stack, with `.card-controls` pinned right and never shrunk (`flex-shrink: 0`). Inside the text stack, `.item-meta-line` uses `display: flex; flex-wrap: wrap; gap: 3px 6px` (column gap `6px`, row gap `3px`, `min-height: 18px`) so long brand+size metadata can drop the `Low`/`Out` badge cleanly onto a second line.
- **Usage / Insights:** 2-column `.stats-grid` (`gap: 11px`, `margin-bottom: 16px`), then a padded `.pace-card` (`padding: 18px 16px`) with 6px pill pace bars, then activity groups separated by `24px` top margin and grouped in `.card.group-card` containers with `0.78rem` muted day headings outside the card (no eyebrow labels above headings).

**Breakpoints (observed `min-width` media queries only):**
- `700px` — sheets switch from bottom-anchored (`border-radius: 28px 28px 0 0`, max-height `min(92dvh, 900px)`) to centered dialogs (`max-width: 560px`, full `28px` radius, `max-height: 88vh`, grabber hidden).
- `760px` — `.pantry-grid` becomes 2 columns (`gap: 12px`); `.action-cards` uses `max-width: none` (spanning the full content grid aligned with the restock banner, search box, and item cards below, rather than a narrower 720px cap) with `14px` gap, `18px` bottom margin, `112px` tile min-height, `16px` padding, and `1.15rem` labels.
- `960px` — bottom nav hides; fixed `248px`-wide white left sidebar appears (`.main-area { margin-left: 248px }`); `.page` uses `0 40px 60px` padding; `.sticky-page-header` uses `min-height: 76px`, `margin: 0 -40px 24px`, `padding: 18px 40px 14px`.

## Elevation & Depth

Layered by tone first and shadow second: cool mist ground, then white or ice-blue filled surfaces lifted by soft blue-tinted ambient shadows. Solid petrol and coral tiles sit flat without drop shadows so their color blocks stay crisp enamel; depth concentrates on white controls, floating sheets, toasts, and the raised center Scan button.

**Shadow Vocabulary**
- **Row / control ambient** — `0 2px 8px rgba(27, 79, 114, 0.05)`: pantry cards, restock banner, search box, inactive filter chips.
- **Shared card ambient** — `0 3px 12px rgba(27, 79, 114, 0.055)`: `.card` class surfaces (empty states, pace card, history groups).
- **Round icon button lift** — `0 2px 8px rgba(27, 79, 114, 0.07)`: `.icon-btn.outlined` white header circles.
- **Raised Scan lift + cutout** — `0 8px 20px rgba(27, 79, 114, 0.26), 0 0 0 5px var(--bg)`: 60×60 petrol Scan square (`0 0 0 5px` is a solid cool-mist halo ring, not a hairline border).
- **Bottom bar lift** — `0 -4px 18px rgba(27, 79, 114, 0.07)`: fixed white translucent bottom navigation.
- **Segment active lift** — `0 2px 8px rgba(20, 35, 27, 0.08)`: active white segment in `.mode-switch` (and stepper input white track `0 1px 5px rgba(24, 42, 32, 0.08)`).
- **Toast float** — `0 8px 28px rgba(24, 36, 45, 0.16), 0 2px 6px rgba(24, 36, 45, 0.06)`: white Undo toasts above content.
- **Sheet overhead** — `0 -12px 50px rgba(20, 35, 27, 0.2)` over cool-dark blue scrim `rgba(20, 36, 48, 0.48)` with `backdrop-filter: blur(3px)`: modal bottom sheets/dialogs.
- **Focus rings (not drop shadows):** global `:focus-visible` on `button`, `input`, `select` is `outline: 2px solid var(--green)` (petrol `#1b4f72`) with `outline-offset: 2px`; `.search-box:focus-within` swaps to `box-shadow: 0 0 0 3px rgba(27, 79, 114, 0.2)` (inner input `outline: none`); `.field input:focus` uses `outline: 2px solid var(--green)` and turns background white; `.barcode-input.invalid` uses `outline: 2px solid var(--danger)` (`#c83c2a`).

**The Borderless Lift Rule.** Cards, tiles, chips, search fields, and steppers use `border: 0` and separate through filled surfaces and soft blue-tinted shadows; `1px` hairlines (`--line-soft` `#e8eff3`) are permitted only as internal dividers between list rows or under sheet headers, never around component perimeters.

## Shapes

A rounded enamel geometry built from an 8–20px corner ladder, with full pills reserved for chips, badges, and circular buttons.

- **Controls and buttons:** primary/secondary/danger buttons and search fields use `14px` and `16px` radii respectively; stepper buttons `10px` inside a `13px`-radius track (`.card-controls`); sheet `.stepper` is `14px` radius with white surface; header icon buttons are either `44×44px` squares at `13px` radius (base `.icon-btn` and `.subtle` ice-soft close buttons) or `44×44px` full circles (`999px`) for `.icon-btn.outlined`.
- **Cards and tiles:** action tiles, pantry item cards, stat cards, and `.amount-card` use `18px`; `.card` default is `20px`; restock banner, search box, toast, and `.insight-strip` use `16px`; form inputs and mode tracks use `13px–14px`; callouts, `.edit-panel`, `.unknown-banner` use `12px–16px`; delta badges (`9px` radius, `38×32px` in Insights / `36×32px` in ItemSheet) and initials thumbnails (`12px` radius at `46×46px`, `11px` at `42px` sm, `18px` at `74×74px` lg) use small soft squares. Initials placeholders derive 2-letter initials from item names and rotate through 5 pastel tint pairs (`#e6f0f5`/`#1b4f72`, `#f9ecdc`/`#7a4b16`, `#e9ecf6`/`#3c4b86`, `#fbe7e2`/`#9e3526`, `#e4f1ef`/`#255c52`).
- **Pills (`999px`):** filter chips, status badges (`.mini-status`, `.status-chip`, `.status-pill`), `.badge-warn` (`99px`), restock `List` button, and pace bar tracks (`99px`, `6px` height).
- **Sheets:** `border-radius: 28px 28px 0 0` at the bottom of the screen (full `28px` on `≥700px`), `max-width: 560px`, top grabber `38×4px` pill (`#d3e0e7`), scrollable `.sheet-body` with `padding: 20px 22px 22px`.
- **Signature geometry — Scan square:** `60×60px` petrol square with `20px` corner radius and a `5px` mist ring (`box-shadow` ring), lifted `margin-top: -26px` out of a 3-column bottom bar, flanked by `16px`-radius tab buttons.
- **Border & clipping rules:** `border: 0` on cards, tiles, chips, steppers, inputs, and buttons. Hairline 1px borders exist only as internal separators (`--line-soft` `#e8eff3` on list rows and sheet headers) and on the structural desktop sidebar rail (`border-right: 1px solid #dfe8ee`). Never add left-side accent bars to rounded cards.

## Components

### Buttons
Confident, filled enamel buttons with generous height and soft radii, plus calm ice-tinted secondary actions.
- **Primary (`.primary-btn`):** petrol background (`var(--green)` → `#1b4f72`), white text, `border-radius: 14px`, `min-height: 48px`, `padding: 11px 18px`, font-size `0.93rem` weight `700`, `gap: 8px`, inline SVG icon (`18–20px`). Hover `#143e5a`; active `transform: scale(0.99)`; disabled `opacity: 0.45`; `:focus-visible` 2px petrol outline with 2px offset; `touch-action: manipulation`. Use-flow confirms reuse `.primary-btn` with `.use-btn` (coral `#c83c2a` fill, hover `#ad3222`, `min-height: 54px` for full confirm bars).
- **Secondary (`.secondary-btn`):** ice-soft fill (`#e6f0f5`) with petrol text, same 48px height / 14px radius / `11px 18px` padding; hover `#d9e9f2`; active `scale(0.99)`; disabled `opacity: 0.45`.
- **Danger (`.danger-btn`):** deep coral `#c83c2a` fill with white text, same shape; used for confirmed destructive actions alongside `.text-btn.danger-text` (transparent background, coral text, min-height 40px, `0.88rem` weight `650`).
- **Text & icon buttons (`.text-btn`, `.icon-btn`):** text buttons are transparent petrol (`0.88rem`, weight `650`, `padding: 10px 12px`, min-height `40px`). `.icon-btn` defaults to `44×44px` radius `13px`; `.subtle` uses `#e6f0f5` fill + petrol icon (sheet close buttons); `.outlined` is a `44×44px` white circle (`999px`) with ink icon and `0 2px 8px rgba(27, 79, 114, 0.07)` shadow.

### Equal Trio Action Tiles
The signature three-door mode switcher — big, solid, flat enamel blocks.
- Three equal buttons in `.action-cards`, icon (`27px`) above `.action-label` (`1.06rem` / 800, tracking `-0.015em`), `min-height: 100px`, `padding: 13px 12px`, `border-radius: 18px`, `border: 0`, no box-shadow, left-aligned stack with `justify-content: space-between`.
- Colors: `.add-card` petrol `#1b4f72` / white, `.use-card` coral `#c83c2a` / white, `.check-card` ice `#dce9ee` / petrol text.
- States: `:active { transform: scale(0.98) }` over `120ms ease`; `:focus-visible` petrol 2px outline; each tile carries a descriptive `aria-label` ("Put away — scan items to add", etc.).

### Status Badges, Delta Pills & Filter Chips
Text-first status signals and compact pill filters with solid fills.
- **Card mini badges (`.mini-status`):** `0.69rem` weight `800`, `border-radius: 999px`, `padding: 1px 7px`, line-height `1.5`, `flex-shrink: 0` — placed in `.item-meta-line` (`flex-wrap: wrap; gap: 3px 6px`) beside `.item-meta` (`0.76rem` muted, `white-space: nowrap`, ellipsis, `min-width: 0`) so long brand+size lines wrap the badge below rather than truncating units mid-word or squeezing the pill; `.low` is amber-gold `#f7c948` / `#4f3000` labeled `Low`; `.out` is coral `#c83c2a` / `#ffffff` labeled `Out`; in-stock items omit a badge on cards.
- **Sheet status pills (`.status-chip`, `.status-pill`):** `statusLabel()` text — `Running low` / `Out of stock` / `In stock` — weight `700–800` at `0.72–0.75rem`, padding `4px 10px` (ItemSheet) or `5px 9px` (AdjustSheet); same amber-gold / coral / ice-soft (`#e6f0f5` + `#1b4f72`) fills.
- **Filter chips (`.filter-chip`):** white pill (`999px`), `padding: 9px 14px`, `min-height: 42px`, `0.85rem` weight `700` ink text with count `<span>` in `0.78rem` muted (active count `rgba(255,255,255,0.88)`). Active state is solid petrol `#1b4f72` with white text and `box-shadow: none`. The `Need to buy` chip can carry `.badge-warn` (amber-gold bg, amber ink, weight 800, `1px 7px` padding). Chips never use a border in either state.
- **Delta pills (`.delta-pill`, `.delta-badge`):** `+` / `−` movement badges in a `38×32px` (`36px` width in ItemSheet) `9px`-radius box, `0.84rem` weight `750`; positive uses `#e3f0f7` bg + `#1b4f72` text, negative uses `#fbe5e0` bg + `#a82c1b` text. Undo buttons in history rows use `#e6f0f5` / petrol fill.

### Steppers & Quantity Controls
Low-visual-weight, symmetric manual nudges built for rapid repeated taps.
- **Card quick stepper (`.card-controls`):** a `#f0f6f9` rounded container (`13px` radius, `3px` padding, `gap: 3px`) holding two identical `38×40px` `.qty-btn` buttons — both `−` and `+` use `#e6f0f5` background, petrol 17px icons (`stroke-width: 2.4`), and `10px` radius. Hover `#d8e8f2`; disabled `opacity: 0.4`; no perimeter borders.
- **Card count (`.qty-value`):** `min-width: 27px`, centered, `font-variant-numeric: tabular-nums`, `1.22rem` size, weight `800`, line-height `1`, ink `#18242d` (`.zero` switches to coral `#c83c2a`).
- **Sheet quantity stepper (`.stepper`):** white `14px`-radius bar with `box-shadow: 0 1px 5px rgba(24, 42, 32, 0.08)` and `overflow: hidden`, containing `44×46px` white buttons with petrol (`var(--green)`) icons (active fill `#e6f0f5`, disabled `opacity: 0.32`) and a `44px`-wide numeric `<input>` (`font-size: 1.15rem` weight `800`, `appearance: textfield`, spin buttons hidden). Threshold `.mini-stepper` buttons are `38×38px` ice-soft squares (`9px` radius).
- **Quick quantity presets (`.quick-chips`):** equal-width white buttons (`min-height: 38px`, `10px` radius, `0.88rem` weight `700`); active uses `#dceaf3` fill with petrol text.
- All steppers and `.qty-btn` controls set `touch-action: manipulation`, `-webkit-user-select: none`, and `-webkit-touch-callout: none` (double-tap zoom / callout prevention without disabling page pinch-to-zoom). Quick adjustments fire light Undo toasts rather than opening a modal.

### Search & Form Inputs
Softly filled, borderless inputs with large iOS-safe text and clear petrol focus states.
- **Pantry search (`.search-box`):** white container (`min-height: 50px`, `border-radius: 16px`, `padding: 0 7px 0 14px`, `border: 0`, soft blue shadow) with a `19px` muted search icon, flexible `1rem` (`16px`) input (`appearance: none`, native search cancel hidden, placeholder solid `#4b5a63`), optional 28px circular ice-soft clear button, and a `40×40px` ice-soft barcode Check button (`11px` radius, petrol icon). Focus-within shows `box-shadow: 0 0 0 3px rgba(27, 79, 114, 0.2)`.
- **Sheet text inputs (`.field input`):** `min-height: 48px` (ItemSheet edit inputs `44px`), `border: 0`, `border-radius: 13px` (`11px` in ItemSheet edit), `padding: 10px 13px` (`8px 11px` in ItemSheet), background `#eef4f8`, ink `var(--ink)` text, `font-size: 1rem` (≥16px), `appearance: none`, `box-shadow: none`. Focus (`:focus`) gives `outline: 2px solid var(--green)` and white background. Labels above inputs are `0.8–0.83rem` weight `650` in `var(--ink-soft)` (never uppercase eyebrows); required markers are coral `*`, errors use `var(--danger)` at `0.8rem`.
- **Pace search (`.pace-search`) & sort select:** `.pace-search` is an ice-soft (`--surface-muted` `#e6f0f5`) `12px`-radius bar with a `42px`-high transparent input at `1rem`. Sort `<select>` sits inline on transparent background with `0` border and `1rem` weight `700` ink-soft text (`outline: none` — keep native chevron or visible focus when customizing).

### Navigation
Filled-tint active states, bold text, `aria-current="page"`, and a raised petrol Scan square at the center of mobile navigation.
- **Mobile bottom bar (`.bottom-nav`):** fixed bottom, `z-index: 40`, 3-column grid, white `rgba(255, 255, 255, 0.96)` with `backdrop-filter: blur(14px)` and `0 -4px 18px rgba(27, 79, 114, 0.07)` upward shadow, padding `6px 10px calc(7px + env(safe-area-inset-bottom, 0px))`.
- **Tabs (`.tab-btn`):** `min-height: 54px`, `border-radius: 16px`, vertical icon (`21px`) + label (`0.72rem` weight `700`) with `4px` gap, `margin: 2px 8px`, muted `#4b5a63` color on transparent background. Active: `#e6f0f5` filled background, `#1b4f72` text at `font-weight: 800`, `aria-current="page"`, transition `background 140ms ease, color 140ms ease`, and NO indicator dot or side bar.
- **Center Scan action (`.scan-nav-btn` + `.scan-circle`):** button is lifted `margin-top: -26px` with petrol `0.74rem` weight `800` `Scan` label and `aria-label="Open barcode scanner"`; inside, `.scan-circle` is a `60×60px` petrol (`var(--petrol)`) square with `border-radius: 20px`, white 29px scan icon (`stroke-width: 2.2`), and `box-shadow: 0 8px 20px rgba(27, 79, 114, 0.26), 0 0 0 5px var(--bg)`. Always rendered as a petrol action block, independent of active tab.
- **Desktop sidebar (`.side-nav`, `≥960px`):** fixed `248px` white left rail (`border-right: 1px solid #dfe8ee`, padding `28px 18px 22px`), brand button with `42px` logo image (`12px` radius, shadow `0 2px 7px rgba(27, 79, 114, 0.16)`) and `Pantry` (`1.2rem`) / `Scan & track` (`0.76rem` muted) text. `.side-links button` and `.side-settings` have `min-height: 48px`, `13px` radius, `padding: 0 14px`, `12px` icon gap, `0.92rem` weight `650` ink-soft text; hover `#eef5f9`; active `#e6f0f5` fill + `#1b4f72` text at weight `800` with `aria-current="page"` and NO side accent bar. Bottom `.local-card` is `#eef5f9` (`14px` radius, `12px` padding) with an 8px blue status dot (`#2b7bb9`, despite the legacy class name `status-dot-green`).

### Insights Cards & Callouts
Softly tinted summary blocks and clean white analytic panels.
- **Stat cards (`.stat-card`):** two-up tinted rounded cards (`18px` radius, `16px` padding, no shadow or border): first `#e3eff6` with petrol label (`#1b4f72`), second `#fbe6e1` with deep coral-brown label (`#9e3526`). Labels are `0.8rem` weight `700`, numbers `2rem` (`-0.04em` tracking), footnotes `0.72rem` muted — labels sit above numbers as ordinary card headings, not all-caps eyebrows.
- **Weekly pace (`.pace-card`, `.pace-bar`):** white `.card` (`20px` radius) with `1.1rem` `h2` + muted subtitle row, a `Show all` checkbox label using `accent-color: var(--green)` (petrol), pace rows separated by internal `1px` `--line-soft` rules, and `6px` pill progress bars (`#e6f0f5` track, `#1b4f72` fill, minimum 2% width).
- **Info & warning banners:** `.dev-profile-banner` is `#fff2cf` bg with `#5c3b05` text (`12px` radius, `0.78rem`, icon) only in the dev profile; `.unknown-banner` uses `#eef5f9` bg (`16px` radius) with an `#e0eef6` icon square; `.unttracked-note` uses warm `#fff8ea` fill (`12px` radius); `.empty-callout` and `.delete-confirm` use soft tinted boxes rather than outlined boxes.

### Sheets (`Sheet.svelte`)
Clean white bottom-anchored modals that always own their ink color.
- Surface is `var(--surface)` (`#ffffff`) with explicit `color: var(--ink)` on `.sheet` and `.sheet-body` so text never inherits white-on-white from dark scanner chrome. Never rely on inherited color inside a sheet.
- Anatomy: grabber handle on mobile, header with `h2` (`1.2rem`, tracking `-0.02em`) and optional muted subtitle (`0.86rem`) on the left and a 44px `.icon-btn.subtle` close button on the right, `1px` `--line-soft` header separator, scrollable body (`padding: 20px 22px 22px`), `env(safe-area-inset-bottom)` bottom padding.
- Behavior & motion: `role="dialog"` + `aria-modal="true"`, Escape to close, Tab focus trap, focus moved into dialog on open and restored on close, body scroll lock, backdrop click closes. Motion: backdrop `fade-in 150ms ease-out`, panel `sheet-up 220ms cubic-bezier(0.2, 0.8, 0.2, 1)` (`translateY(40px)` → 0), both disabled under `prefers-reduced-motion: reduce`.

### Toasts (`ToastHost.svelte`)
Light, crisp confirmation cards with an immediate pale-ice Undo action.
- **The Light Toast Rule (durable invariant):** toasts always use a light white surface (`#ffffff`) with dark ink text (`var(--ink)`), never a dark petrol, navy, or charcoal filled toast block. (Explicit user choice rejecting the dark blue toast surface.)
- Anatomy: white `16px`-radius card (`width: min(100%, 480px)`, `padding: 12px 10px 12px 16px`, `gap: 12px`), title `<strong>` at `0.92rem` weight `700` ink, optional detail `<span>` at `0.79rem` muted; Undo button (`.toast-undo`) uses `var(--ice-soft)` (`#e6f0f5`) background with `var(--petrol)` text, weight `800`, `0.86rem`, `9px 13px` padding, `10px` radius, `min-height: 40px`; dismiss button is transparent with a muted `16px` close icon. Deep shadow `0 8px 28px rgba(24, 36, 45, 0.16), 0 2px 6px rgba(24, 36, 45, 0.06)` separates the light card from white backgrounds.
- Placement & motion: fixed region `left: 12px; right: 12px; bottom: calc(84px + env(safe-area-inset-bottom, 0px))`, `z-index: 100` (above sheets/bottom nav), stacked with `8px` gap and centered alignment; container `pointer-events: none` with `pointer-events: auto` per toast; `aria-live="polite"` region and `toast-in 180ms ease-out` entrance.

### Scanner Camera Stage (`ScannerView.svelte` — isolated dark context)
Dark camera chrome is a functional viewfinder exception, not a surface pattern for the rest of the app.
- Full-screen stage uses deep dark `#0d1411` / radial `#24352c → #0d1411` background with frosted dark glass buttons (`rgba(12, 22, 17, 0.6)` / `rgba(12, 22, 17, 0.68)`, `blur(8–10px)`, white icons) and white `mode-segment` active pills (`#f8f7f2` bg, `#183c2c` text).
- Viewfinder HUD uses `20px` rounded cutout (`box-shadow: 0 0 0 2000px rgba(5, 12, 8, 0.33)`) with colored corner brackets and laser (`#8be0b1` add, `#f3b27d` / `#f09b63` use, `#8cd4dc` / `#76cbd4` check). These mint/amber/cyan HUD tints belong only to live camera framing — do not reuse them for cards, badges, or buttons outside the camera.
- Any confirmation or manual-entry UI layered over the scanner (`Sheet`, `AdjustSheet`, manual barcode form) returns to light surfaces (`#ffffff` or `#eef4f8` inputs with `var(--ink)` text; manual `.barcode-input` uses `1.3rem` size with `0.06em` tracking and `56px` min-height).

## Do's and Don'ts

### Do:
- **Do** place Put away (petrol `#1b4f72`), Use (coral `#c83c2a`), and Check (ice `#dce9ee`) as one equal 3-column row of `18px`-radius tiles at `min-height: 100px` (`112px` at `≥760px`).
- **Do** use `border: 0` plus filled surfaces and soft blue-tinted shadows (`0 2px 8px rgba(27, 79, 114, 0.05)` or `0 3px 12px rgba(27, 79, 114, 0.055)`) to lift white cards off the `#f1f5f5` mist ground.
- **Do** give card `−` and `+` buttons the exact same `#e6f0f5` pale-ice background and petrol icon color, paired with a `1.22rem` weight-800 `tabular-nums` count in a `min-width: 27px` slot.
- **Do** use solid `#f7c948` / `#4f3000` for Low badges and solid `#c83c2a` / `#ffffff` for Out badges everywhere, with `Low`/`Out` text on cards and `statusLabel()` ("Running low" / "Out of stock" / "In stock") in sheets.
- **Do** keep toasts on a white `#ffffff` surface with `var(--ink)` text, `var(--ice-soft)` Undo buttons with petrol text, and the floating shadow `0 8px 28px rgba(24, 36, 45, 0.16)`.
- **Do** style active bottom tabs and desktop sidebar links with `#e6f0f5` fill, bold (`800`) `#1b4f72` text, and `aria-current="page"`, and keep the `60×60px` petrol Scan square (`20px` radius, `-26px` lift, `0 0 0 5px var(--bg)` ring) in the center of the mobile bar.
- **Do** keep sticky headers cool-mist translucent (`rgba(241, 245, 245, 0.92)` + `blur(14px)`) with a plain `1.6rem` weight-800 wordmark and three round 44px white `.icon-btn.outlined` action buttons.
- **Do** set `color: var(--ink)` explicitly on sheets and `.sheet-body`, use ≥16px (`1rem`) `appearance: none` inputs, `touch-action: manipulation` on buttons and steppers, and `2px solid` petrol `:focus-visible` outlines with 2px offset.
- **Do** use inline SVG icons from `src/lib/icons.ts` via `Icon.svelte` with `currentColor` and explicit `aria-label` on icon-only buttons, and keep self-hosted Sofia Sans (`500–800`) precached for offline use.

### Don't:
- **Don't** put thin perimeter ("fingernail") borders on cards, tiles, pills, chips, inputs, or steppers — `1px` `--line-soft` (`#e8eff3`) is only for internal row/header dividers.
- **Don't** add left-side colored accent bars to rounded cards or boxes, indicator dots under active nav tabs, or eyebrow/kicker labels above headings.
- **Don't** use dark filled toast surfaces (dark blue, petrol, or charcoal) — the user explicitly rejected them in favor of white toasts with dark ink.
- **Don't** color `+` stepper buttons differently from `−` stepper buttons on pantry cards, and never drop `tabular-nums` from quantity counts.
- **Don't** use emoji or unicode symbols as icons in place of `Icon.svelte` inline SVGs — use the shared `plus`, `minus`, `barcode`, `cart`, and `search` SVGs for icon buttons and steppers.
- **Don't** reintroduce the old warm cream/green palette (`#f6f4ed` backgrounds or cream cards) or treat `--green` as green — `--green` is a legacy alias for petrol `#1b4f72`.
- **Don't** center the action-tile labels or force icon-left layouts on `.action-card`; the shipped pattern is a left-aligned icon above a left-aligned label (`align-items: flex-start; text-align: left`).
- **Don't** drop sheet input font sizes below `16px`, add native bevel borders (`appearance: none` required), or disable pinch-to-zoom on the viewport.
- **Don't** spread the camera HUD's mint/amber/cyan viewfinder colors or dark frosted-glass controls onto ordinary app pages or sheets.
