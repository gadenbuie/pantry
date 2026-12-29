# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Primary (today and near term):** the owner and their spouse, each scanning from their own phone in a shared household. They scan while putting groceries away in the kitchen, when taking items out to cook or eat, and while standing in a store aisle checking what is already at home.
- **Secondary (potential future):** other families running or adopting the app, which would require clean household separation and per-household data isolation. Desktop browser use exists as a secondary surface, not the primary usage scene.

## Product Purpose

Pantry is a phone-first household pantry tracker that makes knowing what you have — and what you need to buy — nearly effortless. Success means scanning and confirming an item is faster than typing or thinking about it, stock counts stay trustworthy across both spouses' phones, and low/out-of-stock filters plus usage pace answer "what should we buy?" while the grocery list itself only includes items the user explicitly picks.

## Positioning

Low-friction repeated barcode scanning (camera stays alive between scans, quantity defaults to 1, minimal decisions) paired with zero-account, privacy-respecting data handling and a genuinely reliable iOS + Android barcode experience. Today that runs without any cloud account; the intended evolution is a lightweight household sync backend on Cloudflare's free tier rather than a heavyweight subscription grocery platform. Unlike general shopping-list or recipe apps, pantry stock truth from scanning is the core mechanism.

## Operating Context

- **In the kitchen, hands busy:** choosing Put away or Use first, scanning many items in a row, confirming or adjusting quantity, and resuming the camera without restarts. One-handed, forgiving touch targets and Undo matter more than dense information.
- **At the store:** Check mode (barcode icon in search) shows home stock without mutating it; the shopping list is shared or copied as plain text.
- **Hosting & network reality:** currently served over HTTPS on the household LAN from a home computer (`npm run lan` on port 8443 for personal data, `npm run dev:lan` on 5174 for isolated dev data), with a locally generated root CA trusted on phones and an installable PWA shell cached by a service worker. Planned evolution: hosted behind Cloudflare infrastructure (free tier initially) so both phones share live data without LAN reachability constraints.
- **Connectivity:** unknown barcode lookups need network access to Open Food Facts, while cached product details and offline app-shell loading keep previously seen items and scanning UI available offline.

## Capabilities and Constraints

