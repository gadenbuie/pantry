---
title: AT Protocol shared pantry sync (planned)
description: Planned contract for the optional shared household pantry on AT Protocol Spaces, covering Space records, deterministic fold and undo, offline outbox, OAuth/invites, sync triggers, privacy, backup/exit, and lexicon/origin authority; read before implementing or reviewing shared sync, lexicons, or shared-mode data changes.
---

# AT Protocol shared pantry sync (planned)

> **Status: planned.** Shared sync is not built or wired into the app yet. Product direction is accepted in [the proposal](../../../.agents/proposals/0001-atproto-shared-pantry.md) and the offline SDK/scope decisions are recorded in tracker spike `pantry#cc4m`; the pure record and fold contracts in `src/lib/shared/` have landed and are tested, but storage, OAuth, lexicons/mapping, outbox, sync triggers, and UI are still to build. This overview is the shared contract for those implementers. Claims marked **planned** are not current behavior; do not present them as shipped until implementation and tests make them true.

Today the app remains local-only: data lives in `localStorage` on one browser origin/device, the Put away scan queue persists there, and JSON backup/restore is the only transfer path (see [AGENTS.md](../../../AGENTS.md) and [README.md](../../../README.md)). Shared sync is opt-in and optional. Local-only use stays account-free, and any auth, network, or sync failure must leave local pantry data usable.

## Space model and records

**Planned Space layout**

- One household pantry maps to one atproto Space, `at:space/{authority}/{spaceType}/{skey}`, created by one member who becomes the Space authority.
- The Pantry Space type is `xyz.grrrck.pantry.space` (key `tid`), declaring collections `xyz.grrrck.pantry.item`, `xyz.grrrck.pantry.movement`, and `xyz.grrrck.pantry.shoppingPick`. The authority creates a non-public `com.atproto.memberspace.policy` (`publicRead: false`, `publicWrite: false`) and adds other members with `putMembers([{ did, read: true, write: true }])`.
- `allowedApps` is **not** part of the v1 design and must not be described or configured as enforced. The accepted browser client is a static public OAuth client without client attestation, so app-restricted reads via `allowedApps` would require a confidential signer/server outside the chosen no-server direction; the spike recommends omitting it, pending operator confirmation before any settings/Auth work that implies app-restricted reads.
- Each member writes records only to their own PDS repository within the Space. There is no Pantry-operated shared database. The writer set (`listWriters`/`writers`) and each member's records are read through `SpaceClient`/`SpaceReader`; space credentials are short-lived and renewed by the SDK.
- Lexicon NSIDs and collections are defined in `src/lib/shared/records.ts` (`PANTRY_SPACE_NSID`, `PANTRY_ITEM_NSID`, `PANTRY_MOVEMENT_NSID`, `PANTRY_SHOPPING_PICK_NSID`). A record's stable identity is its author DID plus record key (`RecordCoordinates`).

**Logical item keys** (landed in `src/lib/shared/keys.ts`)

- Barcoded items use `bc-{normalizedBarcode}` (`barcodeItemKey`), validated against the app's GS1 barcode rules so both members deterministically refer to the same item without a coordinator.
- Barcode-free manual items use `manual-{ULID}` (`createManualItemKey`), a unique, time-sortable 26-character Crockford base32 ULID suffix. Manual items created independently on two phones get different keys and may appear as duplicates until edited or cleaned up.
- Record keys follow atproto syntax: 1–512 characters from `[A-Za-z0-9._:~-]`, excluding `.`, `..`, and JavaScript prototype-pollution keys (`isValidRecordKey`, `assertRecordKey`). Planned wire mapping (not yet built) keys item metadata and shopping picks by the item key and movement records by a client-generated TID; `BatchMarker` is an optional record shape for cheap batch checks.

**Record shapes** (landed types in `src/lib/shared/records.ts`)

- `ItemMetadata` / `ItemMetadataRecord`: per-author item metadata carrying `itemKey`, `name`, `brand`, `size`, `image`, optional `barcode`, `lowThreshold`, `nameEdited`, `updatedAt`, and optional `deleted` tombstone flag. It is keyed logically by item key; a tombstone hides the item without erasing movement history.
- `StockMovement` / `StockMovementRecord`: append-only per-author stock change with `itemKey`, `itemName` snapshot, requested `delta`, `timestamp`, `source` (`scan`, `manual`, or `undo`), optional `batchId` shared by one Put away review batch, and optional `undoOf` (`MovementRef`: `authorDid` + `recordKey`). Quantity is never stored in a movement; it is derived by folding.
- `ShoppingPick` / `ShoppingPickRecord`: explicit per-author selection (`itemKey`, `selected`, `timestamp`). Nothing is auto-populated from Low/Out.
- `BatchMarker`: optional marker record (`batchId`, `timestamp`, `itemKeys`); the current fold does not require a marker to suppress duplicate batch effects.

