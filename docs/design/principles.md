---
title: Product Principles
description: Durable product trade-offs that guide choices; read before proposing features or architecture.
---

# Product Principles

1. **Scanning flow beats feature breadth:** protect the fast, camera-mounted Put away / Use loop above adding new surfaces or fields. Any new capability must not add decisions to the middle of scanning groceries away.
2. **Shared truth across both spouses' phones:** a pantry count is only trustworthy if both partners see the same stock. Architectural changes should move toward live household sync and away from device-siloed state, without breaking offline tolerance or fast local feedback.
3. **Household isolation by design, not retrofit:** start private to one household, but scope data, identity, and access rules cleanly around households so opening the app to other families never requires a painful rewrite or leaks one family's data to another.
4. **Earned simplicity over configuration:** minimize decisions without removing control (quantity defaults to 1, clamp at 0 with Undo, filters when needed). Keep manual fallbacks and user-typed names safe.
5. **Private and low-cost by default:** no mandatory third-party accounts or paid API keys for core scanning; favor Cloudflare free-tier primitives and Open Food Facts' keyless API, and only send barcode/product queries — not personal pantry history — to external lookup services.