- **Core workflows today:** Put away (Add), Use (clamped at 0 with exact reversal Undo, saving untracked items on first use), Check at the store, manual barcode entry, photo-file barcode decoding, manual barcode-free items, low/out/need filters, shopping list copy/share, 7-day totals and 4-week weekly pace, item detail/history, JSON backup/restore, and sample data.
- **Barcode & lookup rules:** UPC-A, EAN-13, and EAN-8 only, GS1 check-digit validation, 2 matching live reads within 1.5 s, dedupe after resume. Native `BarcodeDetector` on Android Chromium and lazy ZXing 1D elsewhere (especially iOS Safari) over one app-owned `MediaStream` that stays mounted behind the confirmation sheet. Open Food Facts v3.6 (`product_type=all`) lookup; cache true misses and hits, never network/rate-limit errors. Preserve user-typed names if lookup resolves later. Keep Open Food Facts attribution.
- **Storage today vs. target architecture:** Currently data lives in `localStorage` on each browser origin and device (`pantry-dev-*` vs `pantry-prod-*` namespaces, iOS Home Screen containers separate from Safari tabs), moved between phones only via JSON backup. **This does not yet deliver multi-phone live sync.** Moving to shared household sync (planned on Cloudflare free-tier infrastructure) is an agreed product direction. Do not cut corners that would block clean multi-household isolation later: model data and operations with explicit household scoping and separation in mind, even while initial access is private to two people.
- **Architecture constraints:** Keep runtime dependencies minimal and architecture simple (currently Svelte 5 + TypeScript + Vite, with `@zxing/browser` / `@zxing/library` lazy-loaded). Pure logic and Node `node:test` unit tests stay dependency-light. Manual barcode, photo, and manual-item fallbacks must remain available.
- **Roadmap (explicitly sequenced, not yet built):**
  1. Shared multi-phone live pantry on Cloudflare free-tier infrastructure (private to the owner and spouse first).
  2. Grocery list support (extending beyond today's shareable restock text list).
  3. Recipes via [Cooklang](https://cooklang.org/) ("cook language"), leveraging the grocery-list foundation.
  Until explicitly requested, do not pull recipes or meal planning forward ahead of this sequence.
- **Terminology:** Put away / Add, Use, Check (at the store), Need to buy / Low / Out, Weekly pace, Dev profile vs. Personal (prod) profile.

## Brand Commitments

- **Name:** Pantry (full title "Pantry · Scan & track" / "Pantry — Scan & Track"); manifest short name "Pantry". Existing jar icon (`public/icon.svg`, `public/icons/`) and PWA theme color `#f1f5f5`.
- **Voice & tone:** Plain, direct, practical kitchen language ("Put away", "Use an item", "What's in your kitchen" heritage); avoid gimmicky gamification or judgmental nudges. UI should explain itself through clear titles and obvious design rather than descriptive taglines under page headers.
- **Chosen visual world (replaced the first-pass cream/green design via Impeccable):** cool mist ground (`#f1f5f5`), enamel petrol (`#1b4f72`) and coral (`#c83c2a`) blocks with ice-blue (`#dce9ee` / `#e6f0f5`) fills, self-hosted Sofia Sans, Low badges in solid amber-gold and Out in solid coral; durable tokens and rules live in `DESIGN.md`. Toasts use a light white surface rather than a dark filled block. Preserved UI/accessibility constraints: no thin perimeter ("fingernail") borders on cards, pills, inputs, or steppers; active navigation as a filled tint with bold text and `aria-current="page"`; larger raised center Scan action in bottom nav; sheets always set explicit dark ink (`--ink`).

## Evidence on Hand

- Built-in sample pantry dataset (`loadDemo` in `src/lib/store.ts`) for exploring the app with realistic items and history.
- Brand icons and maskable PWA icons in `public/icon.svg` and `public/icons/`, plus `public/manifest.webmanifest` (theme colors updated to the cool mist ground).
- Self-hosted Sofia Sans variable WOFF2 files in `public/fonts/sofia-sans/` (precached for offline use).
- Project docs and verified research: `AGENTS.md`, `README.md`, and `docs/barcode-research.md` (barcode decoder and Open Food Facts lookup research with sources).
- **Absences (do not fabricate):** no external user research studies, analytics funnels, customer testimonials, press, or production usage benchmarks exist in the repo. Current priorities come from owner-reported household needs.

## Product Principles

1. **Scanning flow beats feature breadth:** protect the fast, camera-mounted Put away / Use loop above adding new surfaces or fields. Any new capability must not add decisions to the middle of scanning groceries away.
2. **Shared truth across both spouses' phones:** a pantry count is only trustworthy if both partners see the same stock. Architectural changes should move toward live household sync and away from device-siloed state, without breaking offline tolerance or fast local feedback.
3. **Household isolation by design, not retrofit:** start private to one household, but scope data, identity, and access rules cleanly around households so opening the app to other families never requires a painful rewrite or leaks one family's data to another.
4. **Earned simplicity over configuration:** minimize decisions without removing control (quantity defaults to 1, clamp at 0 with Undo, filters when needed). Keep manual fallbacks and user-typed names safe.
5. **Private and low-cost by default:** no mandatory third-party accounts or paid API keys for core scanning; favor Cloudflare free-tier primitives and Open Food Facts' keyless API, and only send barcode/product queries — not personal pantry history — to external lookup services.

## Accessibility & Inclusion

- Built for one-handed, mid-task phone use: large, forgiving touch targets (`min-height` ~44–48 px on controls), `touch-action: manipulation` and double-tap zoom prevention on buttons/steppers, and never disabling pinch-to-zoom globally.
- iOS-friendly inputs (≥16 px font size, `appearance: none`) to prevent focus zoom and native bevel borders; visible `:focus-visible` outlines.
- Semantic states (`aria-current="page"`, `aria-label` on icon-only buttons, explicit dark ink in sheets); no color-only status signaling (Low/Out badges carry text).
- No formal WCAG conformance target has been mandated yet; maintain good contrast and screen-reader labels as a baseline.