## Deterministic fold, clamping, exact undo, and batch idempotency

The landed pure fold in `src/lib/shared/fold.ts` defines the shared stock contract; it has no browser, Svelte, or atproto imports.

- **Order:** movements are deduplicated by identity `(authorDid, recordKey)` (if conflicting copies share an identity, content comparison picks a canonical copy independent of input order), then sorted ascending by `timestamp`, then lexicographically by `authorDid`, then `recordKey`, with a content tie-break for equal identities (`compareMovementOrder`).
- **Quantity:** start at `0` and walk the sorted movements; each normal movement applies `clamp(quantity + delta, 0, 9999)` (`MIN_QUANTITY`, `MAX_QUANTITY`, `clampQuantity`). Its `effectiveDelta` is the actual clamped change (`next - quantity`), and `quantityAfter` records the running total. Concurrent offline positive and negative changes therefore converge regardless of arrival order.
- **Batch idempotency:** within an author, a second movement sharing the same `(authorDid, batchId, itemKey)` is suppressed as a no-op, so replaying a finalized Put away batch cannot change quantity. Distinct items and other authors in the same batch still apply. Batch markers are optional, not required by this rule.
- **Exact undo:** an `undoOf` movement reverses the referenced movement's **effective clamped delta** at the undo's own position, not blindly adding the opposite of the requested delta. A target that did not exist earlier, a later target, a duplicate undo of the same target, or an undo of a no-effect movement all produce an effective delta of `0`; undoing a use that hit zero cannot create stock. Each target is reversed at most once.
- **History:** `foldItemMovements` and `foldAllMovements` return the folded quantity plus every unique movement in fold order with effective deltas. In shared mode the movement log in the PDS is the source of truth and cannot be arbitrarily pruned across repositories; the existing local 10,000-movement cap may only bound local UI/index windows, and safe compaction would need a separately designed snapshot/checkpoint. This history-retention part is planned; the fold contract above is landed.

## Metadata and shopping-pick merge

- **Metadata** (landed in `src/lib/shared/metadata.ts`): last-writer-wins ordering is later `updatedAt`, then lexicographically greater `authorDid`, then `recordKey` (`compareMetadataLWW`). The winning record is a delete tombstone when `deleted` is true (`isMetadataDeleted`), and `mergeItemMetadata` returns `null` for it. Otherwise itemKey, brand, size, image, barcode, low threshold, and updatedAt come from the winner, while `name` and `nameEdited` come from the newest non-deleted record with `nameEdited: true` and a non-blank name when one exists, so a member's typed name survives later lookup enrichment. `mergeAllItemMetadata` groups by item key and omits tombstoned items.
- **Picks** (landed in `src/lib/shared/picks.ts`): per-key ordering is later `timestamp`, then greater `authorDid`, then `recordKey`; otherwise-identical conflicting copies of one identity prefer `selected: true`. `mergeShoppingPicks` keeps the winning record for every mentioned key, including explicit `selected: false` deselections, and derives nothing from stock status. `selectedShoppingPickKeys` returns selected keys in key order.
- **Folded view** (landed in `src/lib/shared/view.ts`): `buildSharedPantryView` composes metadata, movements, and picks into the existing `PantryData` shape plus `selectedShoppingIds`. Items exist only for non-deleted metadata; quantity and history effective deltas come from the fold; status, usage totals, and weekly pace come from existing `src/lib/pantry.ts` helpers over the folded view. Movement IDs are `${authorDid}/${recordKey}` (`sharedMovementId`); reversed movements carry `undone: true`, and view history is newest-first. Selected shopping IDs are resolved only against visible items. Item `createdAt` is the earliest movement time or metadata update, and `updatedAt` is the later of metadata update and latest movement.

## Offline cache, outbox, and error handling (planned)

