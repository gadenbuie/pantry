---
title: Invariants
description: Rules the project will not trade for any gain; read before changing behavior that could violate them.
---

# Invariants

These rules bind every change and are checkable in review. Rules marked **Planned** are agreed direction that the code does not satisfy yet.

- **No mandatory accounts or paid keys for local use; barcode-only external lookup.** Core scanning and local-only use must not require a third-party account or paid API key; shared sync requires each participating member to use an account they control (such as an AT Protocol PDS), and losing that account must never strand local data. External lookup services must receive only barcode/product queries — never personal pantry history.
- **Manual fallbacks remain available.** Manual barcode entry, photo-file decoding, and barcode-free manual items must stay available.
- **Household isolation by design — Planned.** Data, identity, and access rules must be scoped by household with explicit separation so opening the app to other families never leaks data or requires a rewrite. Shared household sync ships for one private household per Space with profile + account DID + Space URI scoping; broader multi-household onboarding for other families remains planned.
- **Shared stock changes are additive and never silently overwrite.** In shared pantry mode, quantity is derived by folding per-author stock-change movements in a deterministic order; concurrent offline changes from different members must converge instead of last-writer-wins replacing a single quantity. Undo reverses the specific movement it references and must not create stock when the original change had no effect. The shipped fold path (`src/lib/shared/fold.ts`, `src/lib/shared/view.ts`, and `buildSharedPantryView` in the shared repository) derives quantity from movements, verified by `tests/shared-fold.test.ts`, `tests/shared-convergence.test.ts`, and `tests/shared-invariant-evidence.test.ts` covering two-author concurrent positive and negative folds, clamping at zero, Put away batch idempotency, exact undo, and the shipped-path derivation check. See the [AT Protocol shared sync overview](./overviews/atproto-sync.md).
- **Borderless lift.** Cards, tiles, pills, chips, inputs, and steppers must not use thin perimeter ("fingernail") borders; separate surfaces with fills and soft blue-tinted shadows, keeping 1px hairlines only as internal row/header dividers. See the [design system overview](./overviews/design-system.md).
- **Quiet steppers and tabular counts.** On pantry cards, `−` and `+` buttons must share the same pale-ice fill and petrol glyph, and quantity counts must use tabular numerals in a fixed-width slot so item names never shift. See the [design system overview](./overviews/design-system.md).
