---
version: 1
slug: "src-views-pantryview-svelte"
primary_target: "src/views/PantryView.svelte"
related_targets: ["src/App.svelte","src/app.css","src/views/InsightsView.svelte"]
---

# Pantry main surface brief

- **Scope:** App-wide visual world replacement (Pantry main screen primary, shell/bottom navigation, Usage view, sheets harmonized), built code-led in Svelte.
- **Mode:** Operate
- **Audience & job:** Household partners on phones in a bright kitchen mid-task, needing one-tap entry to Put away, Use, or Check, plus fast manual stock adjustments and restock scanning.
- **Constraints:** Preserve all workflows and fallbacks (Put away / Use / Check, manual barcode, photo decode, manual items, undo toasts, filters/sort/search, shopping list, Usage stats/history, JSON backup, settings). Bright surfaces, generous touch targets, not cramped, not sparse, not loud. No perimeter card borders, no side bars on rounded boxes, no eyebrow kickers.

## Direction contract

- **THESIS:** Pantry is a three-door decision surface: Put away, Use, and Check sit as one equal row of enamel tiles that get you into the right mode in a single thumb tap, refusing the generic stacked-card grocery dashboard.
- **OWN-WORLD:** Cool mist ground `#F1F5F5`, opaque petrol `#1B4F72` and deep coral `#C83C2A` blocks with ice-blue `#DCE9EE` secondary fills; self-hosted Sofia Sans 500–800; soft blue-tinted shadows with no perimeter card borders; a larger raised petrol Scan square in the bottom tab bar.
- **STORY:** You see three clear next moves and what needs restocking; you tap once to start the right scan, and you can immediately search, filter, or nudge counts by hand with Undo.
- **FIRST VIEWPORT:** Sticky cool-mist header with "Pantry" wordmark (25px, 800) and three round icon buttons (shopping list, manual add, settings); directly below a 3-column grid of equal ~100px rounded-18px tiles (petrol Put away, coral Use, ice-blue Check) with icon above label; a compact white restock row; white search field with ice-blue barcode button; pill filter chips; white item cards with quieter matched pale-ice `−` and `+` buttons (fixed-width tabular counts), solid amber-gold Low badges, and deep coral solid Out badges; bottom bar with a 60px raised petrol Scan square between Pantry and Usage tabs.
- **FORM:** User-locked Equal Trio arrangement (round-2 pick card of the four-card enamel blend hand after user steer on round 1, chosen on the decision page), seed:11c7e6a6cce51af2.
- **FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