- The shared-mode client stores cached Space records and a durable outbox of pending creates/puts/deletes in IndexedDB, alongside the existing persisted Put away scan queue and its crash-recovery behavior; the scan queue's camera release/resume and atomic batch commit stay intact.
- Outbox entries record the target Space, collection, record key, record content, operation kind, attempt state, and next retry time. Writes pre-generate deterministic record keys and use create-or-update `put`/`putRecord` where retrying an unknown outcome must be idempotent (item metadata and picks by item key; movements by client TID, persisting the last TID/previous value across reloads or using the SDK monotonic generator). Finalizing a Put away batch writes all its movements with a shared `batchId`; `applyWrites` is atomic per batch, and deterministic keys plus batch suppression make an interrupted retry safe. Keep batches modest and do not split one atomic batch across transactions without an idempotency design.
- Planned failure states are normalized at the repository boundary: `auth-required` (sign-in/refresh/revocation/scope failure), `access-lost` (removed or no longer authorized), `space-deleted`, `transient`/`rate-limited`, `invalid-data`/verification failure, and `config`/scope error. Auth or access loss pauses sync, preserves local pantry and pending data, and asks for sign-in/reauth or shows the lost-access state; `SpaceDeleted` abandons the remote queue/cache for that Space; transient failures keep outbox entries and retry with bounded backoff plus jitter, honoring `Retry-After`/`RateLimit-Reset`; verification failures never apply unverified records and fall back to a full verified snapshot on repo gaps. No error class from the atproto SDK may leak into pure shared/fold/store logic.

## OAuth sign-in, invites, and seeding (planned)

