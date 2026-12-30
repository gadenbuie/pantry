# AGENTS.md — Pantry Scanner

## Product goals & priorities

Phone-first household pantry tracker built with Svelte 5, TypeScript, and Vite. Keep architecture simple and runtime dependencies minimal. The primary goal is low-friction scanning for someone in the middle of putting groceries away or using an item.

Core workflows:
- **Put away (Add):** choose Add first, scan repeatedly into a persistent Put away queue; repeated barcodes increment `count` instead of creating duplicate rows (require the code to leave the frame briefly before re-adding the same code). Opening queue review **stops and releases the camera** (scanning is done). Users step through queued items to confirm names/details/counts, review a summary, and add the whole batch atomically in one go — **Add all exits the scanner to Pantry**; **Back to scanner** / sheet close / Escape returns to the scanner and restarts the camera stream. Queue items, edits, and review index persist in `localStorage` until finalized or removed; closing the scanner or a crash never clears them. Scanner offers an **Undo** button next to the last-scan pill that decrements the last scanned queue item by 1 (or removes it at count 1) — never touches already-committed pantry stock. Shake-to-undo was intentionally removed (iOS motion-permission behavior was poor and the Undo button is sufficient); do not re-add motion listeners.
- **Use:** choose Use first, scan, confirm count, clamp at 0, and offer Undo. Scanning an untracked item in Use mode saves it and records that first use.
- **Check at the store:** launched via **Shop → Check** or the barcode icon in pantry search (`Check` mode); show home stock without mutating it unless Add/Use is tapped.
- **Planning & insights:** low/out filters, shareable shopping list built by **explicitly picking items** (never auto-populated from Low/Out), 7-day usage totals, 4-week weekly pace, item history, and JSON backup/restore. **Shopping pick mode** swaps card steppers `[-] N [+]` for `N [checkbox]` (`item.quantity` next to a native checkbox); tapping the card or checkbox toggles selection, the mobile scan dock is hidden in favor of a bottom `Done` / `View list` bar, and selections persist in `STORAGE_KEYS.shoppingList` (profile-namespaced selected item IDs). Cart badge shows selected list count, not low/out count.

User priorities: minimize decisions without removing control; touch targets should be large and forgiving; preserve user-typed names when product lookup resolves later. New items default `lowThreshold` to **0** (no Low warning; Out at 0 still applies) unless explicitly set — only enable Low warnings for specific items, and preserve existing items' thresholds on restock.

## Architecture & structure

