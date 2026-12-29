---
version: 1
slug: "src-views-pantryview-svelte"
primary_target: "src/views/PantryView.svelte"
related_targets: ["src/App.svelte","src/app.css","src/views/InsightsView.svelte"]
---

# Pantry main surface brief

- **Scope:** Pantry-first refinement of the enamel world: Pantry becomes a single dedicated screen with a compact bottom scan dock and Usage tucked under Settings, built code-led in Svelte. Preserves cool mist / petrol / coral / ice palette, Sofia Sans, borderless surfaces, quiet steppers, and sheets.
- **Mode:** Operate
- **Audience & job:** Household partners on phones in a bright kitchen mid-task: review what's in the pantry, find what's low or out, build/share a shopping list, nudge counts by hand, or start Put away / Use / Check scanning without giving up screen space to large mode tiles or a Usage tab.
- **Constraints:** Preserve all workflows and fallbacks (Put away / Use / Check, manual barcode, photo decode, manual items, undo toasts, filters/sort/search, shopping list, Usage stats/history reachable from Settings → Usage & activity, JSON backup, settings). Bright surfaces, generous touch targets, not cramped, not sparse, not loud. No perimeter card borders, no side bars on rounded boxes, no eyebrow kickers.

## Direction contract

- **THESIS:** Pantry is an open enamel shelf, not a tabbed decision dashboard: search, counted low/out filters, and item cards own the screen, while Put away, Use, and Check sit as three explicit thumb-reach buttons in a compact bottom scan dock.
- **OWN-WORLD:** Cool mist ground `#F1F5F5`, opaque petrol `#1B4F72` and deep coral `#C83C2A` buttons with ice-blue `#DCE9EE` Check button and `#E6F0F5` secondary fills; self-hosted Sofia Sans 500–800; soft blue-tinted shadows with no perimeter card borders; a flat-bottomed white translucent scan dock with three equal 54px buttons and no raised center square.
- **STORY:** You open straight into the pantry and immediately see search, Low/Out counts, and items; the cart icon badge shows how many need restocking and opens the shareable shopping list; bottom dock buttons launch the right scan mode in one thumb tap; Usage & activity is a deliberate detour from the top of Settings with a Back to pantry button.
- **FIRST VIEWPORT:** Sticky cool-mist header with "Pantry" wordmark (25px, 800) and three round icon buttons (shopping cart with amber need-count badge, manual add, settings); immediately below (after dev banner when in dev profile) white search field with ice-blue barcode Check button, counted pill filter chips (All, Need to buy with amber badge, Low, Out), results count + sort row, and white item cards with quieter matched pale-ice `−` and `+` buttons (fixed-width tabular counts) plus solid amber-gold Low and coral Out badges; fixed white bottom scan dock with equal Put away (petrol), Use (coral), Check (ice) 54px buttons. No large top tiles, no restock banner, no bottom tabs.
- **FORM:** Pantry-First Dock refinement explicitly requested by the user on 2026-12-29 (supersedes the earlier round-2 Equal Trio lock: user rejected Pantry vs Usage top-level tabs, the raised center Scan between them, and the vertical space consumed by 100px action tiles). Seed lineage: 11c7e6a6cce51af2.
- **FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
