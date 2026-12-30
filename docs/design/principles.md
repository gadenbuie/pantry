---
title: Product Principles
description: Durable product trade-offs that guide choices; read before proposing features or architecture.
---

# Product Principles

1. **Scanning flow beats feature breadth:** protect the fast, camera-mounted Put away / Use loop above adding new surfaces or fields. Any new capability must not add decisions to the middle of scanning groceries away.
2. **Shared truth over device silos:** a pantry count is only trustworthy if everyone in the household sees the same stock. Prefer architecture that moves toward live household sync over per-device state, without giving up offline tolerance or fast local feedback.
3. **Earned simplicity over configuration:** minimize decisions without removing control—default quantities to 1, clamp at 0 with Undo, reveal filters when needed—and preserve user-typed names when later lookup adds details.
4. **Private and low-cost before convenience:** prefer keyless, free-tier, and local-first options such as Cloudflare's free tier and Open Food Facts' keyless API over paid or account-bound alternatives. When shared sync needs an account, prefer user-owned, portable accounts on free public infrastructure (such as an AT Protocol PDS) over a subscription or a Pantry-operated account store; core scanning and local-only use stay account-free. Hard account and external-query limits live in [invariants.md](./invariants.md).
