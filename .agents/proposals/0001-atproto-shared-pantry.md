---
title: AT Protocol-backed shared pantry
description: Proposal to replace the planned Cloudflare-hosted pantry sync with an optional shared household Space on AT Protocol (atproto), keeping local-only use account-free.
status: accepted
created: 2026-12-29
source: Operator request, synthesizing an AT Protocol Spaces research report (December 2026).
---

# Proposal: AT Protocol-backed shared pantry

Accepted on 2026-12-29

- **Related:** [Product vision](../../docs/design/vision.md) (positioning, hosting, storage, roadmap), [principles](../../docs/design/principles.md) 2 and 4, [invariants](../../docs/design/invariants.md) (no mandatory accounts, household isolation), [barcode and lookup research](../../docs/barcode-research.md) (unaffected).

## Summary

Make the shared multi-phone pantry an optional **AT Protocol Space** shared by the people managing a household. Each person's scans, uses, edits, undos, and shopping-list picks are written as records to their own Personal Data Server (PDS), and each phone keeps an offline cache and folds the household's records into one pantry view. Using shared sync requires each participant to have an atproto account on a PDS; local-only use, account-free scanning, manual entry, JSON backup, and the existing scanner experience stay available without one.

## Motivation

Today Pantry data lives entirely in `localStorage` on each device and origin: the pantry store holds mutable item quantities and a local movement list keyed by random item IDs, and the pending Put away scan queue and shopping-list picks are separate local keys. The two phones never exchange data; JSON backup export/import is the only transfer path. The README and storage code confirm that the static server only serves app files and that clearing or switching browser origins loses the local view.

The canon already names shared multi-phone live sync as roadmap item 1, planned as a Cloudflare free-tier household backend. That path would require Pantry to operate a sync server, database, and account or invite system. AT Protocol Spaces offer a permissioned shared data container without a Pantry-operated sync server, and each member's data stays in a repository they control. At the same time, atproto is account-backed for sync and is not a single shared mutable database, so adopting it changes product guarantees, canon, hosting, and onboarding in ways the operator should decide explicitly.

## Proposed direction (recommendation, not yet agreed)

### 1. Shared household Space, optional and private