- `src/App.svelte` — shell, desktop sidebar / mobile bottom nav, modal orchestration, opens `ScannerView`.
- `src/views/` — `PantryView` (shows pending scan-queue card when non-empty), `ScannerView` (owns camera + decoder; Add mode queues directly, releases camera during review and resumes on Back to scanner, Add all exits to Pantry; Use/Check use candidate sheet), `InsightsView`.
- `src/components/` — sheets, item detail/edit, confirmation adjustment (`AdjustSheet`), batch step-through (`QueueReviewSheet`), shopping list, settings, toasts, icons/images.
- `src/lib/pantry.ts` — pure logic: normalization, GS1 checksum, stock status, filters/sorting, usage averages, shopping text.
- `src/lib/store.ts` — Svelte store, localStorage persistence, CRUD, clamped adjustments, exact undo via reversal movements, idempotent `applyScanQueue` batch commit (tagged with movement `batchId`; on startup the queue loader checks `rawPantryHasBatch` against saved pantry JSON and drops an already-committed stale queue so a crash between pantry save and queue clear cannot double-apply).
- `src/lib/appWiring.ts` / `src/lib/appStartup.ts` — testable App auth/repository wiring controller (serialized launch-auth state sync, standalone handle/DID `AuthSessionService.signIn`, signed-out/shared auth recovery with known DID, Space/join activation, sign-out, restore retry) and startup invite deep-link/pending-recall planner with launch-auth-aware deferral and one-shot join-invite state helpers; `src/lib/settingsCopy.ts` holds local-only vs shared Settings storage/privacy/backup copy.
- `src/lib/repository/activeRepository.ts` — active repository coordinator selecting local-only storage vs a lazily created shared repository scoped by profile/account DID/Space URI; switches the published pantry/shopping view when session/Space changes, persists the active Space per profile (`STORAGE_KEYS.householdSpace`), keeps local storage untouched in shared mode (and shared cache/outbox untouched in local-only), falls back to local-only on sign-out/failure, exposes active mode/status and live seed/leave service adapters, and registers the shared scan-queue detector on activation. UI views/components use `activePantry`/`activeShoppingList` (async awaitable facades); legacy `pantry`/`shoppingList` local facades and tests stay unchanged.
- `src/lib/repository/sharedPantryRepository.ts` — shared-mode `PantryRepository` over the profile/account/Space cache: folds cached Space records into the pantry view and writes metadata/movements/picks through the outbox; `applyScanQueue` persists a durable per-batch plan under `batchPlanKey(scope, batchId)` with stable item keys/payloads, verifies completeness across cache/outbox on retry, enqueues only missing operations, treats planned metadata superseded by newer authored metadata as satisfied (never re-enqueueing or replaying stale metadata), repairs missing cache records from outbox entries, and exposes `isBatchCommitted` for the scan-queue detector hook. `src/lib/repository/sharedShoppingRepository.ts` implements `ShoppingListRepository` over shared pick records.
- `src/lib/scanQueue.ts` — persisted Put away scan queue (`STORAGE_KEYS.scanQueue`), barcode dedupe/count increments, user-typed name (`nameEdited`) and non-empty brand/size preservation during async OFF lookup, interrupted-lookup retry, review index persistence. Manual items without barcodes use unique `manual-*` keys so they do not merge. Local-only crash recovery reads saved pantry movements; shared mode can register `setSharedBatchDetector` to clear a stale queue on load once the repository confirms the whole batch committed, without changing local storage keys or local-only behavior.
- `src/lib/shoppingList.ts` — persisted shopping-list selection (`STORAGE_KEYS.shoppingList`, array of selected item IDs) with toggle/remove/clear and `selectedShoppingItems` (resolves only existing pantry IDs, out → low → ok then name). `ShoppingListSheet` lists only selected items; Settings "Clear" also clears it.
- `src/lib/lookup.ts` — Open Food Facts v3.6 lookup (`product_type=all`), in-flight dedupe, local cache. Only cache true product misses, never network/rate-limit errors; accept `success_with_warnings`.
- `src/lib/scanner.ts` — native Android Chromium `BarcodeDetector` + lazy ZXing 1D reader over one shared stream.
- `src/lib/profile.ts` — `dev` vs `prod` storage key namespaces (`pantry-dev-*` vs `pantry-prod-*`).

## Barcode & product lookup rules (researched decisions)

Do not casually swap in `html5-qrcode`, UPCitemdb trial, or native-only scanning. See `docs/barcode-research.md` for sources.
- iOS Safari lacks usable native `BarcodeDetector`; lazy ZXing 1D runs on iOS/other browsers. Lazy chunks are precached for offline scanning.
- Restrict to UPC-A/EAN-13/EAN-8, validate GS1 check digits, require 2 matching live reads, dedupe after resume. Own `MediaStream` and canvas loop; keep camera mounted behind confirmation sheet.
- Scan feedback: found items (in pantry or matched by OFF lookup) play a bright ascending chime (G5→C6) and a single short vibration; unmatched barcodes play a lower descending double tone (A4→Eb4) and a double vibration. Haptics fire even when sound is muted and are best-effort (`navigator.vibrate` is unavailable on iOS Safari). The sound toggle mutes tones only. Late/out-of-order lookup results must not play feedback after a newer scan.
- `ItemImage` keeps a filled `box` icon placeholder visible underneath product photos until `on:load` fades the photo in (never a blank white image box), with a corner spinner badge while the image downloads or `loading` (product lookup) is active.
- Manual barcode, photo-file decoding, and barcode-free manual items must remain available as fallbacks.
- Do not use UPCitemdb trial from browser code (CORS blocked). Keep Open Food Facts attribution in Settings.

