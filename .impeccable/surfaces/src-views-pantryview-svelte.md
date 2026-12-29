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
- **OWN-WORLD:** Cool mist ground `#F1F5F5`, opaque petrol `#1B4F72` and deep coral `#C83C2A` buttons with ice-blue `#DCE9EE` Check button and `#E6F0F5` secondary fills; self-hosted Sofia Sans 500–800; soft blue-tinted shadows with no perimeter card borders; a frosted white bottom scan dock holding three equal 68px tactile enamel blocks with icon medallions and press-down depth, no raised center square.
- **STORY:** You open straight into the pantry and immediately see search, Low/Out counts, and items; header and search/filters stay pinned together as one frosted cool-mist bar while browsing so you can refine from anywhere in the list; the cart badge shows how many need restocking; tactile bottom dock keys launch the right scan mode in one thumb tap; Usage & activity is a deliberate detour from the top of Settings with a Back to pantry button.
- **FIRST VIEWPORT:** One sticky `.pantry-sticky` unit combining the cool-mist header ("Pantry" 25px/800 + three round buttons ordered manual add `+`, shopping cart with amber need-count badge, settings) with white search (ice barcode Check button) and counted pill filter chips (All, Need to buy with amber badge, Low, Out) — full-bleed mist cover, blur, and an `.is-stuck` shadow once scrolled; dev banner and results/sort row scroll away underneath; white item cards with quiet pale-ice `−`/`+` steppers, solid amber-gold Low and coral Out badges; fixed bottom scan dock with three 68px rounded-18px buttons (Put away petrol, Use coral, Check ice) with 31px icon medallions above 0.83rem labels.
- **FORM:** Pantry-First Dock refinement explicitly requested by the user on 2026-12-29 (supersedes the earlier round-2 Equal Trio lock: user rejected Pantry vs Usage top-level tabs, the raised center Scan between them, and the vertical space consumed by 100px action tiles). Seed lineage: 11c7e6a6cce51af2.
- **FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
