---
title: Design & Decisions
description: Index of Pantry canon and design overviews; start here to find what governs a change.
---

# Design & Decisions

## Canon

Canon records the project's intent and rules and changes only with the operator's approval.

- [Product vision](./vision.md) — users, purpose, operating context, constraints, roadmap, and evidence.
- [Product principles](./principles.md) — durable product trade-offs.
- [Invariants](./invariants.md) — rules the project will not trade for any gain.

## Design overviews

- [Design overviews index](./overviews/index.md) — maintained explanations of the current system.
- [AT Protocol shared pantry sync (in progress)](./overviews/atproto-sync.md) — design contract and current status for the optional shared household pantry on AT Protocol Spaces: records, deterministic fold/undo, offline outbox, OAuth/invites, active repository mode switching, foreground sync triggers/flusher/pull wiring, privacy, backup/exit, and lexicon/origin authority; active mode switching, UI wiring, standalone sign-in, startup invite links, shared backup restore, new-Space re-seed, and shared-mode foreground sync triggers are current behavior, while live PDS verification remains planned.

## Related context

- Root `PRODUCT.md` and `DESIGN.md` are symlinks to the vision canon and design-system overview above for Impeccable compatibility.
- [Barcode and lookup research](../barcode-research.md) — sources and rejected options behind scanning and product lookup.
