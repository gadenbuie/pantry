---
title: Product
description: Product vision, users, operating context, constraints, roadmap, and evidence for Pantry; read before changing product direction.
---

# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Primary (today and near term):** the people managing a household, each scanning from their own phone in a shared household. They scan while putting groceries away in the kitchen, when taking items out to cook or eat, and while standing in a store aisle checking what is already at home.
- **Secondary (potential future):** other families running or adopting the app, which would require clean household separation and per-household data isolation. Desktop browser use exists as a secondary surface, not the primary usage scene.

## Product Purpose

Pantry is a phone-first household pantry tracker that makes knowing what you have — and what you need to buy — nearly effortless. Success means scanning and confirming an item is faster than typing or thinking about it, stock counts stay trustworthy across all phones used by people managing the household, and low/out-of-stock filters plus usage pace answer "what should we buy?" while the grocery list itself only includes items the user explicitly picks.

## Positioning

Low-friction repeated barcode scanning (camera stays alive between scans, quantity defaults to 1, minimal decisions) paired with zero-account, privacy-respecting data handling and a genuinely reliable iOS + Android barcode experience. Local-only use runs without any cloud account; an optional shipped shared household pantry is backed by each member's AT Protocol Personal Data Server (PDS), with no Pantry-operated sync server, rather than a heavyweight subscription grocery platform. Local-only use remains account-free. Unlike general shopping-list or recipe apps, pantry stock truth from scanning is the core mechanism.

## Operating Context

- **In the kitchen, hands busy:** choosing Put away or Use first, scanning many items in a row, confirming or adjusting quantity, and resuming the camera without restarts. One-handed, forgiving touch targets and Undo matter more than dense information.
- **At the store:** Check mode (barcode icon in search) shows home stock without mutating it; the shopping list is shared or copied as plain text.
- **Hosting & network reality:** the installed PWA is live at the stable public HTTPS origin `https://pantry.grrrck.xyz/` (`/client-metadata.json` at the same origin) with an installable PWA shell cached by a service worker, so phones can install it and complete AT Protocol OAuth without LAN reachability constraints. Optional shared pantry data lives in each member's AT Protocol Space on their own PDS, not on the static host. Local-only use remains available over HTTPS on the household LAN from a home computer (`npm run lan` on port 8443 for personal data, `npm run dev:lan` on 5174 for isolated dev data), with a locally generated root CA trusted on phones.
- **Connectivity:** unknown barcode lookups need network access to Open Food Facts, while cached product details and offline app-shell loading keep previously seen items and scanning UI available offline.

## Capabilities and Constraints

- **Core workflows today:** Put away (Add), Use (clamped at 0 with exact reversal Undo, saving untracked items on first use), Check at the store, manual barcode entry, photo-file barcode decoding, manual barcode-free items, low/out/need filters, shopping list copy/share, 7-day totals and 4-week weekly pace, item detail/history, JSON backup/restore, and sample data.
- **Barcode & lookup rules:** UPC-A, EAN-13, and EAN-8 only, GS1 check-digit validation, 2 matching live reads within 1.5 s, dedupe after resume. Native `BarcodeDetector` on Android Chromium and lazy ZXing 1D elsewhere (especially iOS Safari) over one app-owned `MediaStream` that stays mounted behind the confirmation sheet. Open Food Facts v3.6 (`product_type=all`) lookup; cache true misses and hits, never network/rate-limit errors. Preserve user-typed names if lookup resolves later. Keep Open Food Facts attribution.
- **Storage today vs. target architecture:** Local-only data lives in `localStorage` on each browser origin and device (`pantry-dev-*` vs `pantry-prod-*` namespaces, iOS Home Screen containers separate from Safari tabs), moved between phones via JSON backup. Optional shared household sync is shipped: each member signs in with an atproto account on a PDS, writes to their own repo in a private AT Protocol Space, and the app caches/queues records in IndexedDB and folds members' records into one pantry view with offline convergence. Shared sync requires each participating member to have an atproto account on a PDS; local-only storage remains the account-free fallback and is untouched by shared mode. The shipped shared model is scoped by household (profile + account DID + Space URI); opening the app to other families/multiple households is still future work, so do not cut corners that would block clean multi-household isolation. Initial household access is private to invited members.
- **Architecture constraints:** Keep runtime dependencies minimal and architecture simple (currently Svelte 5 + TypeScript + Vite, with `@zxing/browser` / `@zxing/library` lazy-loaded). Pure logic and Node `node:test` unit tests stay dependency-light. Manual barcode, photo, and manual-item fallbacks must remain available.
- **Roadmap:** Shared multi-phone live pantry backed by an AT Protocol Space (private to one household, with local-only fallback and JSON export/restore) is shipped and live at the public origin. Remaining work, explicitly sequenced and not yet built:
  1. Grocery list support (extending beyond today's shareable restock text list).
  2. Recipes via [Cooklang](https://cooklang.org/) ("cook language"), leveraging the grocery-list foundation.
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

Durable product principles are canon in [principles.md](./principles.md).

## Accessibility & Inclusion

- Built for one-handed, mid-task phone use: large, forgiving touch targets (`min-height` ~44–48 px on controls), `touch-action: manipulation` and double-tap zoom prevention on buttons/steppers, and never disabling pinch-to-zoom globally.
- iOS-friendly inputs (≥16 px font size, `appearance: none`) to prevent focus zoom and native bevel borders; visible `:focus-visible` outlines.
- Semantic states (`aria-current="page"`, `aria-label` on icon-only buttons, explicit dark ink in sheets); no color-only status signaling (Low/Out badges carry text).
- No formal WCAG conformance target has been mandated yet; maintain good contrast and screen-reader labels as a baseline.
