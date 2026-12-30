---
title: Invariants
description: Rules the project will not trade for any gain; read before changing behavior that could violate them.
---

# Invariants

These rules bind every change and are checkable in review. Rules marked **Planned** are agreed direction that the code does not satisfy yet.

- **No mandatory accounts or paid keys; barcode-only external lookup.** Core scanning must not require a third-party account or paid API key, and external lookup services must receive only barcode/product queries — never personal pantry history.
- **Manual fallbacks remain available.** Manual barcode entry, photo-file decoding, and barcode-free manual items must stay available.
- **Household isolation by design — Planned.** Data, identity, and access rules must be scoped by household with explicit separation so opening the app to other families never leaks data or requires a rewrite. Planned while shared household sync is not yet built.
- **Borderless lift.** Cards, tiles, pills, chips, inputs, and steppers must not use thin perimeter ("fingernail") borders; separate surfaces with fills and soft blue-tinted shadows, keeping 1px hairlines only as internal row/header dividers. See the [design system overview](./overviews/design-system.md).
- **Quiet steppers and tabular counts.** On pantry cards, `−` and `+` buttons must share the same pale-ice fill and petrol glyph, and quantity counts must use tabular numerals in a fixed-width slot so item names never shift. See the [design system overview](./overviews/design-system.md).