- A household pantry maps to one **Space** (`at:space/{authority}/{spaceType}/{skey}`) created by one member, who becomes the Space authority.
- The authority sets a non-public policy (`publicRead: false`, `publicWrite: false`, optionally restricting `allowedApps` to Pantry's OAuth client) and adds the other member's DID with read/write access. Spaces are not broadcast to the global atproto firehose.
- Each member writes records **only to their own PDS repository** within the Space. There is no Pantry-owned shared database; the client reads the Space's writer set and folds those records into the household view.
- Syncing is opt-in in Settings. The default and fallback remain local-only storage with no account. Signing out or losing connectivity leaves the local pantry usable.

### 2. Record model: stable item metadata plus append-only stock events

Because atproto records are per-author and last-writer-wins per record key, a single mutable `quantity` field would silently overwrite concurrent offline scans from the two phones. The proposed model instead separates identity/metadata from stock changes:

- **Item metadata:** per-author record keyed by a stable logical item key — `bc-{normalizedBarcode}` for barcoded items so both members deterministically refer to the same item without a coordinator, and a TID/ULID-style key for barcode-free manual items. Holds name, brand, size, image URL, barcode, and low threshold. Metadata edits merge deterministically (last-writer-wins with author/key tie-break); user-typed names are preserved over later Open Food Facts enrichment, matching current behavior.
- **Stock movements:** append-only records keyed by TID, carrying item key, item name snapshot, delta, timestamp, source (`scan`, `manual`, or `undo`), optional `batchId`, and optional `undoOf` reference. A Put away review commit writes its movements under one `batchId`; a batch marker record may make idempotency checks cheap. The existing scan-queue crash-recovery guarantee is preserved: finalizing the same queue batch twice is a no-op.
- **Shopping picks:** explicit-pick-only records keyed by item key (`selected` plus timestamp), so both members see the same explicitly picked shopping list. Nothing is auto-added from Low/Out, preserving the existing product rule.
- **Derived quantity:** quantity is never edited in place. It is computed by sorting all movements for an item key deterministically (timestamp, author DID, record key) and folding `clamp(qty + delta, 0, 9999)`. Concurrent offline uses both clamp at zero and converge. Usage totals, weekly pace, Low/Out status, and item history are derived from the same folded state.
- **Exact Undo:** Undo references the movement it reverses and cancels that movement's effective effect in the fold rather than blindly adding the opposite delta. A use that had no effect because stock was already zero stays a no-op when undone and cannot create stock.
- **History retention:** quantity depends on the movement log, so older movements cannot be pruned arbitrarily across two repositories. In shared mode, retain the movement history in the PDS and cap only local UI/index windows if needed; safe compaction would require a separately designed snapshot/checkpoint. The existing 10,000-movement local cap cannot simply discard movements in shared mode.

### 3. Offline-first client and sync

- Local browser storage moves to IndexedDB for cached Space records and a durable outbox of pending creates/puts/deletes; the existing persisted Put away scan queue (including camera release/resume and batch recovery) stays intact.
- Scan/use/check feedback stays immediate and local-first. Outbox writes are flushed on app launch, `online`, and `visibilitychange`; because installed iOS PWAs lack background sync, foreground events are the reliable trigger.
- Remote changes are pulled on app launch, foregrounding, `online`, a gentle foreground interval (about 30–60 seconds), and optional pull-to-refresh. There is no global firehose for Spaces and no server required for v1.
- A storage/repository boundary isolates atproto calls from pure pantry logic and Svelte UI, so local-only mode and a future alternative backend remain possible without rewriting workflow logic.
- Existing barcode scanning, manual barcode entry, photo-file decoding, manual barcode-free items, Check mode, and product lookup remain unchanged.

### 4. Sign-in, invitation, and seeding

- Members sign in through atproto OAuth 2.1 from the browser using the official browser OAuth client (PKCE, DPoP, PAR), with a publicly hosted `client-metadata.json` URL as the OAuth `client_id`. Scope requests are limited to the Pantry Space lexicon/authority needed for the member's role.
- Only the Space authority can add members. The invite UX therefore needs a two-step handshake: an invite link/QR or DID exchange lets the second member sign in and share their DID, and the authority approves the addition while signed in.
- First-run seeding: when the authority creates a Space, if the local pantry has items, offer to seed the household pantry with them (or leave it empty). When a second member joins with local items, offer to merge them into the shared pantry or start from the shared pantry. Starting fresh must not silently discard local data.
- Every member who uses shared sync needs an atproto account on a PDS (for example Bluesky or any compatible PDS). Creating an account is not required for local-only use.

### 5. Publishing identities and lexicons (correction to the research report)

- `client-metadata.json` is a plain static JSON file hosted at a public HTTPS URL; it is not the lexicon store.
- Lexicons are **records in an atproto repository** under the `com.atproto.lexicon.schema` collection, not files fetched from a website. They are discovered through a DNS TXT record such as `_lexicon.<domain>` pointing at the publishing account's DID. A Space type lexicon and its record lexicons must be published and resolvable before OAuth `space:` scopes for them will succeed.
- Lexicon NSIDs are reverse-DNS identifiers under a domain the operator controls. The operator controls `grrrck.xyz` and will use `pantry.grrrck.xyz` as the lexicon authority, yielding NSIDs such as `xyz.grrrck.pantry.item`, `xyz.grrrck.pantry.movement`, `xyz.grrrck.pantry.shoppingPick`, and `xyz.grrrck.pantry.space`. These resolve through a DNS TXT record at `_lexicon.pantry.grrrck.xyz` pointing at the DID of the account that publishes the schema records.
- Schema publishing happens once, by the app owner/namespace authority, for everyone. Individual users and household members do not publish schemas or need their own domains; they only need atproto accounts to hold pantry records. Each household still creates its own Space instance through its own member authority.
- The lexicon authority subdomain does not need to serve schemas over HTTP; it needs only the DNS TXT record, plus DNS/hosting for the app and `client-metadata.json` if the same subdomain is used as the public app origin. Published schemas are public identifiers and are effectively permanent (compatible changes only; breaking changes need new NSIDs), so optional fields should not be required so schemas can evolve.

### 6. Portability and exit

- JSON backup export/import continues to cover the folded shared pantry and remains usable offline.
- Each member's records remain in their own PDS. If the authority account deactivates or leaves, the Space may stop being usable, but a member can still export their own records and seed a new Space. Records authored only by an unavailable member may no longer be readable, so export/re-seed is the recovery path rather than a server-side backup.

### Costs, risks, and limitations

- **Spaces public beta:** the API may change. Keep all space/lexicon client calls behind the repository boundary; keep local-only mode working if auth or sync fails.
- **iOS installed PWA OAuth:** installed home-screen apps have isolated storage from Safari, and OAuth redirects must return to the exact PWA origin/callback. Test end-to-end from an installed iPhone PWA early; handle client initialization on every launch; fall back to local-only if sign-in is unavailable.
- **Account and authority friction:** both members need an atproto account, and adding a member requires the authority to be online/signed in. There is no public multi-household signup in scope.
- **Sync freshness:** foreground polling means the other phone may be up to tens of seconds behind and there are no push notifications. Sub-second updates or Web Push would require an optional server (for example a small Cloudflare Worker/AppView), which is not part of v1.
- **Privacy boundary:** a non-public Space is not on the public firehose, but household records are stored on the chosen PDS host, which can read them; no end-to-end encryption is proposed. Pantry data is therefore shared with a PDS provider rather than staying solely on the two devices.
- **No automatic merge for independent manual items:** barcoded items merge by barcode; two barcode-free manual items created independently on each phone have different keys and may appear as duplicates until edited/cleaned up.
- **Metadata clock skew:** last-writer-wins metadata edits use device timestamps with deterministic tie-breaks; skewed clocks can prefer one member's edit. Quantity never uses last-writer-wins.

## Options considered

- **A. AT Protocol Space (recommended):** no Pantry-operated sync server; data is member-owned and portable; per-author append-only movements avoid silent quantity overwrites. Costs: optional per-member PDS accounts, OAuth and lexicon/DNS publishing, eventual polling sync, public-beta API risk, and PDS-host trust.
- **B. Cloudflare-hosted sync backend (current canon direction):** a single shared database, simpler invite-code accounts and conflict handling, and room for Web Push/WebSocket. Costs: Pantry operates and secures a server/database and account store; household data is not member-owned; offline conflict handling still needs an explicit model.
- **C. One shared atproto account/repository for the household:** simpler single-writer data model, but both phones share credentials, actions cannot be attributed to a member, and account recovery/access becomes fragile. Not recommended.
- **D. Stay local with JSON backup:** no accounts or infrastructure, but fails the shared-truth principle and keeps the current manual transfer workflow.

## Agreed

- **Lexicon authority domain.** Use `pantry.grrrck.xyz` (under the operator-owned `grrrck.xyz`) as the lexicon authority domain, giving Pantry NSIDs under `xyz.grrrck.pantry.*`. The app owner publishes the schemas once for all users; users and household members do not publish schemas or own domains.
- **Public app origin and static hosting.** Use `https://pantry.grrrck.xyz/` as the stable public origin for the Pantry PWA and OAuth client metadata, served as a static site by GitHub Pages from the Pantry repository. No runtime server is introduced; the LAN server remains for local-only and development use.
- **AT Protocol as the sole shared-sync mechanism.** Shared sync is backed only by an AT Protocol Space; the Cloudflare-hosted sync database is not being pursued at this time, and no Pantry-operated fallback sync backend is planned.
- **Account prerequisite for shared sync.** Using shared sync requires each participating household member to have an atproto account on a PDS (for example Bluesky or any compatible PDS) and to be added to the household Space by its authority. Local-only use remains the default/fallback and stays account-free; no account is required unless someone turns on shared sync.
- **Polling-only sync freshness for v1.** Phones refresh shared state on app launch, foregrounding, `online`, a gentle foreground interval of about 30–60 seconds, and optional pull-to-refresh. No Pantry-operated server, Web Push, WebSockets, background sync, or sub-second real-time updates are part of v1; the other phone may be tens of seconds behind while both are open and no notifications are sent.
- **PDS-host privacy boundary accepted.** Shared records live in a non-public Space hosted on each member's chosen PDS; it is not on the public firehose or public to the internet, but the PDS provider can read the stored records. The household can choose which PDS to use. No client-side end-to-end encryption is required for v1; if desired later, that would be a separate proposal/design.

### Hosting and domain setup details

So the setup is not forgotten:

- **GitHub Pages custom domain:** in the Pantry repository, set Pages custom domain to `pantry.grrrck.xyz`.
  - If Pages deploys from a branch, keep a root `CNAME` file containing only `pantry.grrrck.xyz` in the published output and ensure builds do not overwrite it.
  - If Pages deploys via a custom GitHub Actions workflow, the repository's Pages custom-domain setting is used directly; a `CNAME` file is not required and is ignored.
  - A GitHub Pages site has one custom domain (apart from the special apex/`www` redirect pairing). Check that no other Pages site already claims `pantry.grrrck.xyz`.
- **DNS:** add an explicit CNAME record `pantry.grrrck.xyz → <github-username>.github.io` (not the repository name, not `*.pages.github.io`). Prefer this explicit record even if a wildcard `*.grrrck.xyz` record already points at GitHub Pages; GitHub warns that wildcard DNS increases domain-takeover risk. If Cloudflare proxying is used, start with the record DNS-only while GitHub verifies the domain and provisions its certificate; the entries do not conflict with the separate lexicon TXT record.
- **Domain verification:** verify `grrrck.xyz` in the GitHub account's Pages settings by adding and retaining the generated TXT record `_github-pages-challenge-<github-username>.grrrck.xyz`. Verifying the apex covers immediate subdomains such as `pantry.grrrck.xyz` and prevents takeover if the Pages site is later removed or disabled.
- **HTTPS:** after DNS points at GitHub Pages and GitHub provisions its certificate, enable **Enforce HTTPS** (certificate issuance can take up to an hour, occasionally longer). Verify with `dig pantry.grrrck.xyz` that the CNAME points at `<github-username>.github.io`.
- **PWA and OAuth URLs:** serve the app from the subdomain root, not a repository subpath, so the manifest/service-worker scope and OAuth redirect URIs stay simple. `client-metadata.json` is a static file at the same origin, for example `https://pantry.grrrck.xyz/client-metadata.json`; that URL is the OAuth `client_id`, with redirect URIs on the exact `https://pantry.grrrck.xyz/` origin. Treat this origin as stable once phones install the PWA because browser storage is origin-scoped.
- **Lexicon resolution:** the app host and lexicon namespace share the subdomain without conflict: GitHub Pages/DNS serves the static app at `pantry.grrrck.xyz`, while `_lexicon.pantry.grrrck.xyz` is a TXT record pointing at the DID of the account holding the `com.atproto.lexicon.schema` records. Lexicon schemas are never fetched over HTTPS from the GitHub Pages site; resolution goes DNS → DID → PDS repository.

These agreed decisions pointed to the draft direction above; the canon changes below took effect at acceptance on 2026-12-29.

## Set aside

- **Cloudflare-hosted sync backend.** The operator is not pursuing a Cloudflare-backed database at this time; the AT Protocol Space is the only shared-sync option, with no Pantry-operated fallback sync backend planned.
- **Web Push, WebSockets, background sync, or a real-time server in v1.** Operator accepted polling-only v1 with no server; an optional server may be considered later only if polling proves insufficient.
- **Client-side end-to-end encryption before sync.** Operator accepted the permissioned Space on a chosen PDS provider, where the provider can read household records; E2E encryption is not required for v1 and would need its own proposal.

## Open questions

None. All consequential decisions for planning are recorded above.

## Changes on acceptance

### Canon

These changes take effect **at acceptance** because they record the intent that will guide planning and implementation, even though shared sync is not built yet.

#### `docs/design/vision.md`

In **Positioning**, replace:

> Today that runs without any cloud account; the intended evolution is a lightweight household sync backend on Cloudflare's free tier rather than a heavyweight subscription grocery platform.

with:

> Today that runs without any cloud account; the intended evolution is an optional shared household pantry backed by each member's AT Protocol Personal Data Server (PDS), with no Pantry-operated sync server, rather than a heavyweight subscription grocery platform. Local-only use remains account-free.

In **Operating Context → Hosting & network reality**, replace:

> Planned evolution: hosted behind Cloudflare infrastructure (free tier initially) so both phones share live data without LAN reachability constraints.

with:

> Planned evolution: the static PWA is hosted on a stable public HTTPS origin so phones can install it and complete AT Protocol OAuth; shared pantry data lives in each member's PDS, not on the static host, so both phones share live data without LAN reachability constraints. Local-only use remains available from the LAN server.

In **Capabilities and Constraints → Storage today vs. target architecture**, replace:

> **This does not yet deliver multi-phone live sync.** Moving to shared household sync (planned on Cloudflare free-tier infrastructure) is an agreed product direction.

with:

> **This does not yet deliver multi-phone live sync.** Moving to shared household sync is an agreed product direction; the selected target is an AT Protocol Space where each member writes to their own PDS and the client folds members' records into one pantry view. Shared sync requires each participating member to have an atproto account on a PDS; local-only storage remains the account-free fallback.

In **Roadmap**, replace:

> 1. Shared multi-phone live pantry on Cloudflare free-tier infrastructure (private to one household first).

with:

> 1. Shared multi-phone live pantry backed by an AT Protocol Space (private to one household first), with local-only fallback and JSON export/restore.

#### `docs/design/principles.md`

Replace principle 4 with:

```markdown
4. **Private and low-cost before convenience:** prefer keyless, free-tier, and local-first options such as Cloudflare's free tier and Open Food Facts' keyless API over paid or account-bound alternatives. When shared sync needs an account, prefer user-owned, portable accounts on free public infrastructure (such as an AT Protocol PDS) over a subscription or a Pantry-operated account store; core scanning and local-only use stay account-free. Hard account and external-query limits live in [invariants.md](./invariants.md).
```

#### `docs/design/invariants.md`

Replace the first invariant with:

> - **No mandatory accounts or paid keys for local use; barcode-only external lookup.** Core scanning and local-only use must not require a third-party account or paid API key; shared sync requires each participating member to use an account they control (such as an AT Protocol PDS), and losing that account must never strand local data. External lookup services must receive only barcode/product queries — never personal pantry history.

Add after the household isolation invariant:

> - **Shared stock changes are additive and never silently overwrite — Planned.** In shared pantry mode, quantity is derived by folding per-author stock-change movements in a deterministic order; concurrent offline changes from different members must converge instead of last-writer-wins replacing a single quantity. Undo reverses the specific movement it references and must not create stock when the original change had no effect. Planned while shared sync is not yet built; remove the marker when shared-mode tests cover two-author concurrent positive and negative folds, clamping at zero, batch idempotency, and exact undo, and the shipped sync path derives quantity from movements.

The existing **Household isolation by design — Planned** invariant remains unchanged; the Space model is intended to help satisfy it.

### Work selected

Acceptance selects an optional shared household pantry backed by an atproto Space, including:

- A settings-based household sync setup where the authority creates a private Space, adds the other member's DID through an invite handshake, and each member can seed/merge local items or start from the shared pantry; sign-in failure or leaving returns to a working local pantry.
- Cross-phone shared truth for barcoded items and stock changes: scans, uses, manual adjustments, exact undos, metadata edits, Low/Out status, usage pace, history, and explicit shopping picks converge from household members' records; offline actions queue locally and sync when reachable; Put away review remains atomic and idempotent.
- Polling-only v1 sync with no Pantry-operated server: refresh on launch, foreground, network return, a gentle foreground interval, and pull-to-refresh; no push notifications or sub-second real-time layer.
- Shared records stored in a non-public Space on each member's chosen PDS under the accepted host-trust boundary; document plainly that the PDS host can read household records and that households can choose their PDS.
- Deterministic movement folding with clamping and conflict convergence; no last-writer-wins quantity overwrite; user-typed names preserved when lookup details arrive.
- Publishing the Pantry Space and record lexicons once under `xyz.grrrck.pantry.*` with `_lexicon.pantry.grrrck.xyz` DNS resolution, serving the static PWA and OAuth client metadata from GitHub Pages at `https://pantry.grrrck.xyz/` with scopes limited to the Pantry Space, and documenting the GitHub Pages custom-domain, DNS, verification, and HTTPS steps.
- JSON backup/export/import for the folded shared pantry and an exit path that lets a member keep/export their own records if the Space becomes unavailable.
- Updated documentation and tests covering shared-mode guarantees; existing local-only mode, barcode scanning, manual fallbacks, Check mode, product lookup, and design-system rules remain intact.

Not selected:

- A Pantry-operated sync database, AppView, or Cloudflare Durable Object backend.
- Web Push, WebSockets, background sync, or sub-second real-time updates.
- Recipes or meal planning; the roadmap keeps recipes later, and a future recipe collection can be added separately.
- Public multi-household onboarding or signup beyond the people in one household; household scoping still applies.
- End-to-end encryption; it is not required for v1 and would be a separate future proposal if wanted.
- Changes to scanner workflow, barcode/lookup rules, or visual design.

Documentation affected: update `README.md` (storage, accounts, sync/invites, export, GitHub Pages custom-domain/DNS/verification/HTTPS setup, and lexicon publishing) and `AGENTS.md` (architecture, storage, auth, testing, dependency constraints) as implementation makes them true. Add a planned design overview `docs/design/overviews/atproto-sync.md` covering the Space model, record/fold/undo semantics, offline outbox, auth/invite flow, sync boundaries, and exit path; link it from `docs/design/overviews/index.md` and `docs/design/index.md`. The overview becomes current only as implementation makes its claims true. `docs/design/vision.md`, `principles.md`, and `invariants.md` change at acceptance as written above.

## Background facts relied on (December 2026 research)

- AT Protocol stores signed, content-addressed repository records defined by Lexicons with reverse-DNS NSIDs; PDS hosts a user's repository. Browser apps authenticate with OAuth 2.1 (PKCE, DPoP, PAR) using `@atproto/oauth-client-browser` and a publicly hosted `client-metadata.json` `client_id`; public browser clients get up to two-week refresh sessions. Community SDK alternatives include `@atcute/oauth-browser-client` and `@atcute/space`.
- Spaces (Proposal 0016) entered public beta on December 1, 2026 with reference PDS and `bsky.social` PDS support. Official TypeScript support is in `@atproto/lex`, `@atproto/lex-space` (`SpaceClient`, `SpaceManager`, `SpaceReader`, `memberspace`), and `@atproto/oauth-client-browser`.
- A Space is identified by `at:space/{authority}/{spaceType}/{skey}`; each member writes only to their own PDS repository, and clients read the Space writer set and sync via `SpaceReader`/`SpaceClient` with short-lived, SDK-renewed space credentials. There is no global firehose for Spaces; member writes notify the authority's PDS and clients pull/sync repositories.
- Access policy uses `com.atproto.memberspace.policy`; the authority adds members through `putMembers([{ did, read: true, write: true }])`. Only the authority can change membership, so adding a member requires the authority to be online/signed in. A Space type lexicon must be published and resolvable before OAuth `space:` scopes are accepted; otherwise PDSes reject authorization with `invalid_scope`.
- Lexicon publishing uses `com.atproto.lexicon.schema` records in a repository plus a DNS TXT record `_lexicon.<authority-domain>` pointing at the publishing account DID. For a subdomain such as `pantry.grrrck.xyz`, the NSID authority is `xyz.grrrck.pantry` and the TXT record lives at `_lexicon.pantry.grrrck.xyz`; resolution is not hierarchical, so the record must exist at that exact authority domain. Lexicon schemas are public records, while pantry Space records remain non-public. `client-metadata.json` is a separately hosted static JSON file.

Sources: [atproto Lexicon spec](https://atproto.com/specs/lexicon), [NSID spec](https://atproto.com/specs/nsid), [Spaces guide](https://atproto.com/guides/spaces), [Spaces data guide](https://atproto.com/guides/spaces-data), [Private apps tutorial](https://atproto.com/guides/private-app-tutorial), [Proposal 0016](https://github.com/bluesky-social/proposals/blob/main/0016-permissioned-data/README.md), [atproto OAuth spec](https://atproto.com/specs/oauth), [`@atproto/lex-space`](https://github.com/bluesky-social/atproto/tree/main/packages/lex/lex-space), [`@atproto/oauth-client-browser`](https://github.com/bluesky-social/atproto/tree/main/packages/oauth/oauth-client-browser), [Spaces field guide](https://atproto.how/atproto-spaces-field-guide/3-addressing), [Are We Spaces Yet](https://arewespacesyet.org/).