## Storage profiles & LAN HTTPS

Data lives in **browser localStorage on the device running the UI**, not on the file server. Pantry data, lookup cache, pending Put away scan queue, and shopping-list picks each use profile-namespaced keys (`pantry-dev-*` vs `pantry-prod-*`); Settings "Clear" resets pantry data, the pending queue, and shopping-list picks. Browsers partition localStorage by exact origin (`scheme + host + port`) and iOS Home Screen apps can have separate containers from Safari tabs.

- `npm run dev` / `npm run dev:lan` → **dev profile**, fixed port **5174** (strict), keys `pantry-dev-*`, amber Dev data banner. Port 5173 belongs to an unrelated local project.
- `npm run lan` → builds production and serves **personal/production profile**, fixed port **8443** (strict), keys `pantry-prod-*`, includes PWA service worker.
- `scripts/lan-cert.mjs` manages a local root CA and IP/DNS SAN server certs in `.lan-certs/` (gitignored, keys `0600`, reissues server cert when SANs change). Only public `Pantry-Local-RootCA.crt` may be served (`/lan-root-ca.crt`); middleware and `fs.deny` block private keys/certs. Never commit certificates or keys.

## UI & accessibility conventions

- Visual world (chosen via Impeccable, documented in `DESIGN.md` and `.impeccable/design.json`): cool mist ground (`#f1f5f5`), enamel petrol (`#1b4f72`) and coral (`#c83c2a`) action blocks with ice-blue (`#dce9ee` / `#e6f0f5`) secondary fills, self-hosted **Sofia Sans** (`public/fonts/sofia-sans/`), white cards, Low badges in solid amber-gold (`#f7c948`) and Out in solid coral (`#c83c2a`). Toasts use a **light white surface** with dark ink text (not a dark filled surface).
- **No thin perimeter (“fingernail”) borders** on cards, pills, inputs, or steppers. Use filled surfaces and soft blue-tinted shadows; keep focus-visible outlines. No left-side accent bars on rounded cards, no eyebrow/kicker labels above headings.
- Pantry is a single dedicated screen, not a tab. On mobile, the fixed bottom bar is a **3-button action dock** (`Put away` petrol, `Use` coral, `Shop` ice with `cart` icon) — 68px rounded-18px tactile blocks with a soft top sheen, soft inner depth shadow, icon medallion above label, and press-down travel — with no raised center button and no Pantry/Usage tabs; on desktop `Put away` / `Use an item` / `Shop` live in the left rail. **Shop** opens a `Sheet` (`shop-menu-sheet`) with two options: **Plan** (switches to Pantry view and turns on `pickMode` via bound `pickingShopping`) and **Check** (`startScan('check')`).
- Header + filter chips live together in one sticky `.pantry-sticky` container (`top: 0`, `rgba(241,245,245,0.96)` + blur, soft shadow toggled via IntersectionObserver `.is-stuck`); results/sort row and dev banner scroll beneath it. Header action order is **manual add (`+`), search (when pantry non-empty), shopping cart (with amber selected-count badge when shopping list is non-empty), settings** from left to right. Search is **collapsed by default** so the search bar doesn't take permanent vertical space: tapping the header search icon (keeps the `search` magnifying-glass icon and switches to an ice-blue active fill while open) expands an auto-focused `.search-box` row above the filter chips inside `.pantry-sticky`; closing via the header button or Escape clears `query` and collapses the row. Low/Out counts sit in the filter chips (no separate restock banner). Pick mode is entered via **Shop → Plan** or **Add/remove items** in `ShoppingListSheet` (no extra pick banner or Stop picking toggle — the bottom `Done` / `View list` bar handles exiting). `ShoppingListSheet` ends with a 2-button row pairing `Scan groceries` (left, `onScanAdd`) and `Add/remove items` (right, `onPickItems`).
- **Usage & activity is an advanced sub-page**, opened from the top row of `SettingsSheet` (not top-level nav); it shows a Back to pantry button in its header and hides the mobile scan dock. Keep item-level pace and history in `ItemSheet`. Active navigation uses a clear filled tint + bold text (no extra indicator dots); expose `aria-current="page"`.
- Sheets always set explicit dark ink text (`--ink`) so white-on-white cannot inherit from dark scanner UI.
- Keep `touch-action: manipulation` and `dblclick` prevention on buttons/quantity controls so rapid iOS taps neither zoom nor get swallowed; never disable pinch-to-zoom globally.
- Inputs on iOS use ≥16px font size and `appearance: none` to avoid focus zoom and native bevel borders.