- Members sign in through atproto OAuth 2.1 (PKCE, DPoP, PAR) with the official browser client and a static client metadata JSON hosted at a public HTTPS URL on the app origin; that URL is the OAuth `client_id` and is a public browser client (`token_endpoint_auth_method: "none"`, no confidential key). The same metadata object is bundled into the app so startup does not depend on fetching metadata. The requested scope is limited to `atproto` plus the Pantry Space scope `space:xyz.grrrck.pantry.space?authority=*&manage=create&manage=update&manage=delete` (the spike's exact string; a least-privilege two-scope variant is semantically equivalent). Check granted scope after sign-in and fall back to local-only if the Space scope is not granted.
- The Space type lexicon and record lexicons must be published as `com.atproto.lexicon.schema` records and resolvable through `_lexicon.pantry.grrrck.xyz` before a PDS accepts the `space:` scope. Until publication is verified, treat `invalid_scope` as a configuration/rollout error, preserve local data, and do not ship a misleading sign-in affordance. Schema publishing is a one-time operator action under the lexicon authority; individual members never publish schemas.
- The app calls OAuth init once per page load, handles the fragment callback on the root redirect URI, persists the active DID and household Space URI separately from the SDK's internal marker, and restores by DID (`oauth.restore`). Sign-out revokes the session while leaving the local pantry intact. Callback, restore, or token errors must never wipe local pantry or household config; offline restore failures are retried when online instead of treated as sign-out. Use the full-page redirect flow, not popups.
- Only the Space authority can change membership. Inviting a second member is a two-step handshake: an invite link/QR or DID exchange lets the second member sign in and share their DID, then the authority approves `putMembers` while signed in. Removing a member also removes their writer access as appropriate. There is no public multi-household signup in scope.
- First-run seeding: when the authority creates a Space and has local items, offer to seed the household pantry with them or leave it empty. When a second member joins with local items, offer to merge them into the shared pantry or start from the shared pantry; starting fresh must not silently discard local data.
- Installed iOS Home Screen PWAs have storage containers isolated from Safari tabs, so the installed app must complete OAuth itself on the stable public origin. LAN origins (including local CA/IP hosts) are for local-only/development use and are not viable public OAuth client/redirect origins.

## Sync triggers and freshness (planned)

- v1 is polling-only with no Pantry-operated server: refresh on app launch, on foreground/`visibilitychange`, on `online`, on a gentle foreground interval of about 30–60 seconds, and optionally pull-to-refresh. There is no Web Push, WebSocket, background sync, or sub-second real-time layer; the other phone may be tens of seconds behind and no notifications are sent.
- A poll reads the Space writer set, pulls each member's repository records (verified full snapshot or incremental repo pull with persisted head), drops cache for removed writers, and folds the combined records into the pantry view. Reads of another member's repo use the Space credential; writes always target the authenticated member's own PDS repo.

## Privacy and PDS host boundary

- A non-public Space is not broadcast to the public atproto firehose or public to the internet, but household records live on each member's chosen PDS host, which can read them. There is no client-side end-to-end encryption in v1; households choose their PDS provider. The static app host serves only app assets and OAuth metadata, never pantry data.
- Existing lookup privacy remains: only barcode/product queries go to Open Food Facts, never pantry history. Non-public policy plus the member list is the v1 boundary; `allowedApps` enforcement is not assumed (see above).

## Backup, portability, and exit

- JSON backup export/import continues to cover the folded shared pantry and remains usable offline.
- Each member's records stay in their own PDS. If the authority account deactivates or leaves, the Space may stop being usable, and records authored only by an unavailable member may no longer be readable; a member can still export their own records and seed a new Space. Export/re-seed is the recovery path, not a server-side backup. Losing an account or signing out never strands the local pantry.

## Lexicon authority and app origin

- Lexicon NSIDs use the `xyz.grrrck.pantry` authority under the operator-controlled `grrrck.xyz` domain: `xyz.grrrck.pantry.space`, `.item`, `.movement`, and `.shoppingPick`. Lexicon schemas are public `com.atproto.lexicon.schema` records in an atproto repository, resolved via the DNS TXT record at `_lexicon.pantry.grrrck.xyz` pointing at the publishing account's DID; they are not fetched over HTTPS from a website. Published schemas are effectively permanent: keep optional fields optional so compatible evolution is possible; breaking changes need new NSIDs.
- The static PWA and OAuth client metadata are planned for a stable public HTTPS origin, `https://pantry.grrrck.xyz/` (GitHub Pages from the Pantry repo, served at the subdomain root). Use the root URL as the single redirect URI (`responseMode: "fragment"`), matching the manifest/service-worker scope, with no `/callback` page and no server routes. The metadata file must be served fresh as `application/json` with HTTP 200 and no redirect (the spike recommends the conventional `/oauth-client-metadata.json` path; the proposal's `/client-metadata.json` example also validates if the same URL is used as `client_id`).
- This public origin is distinct from the LAN server (`npm run lan` on 8443, `npm run dev:lan` on 5174), which remains for local-only use and development. Browser storage and OAuth sessions are partitioned by exact origin and iOS container, so changing origin loses local data/session config.

## Code and test pointers

**Landed pure shared contracts (verified against code and tests):**

- `src/lib/shared/records.ts` — Pantry NSIDs/collections, `RecordCoordinates`, `ItemMetadata`, `StockMovement`, `ShoppingPick`, `BatchMarker`, `MovementRef`, `movementRef`, `sameMovementRef`.
- `src/lib/shared/keys.ts` — `barcodeItemKey`, `createManualItemKey`, `isItemKey`/`assertItemKey`, `isValidRecordKey`/`assertRecordKey`.
- `src/lib/shared/metadata.ts` — `compareMetadataLWW`, `selectLatestMetadata`, `isMetadataDeleted`, `mergeItemMetadata`, `mergeAllItemMetadata`.
- `src/lib/shared/fold.ts` — `MIN_QUANTITY`, `MAX_QUANTITY`, `compareMovementOrder`, `clampQuantity`, `foldItemMovements`, `foldAllMovements`.
- `src/lib/shared/picks.ts` — `compareShoppingPickLWW`, `selectLatestShoppingPick`, `mergeShoppingPicks`, `selectedShoppingPickKeys`.
- `src/lib/shared/view.ts` — `buildSharedPantryView`, `sharedMovementId`, `SharedPantryRecords`, `SharedPantryView`.
- Tests: `tests/shared-records.test.ts`, `tests/shared-fold.test.ts`, `tests/shared-view.test.ts` cover key/NSID validation, metadata LWW and typed-name/tombstone rules, pick merge, concurrent/clamped folds, exact undo/no-op behavior, batch suppression, input-order independence, view derivation, and the purity check (shared modules import no browser, Svelte, or atproto code).
- Existing local-only behavior is defined by `src/lib/pantry.ts`, `src/lib/store.ts`, `src/lib/scanQueue.ts`, `src/lib/shoppingList.ts`, and their tests `tests/pantry.test.ts`, `tests/store.test.ts`, `tests/scanQueue.test.ts`, `tests/shoppingList.test.ts`; shared integration must not regress them.

**Planned, not yet built:** the atproto repository/auth boundary (`src/lib/repository`/atproto client layer per spike decisions), IndexedDB shared cache and outbox (`src/lib/sync`), Pantry Lexicon JSON definitions and domain/wire mapper, OAuth/invite/seeding/Settings UI, sync triggers wired into app lifecycle, and shared-mode export/exit flows. Do not treat these paths or behaviors as existing code until they land with tests. When they land, update this overview to current status and verify each claim against the implementation and tests.