## Documentation & work tracking (seams)

- Canon (vision, principles, invariants) lives in `docs/design/`; start at `docs/design/index.md`. Only the operator changes canon. Root `PRODUCT.md` and `DESIGN.md` are symlinks to `docs/design/vision.md` and `docs/design/overviews/design-system.md` for Impeccable compatibility.
- Design overviews (memory of the current system; verify against code and tests) live in `docs/design/overviews/`.
- Proposals live in `.agents/proposals/` and plans in `.agents/plans/`; work starts only when a proposal is accepted or from a direct operator request.
- Keep short-lived notes in `_dev/notes/`, the scratch pad for experiments and background; it is untracked scratch, not shared memory.
- `.agents/seams.json` is the machine-readable record of the documentation homes. You can use the seams CLI to browse and search them: `seams list`, `seams find <query>`, and `seams read <path>`. If `seams` is not on your PATH, use `npx @grrrck/seams` or read the files directly. Run `seams quickstart` for a short introduction.
- Track work in kata (project `pantry`, bound by `.kata.toml`); follow `.agents/skills/seams-track/SKILL.md` and pass `--agent` to kata commands. Search before creating, keep one status source, and close only on evidence.
- Respect `.gitignore`: never force-add a document it ignores. Run `npx @grrrck/seams check` to validate seams frontmatter, manifest, links, and index coverage.

## Routing, review, and landing conventions (seams-route)

For `/seams-route` runs in this repository, these operator preferences override the skill defaults:
- **Model/tier mapping:** use the router's own model for every subagent. `low` uses low thinking/reasoning effort; `medium` uses high thinking. Do not switch models by tier unless the operator asks.
- **No roborev:** this project does not use roborev. Select the `review-subagent.md` review protocol; never select the roborev review role files.
- **Fresh same-tier reviews:** every review is done by a fresh agent using the work item's profile tier (no automatic one-tier reviewer bump). Container/epic landing reviews use the same model/tier mapping without escalating solely because it is a review.
- **Leaf subtasks:** epic leaf subtasks get minimal, focused reviews of the task diff against its acceptance criteria and canon. Run only scoped, targeted tests for the changes made in that task; do not run the full suite during leaf work.
- **Container and epic landings:** landing a container slice or an epic requires a complete review of the whole slice/epic diff and a complete test run: `npm run check`, `npm test`, `npm run build`, `npx @grrrck/seams check`, plus UI mobile/desktop sanity checks where applicable. Fix findings and rerun before landing.
- **Landing and closure:** once the complete review and full checks pass, land the epic's integration branch on `main` and close the kata items with evidence (commit SHA, review result, and test commands/results). Containers land as one slice merge on the epic integration branch; the epic lands on `main` after all children land and full verification passes.

## Verification & commits

```bash
npm run check   # svelte-check, must pass with zero warnings
npm test        # node:test unit tests
npm run build   # verifies PWA asset manifest and lazy chunks
npx @grrrck/seams check   # seams frontmatter, manifest, links, index coverage
```

For UI changes, also sanity-check mobile (~390×844) and desktop widths. Keep tests pure Node (`tests/*.test.ts`); do not add heavyweight test dependencies for simple logic.

**Commit atomically when completing tasks** (user standing request). Stage all related changes in one commit and leave a clean working tree. If 1Password SSH signing fails, use a scoped `git -c commit.gpgSign=false commit ...` without altering global Git config. Do not stop the running LAN dev server on 5174 unless asked.
