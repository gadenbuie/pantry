# Pantry — Scan & Track

A simple, phone-first pantry tracker built with Svelte 5, TypeScript, and Vite. Track quantities, scan barcodes to put groceries away or use them, check stock at the store, see low/out-of-stock items, and estimate weekly usage. Pantry is **local-only by default** with no account required; optional shared household sync uses AT Protocol Spaces and each member's own PDS account.

## Run locally (HTTP and self-signed HTTPS on LAN)

Requires Node and `openssl` on the computer hosting the server (preinstalled on macOS).

```bash
npm install

# Option 1: quick desktop-only dev over HTTP
npm run dev                         # http://localhost:5174 · dev profile

# Option 2: HTTPS dev server reachable by phones on your LAN
npm run dev:lan                     # https://<your-host>:5174 · dev profile + HMR

# Option 3: HTTPS personal/production server for everyday phone use
npm run lan                         # builds production, serves https://<your-host>:8443

# Generate/refresh certificates and print phone setup instructions without starting a server
npm run lan:certs
```

`npm run lan` rebuilds `dist/` in production mode and serves it with `vite preview --mode personal` over HTTPS on port **8443**. `npm run dev:lan` serves the development app with HMR over HTTPS on port **5174**. Both bind to `0.0.0.0` so devices on the same network can connect (accept macOS's incoming-network prompt for Node if asked).

### Certificates and phone trust

Certificates are generated locally with OpenSSL into `.lan-certs/` (gitignored):

- A local root CA (`rootCA.pem` / `rootCA.key`, 10-year lifetime, private key mode `0600`).
- A server certificate signed by that CA, valid for 397 days (within Apple's 398-day maximum), with SANs for `localhost`, `127.0.0.1`, current LAN IPv4 addresses, your machine hostname, and macOS's `.local` Bonjour hostname.
- Re-running `dev:lan`, `lan`, or `lan:certs` automatically reissues the **server** certificate if LAN IPs change or expiry is near, without replacing the root CA you've already installed on your phone.
- Only the **public** root certificate is downloadable at `/lan-root-ca.crt`; private keys are never served by Vite. The `.lan-certs` directory is not part of `dist/`.

One-time iPhone trust setup:

1. AirDrop `.lan-certs/Pantry-Local-RootCA.crt` to the phone, or open `https://<host>:8443/lan-root-ca.crt` in Safari (you may need to continue past the initial untrusted-server warning to download it).
2. In iOS Settings → **General → VPN & Device Management**, install the downloaded **Pantry Local Root CA** profile.
3. In iOS Settings → **General → About → Certificate Trust Settings**, enable full trust for **Pantry Local Root CA**.
4. Open your personal URL and bookmark it (or Add to Home Screen). Prefer the `.local` Bonjour name on iPhone so Wi-Fi DHCP IP changes don't change the URL.

Android instructions vary by OS: install the `.crt` file as a CA certificate from Security settings. You can also click through a self-signed warning on desktop for quick testing, or trust only the root CA in your OS keychain if desired.

## Where data is stored (and dev vs production data)

The server **only serves static app files**. By default Pantry is **local-only**: pantry items, quantities, history, the pending Put away scan queue (`pantry-dev-scan-queue-v1` / `pantry-prod-scan-queue-v1`), shopping-list picks, and the product lookup cache live in the **browser's `localStorage` on the device you use the app on**. No account or sync server is involved.

- Data entered in the phone browser lives on the phone, under that website's browser storage.
- Data entered in desktop Chrome/Safari lives on the computer, not in a shared database file on the server.
- Browsers partition `localStorage` by **exact origin**: scheme + hostname + port. `http://localhost:5174`, `https://192.168.1.20:8443`, and `https://gmba.local:8443` are three different origins.
- Installed iOS Home Screen web apps and ordinary Safari tabs can use separate storage containers. Pick one way to open your personal pantry and stick with it; use JSON backup export/import to move between containers or devices. On iPhone and Android phones, Pantry shows a dismissible bottom-sheet reminder before sign-in to save the app to your Home Screen first, because shared invite links cannot automatically redirect into an installed Home Screen app. The plain reminder only appears in an empty new-user state (no pantry items, queued scans, or shopping picks) and stays dismissed per profile after closing it. On iPhone the sheet includes a small arrow pointing down toward Safari's Share button. When an invite link is opened in a phone browser instead of the installed app, the join flow shows a tailored bottom sheet with a **Copy invite link** button so the person can install Pantry, open the Home Screen icon, and paste the link under **Settings → Household sync → Join a household Space**.

When **shared household sync** is turned on in Settings, shared records are cached in **IndexedDB** (database `pantry-sync-v1`, object store `key-value`) under keys namespaced by data profile + signed-in account DID + household Space URI (`src/lib/sync/namespaces.ts`). A durable **outbox** in the same IndexedDB database holds pending shared writes until each member's PDS confirms them. Shared mode never overwrites the local-only `localStorage` keys: switching back to local-only, signing out, or any auth/activation failure restores the untouched local pantry. The active Space per profile (`pantry-{dev,prod}-household-space-v1`) and the launch-auth DID marker (`pantry-{dev,prod}-atproto-auth-v1`) are stored in `localStorage`. IndexedDB and OAuth sign-in sessions follow the same origin/container isolation as `localStorage`: an installed Home Screen app and a Safari tab can have separate shared caches and sign-in sessions, so open an invite and sign in in the container you intend to use.

On top of browser origin isolation, the app explicitly namespaces its storage keys by data profile (including the product lookup cache):

| Command | Typical origin | Active profile | Pantry storage key |
| --- | --- | --- | --- |
| `npm run dev` | `http://localhost:5174` | Dev | `pantry-dev-data-v1` |
| `npm run dev:lan` | `https://<host>:5174` | Dev (amber DEV banner shown) | `pantry-dev-data-v1` |
| `npm run lan` | `https://<host>:8443` | Production / personal | `pantry-prod-data-v1` |
| `npm run preview` | `http://localhost:4173` | Production build, separate origin | `pantry-prod-data-v1` |

Practical guidance:

- Use **`npm run lan` + port 8443** as your everyday local-only personal URL. Its fixed port is separate from dev's 5174, and its keys use `pantry-prod-*`.
- Use `npm run dev` or `npm run dev:lan` (port 5174) for experiments and tests. Both use `pantry-dev-*` keys, and LAN dev shows a visible **Dev data** banner. Settings shows **Development data** / **Personal pantry data** (`DEV PROFILE` / `PROD PROFILE`), **Stored in**, **Origin**, **App commit** (the deployed short git commit, also used as the service-worker cache id), and **Storage key** (or **Shared cache** `pantry-sync-v1 (IndexedDB)` in shared mode). In local-only mode its clear action is labeled **Clear development pantry data** or **Clear personal pantry data**; confirming **Clear everything** clears that profile's pantry, history, pending scan queue, and shopping-list picks on this origin only. **Load sample pantry** and clear actions are hidden in shared mode.
- **Always use the same bookmarked address** for personal data. Switching from `gmba.local` to a raw IP address on the same port changes the browser origin, so the pantry will look empty until you switch back (or import a backup). On Android where `.local` resolution is unreliable, reserve your computer's LAN IP in the router or keep using one consistent IP bookmark.
- JSON backups are named `pantry-dev-backup-YYYY-MM-DD.json` or `pantry-prod-backup-YYYY-MM-DD.json` and can be imported into either profile. Local-only import **replaces** the active profile's pantry; shared-mode import **merges** into the household pantry (see below).

## Shared household sync (optional)

Shared sync is **opt-in** in **Settings → Household sync** and requires each participating member to have their own AT Protocol account on a PDS (for example a Bluesky account or any compatible PDS provider of the household's choice). Local-only mode stays account-free and works offline. Sign-in, activation, and auth failures (including a launch-time restore failure) fall back to the untouched local pantry; network or sync failures while a Space is active keep the cached shared view, leave queued changes on this device, and show error/retry status until sync recovers.

Shared sync authenticates against the stable public HTTPS origin configured in `src/lib/atproto/config.ts` (`https://pantry.grrrck.xyz/`, mirrored by `public/client-metadata.json`). Local LAN servers (`npm run dev`, `npm run dev:lan`, `npm run lan`) remain local-only: OAuth callback handling and session restore only run on that exact public origin. Publishing the static site, custom domain/DNS, and Pantry Lexicons is a separate operator setup step (see [Publish the PWA and Lexicons (operator-only)](#publish-the-pwa-and-lexicons-operator-only)) and is not performed by the local instructions above.

### Set up a household

1. **Sign in.** In **Settings → Household sync**, enter your AT Protocol handle or DID (for example `alice.bsky.social`) and choose **Sign in**. Official browser OAuth opens your provider in a full-page redirect and returns to the Pantry address; Pantry requests only `atproto` plus its household Space permissions. If sign-in fails or is cancelled, local-only mode is unchanged. On a fresh browser or reinstalled Home Screen app, signing in checks your PDS for existing Pantry Spaces you are the authority for or have written to and reconnects automatically; a signed-in authority opening their own invite link also reconnects instead of waiting for approval. If no Pantry Space is found, create one or join with an invite.
2. **Create the household Space (one authority).** Choose **Create private household Space** (the button changes to **Manage household Space** once a Space exists), confirm the non-public policy notice, and create it. The Space uses a non-public policy (public read off, public write off); only the authority can add or remove members.
3. **Invite a member.** Copy or share the invite link shown for the Space. The other person opens it (or opens **Settings → Household sync → Join a household Space** and pastes it), signs in in the same browser container they will use, and copies their member DID from **Share your member DID with the authority**.
4. **Approve the member.** On the authority's device, paste the member's DID under **Add member by DID** and approve it. Members can be removed only after inline confirmation. The joining member sees pending, approved, rejected, revoked, expired, or offline states.
5. **Choose seed/merge.** After creating a Space (authority) or being approved (member), opt to **Seed the household pantry** / **Leave the household pantry empty** as authority, or **Merge your local items** / **Start from the shared pantry** as a member. These choices require an explicit selection before confirming, and writing choices are blocked while offline. Seeding or merging reads a snapshot of your local items and never changes or discards them; **Seed/merge local items** reopens the choice later. Merge adds your quantities to matching shared items while keeping existing shared details, and adds new items with metadata and an opening stock movement. Retrying the same choice is idempotent.

### Sync behavior and freshness

- **Foreground sync only.** There is no Pantry-operated sync server, Web Push, WebSocket, or background sync. While signed in to a shared Space, the app flushes pending writes and pulls remote records on launch, when it returns to the foreground, when the browser comes back online, on a gentle foreground interval (about 45 seconds), shortly after local shared writes (debounced about 250 ms so rapid taps and edits coalesce into one cycle), when you tap **Refresh now**, and when you pull down from the top of the Pantry screen (touch screens in shared mode only: the indicator shows **Pull down to refresh**, **Release to refresh**, **Refreshing household pantry…**, then **Pantry up to date** / **Couldn’t refresh** / **Sync paused**; local-only attaches no pull listeners, shared desktop mouse use is unaffected by the touch-only listeners, and the Settings refresh button remains available everywhere). Remote changes still arrive on the other phone's polling cycle, so it may be up to tens of seconds behind and no notifications are sent.
- **Offline-first.** Scans, uses, edits, undos, Put away batch commits, and shopping picks apply immediately to the cached shared view and queue in IndexedDB. On a shared cold start or account/Space switch, Pantry shows a loading skeleton while the cached view hydrates instead of briefly showing the empty-pantry state. Shortly after local shared writes (debounced), on reconnect, or on the next foreground/online/interval trigger they flush to your own PDS; pulls reconcile all active writers' records. Unflushed local changes are protected from being overwritten or pruned. The Settings card shows **Account DID**, **Household Space**, **Last sync**, **Waiting to sync**, and **Needs attention** when changes have permanently failed after retries; a **Sign in again** action recovers expired sessions without losing local data or queued changes.
- **Session lifetime and re-sign-in.** Pantry uses a public browser OAuth client, so sign-in sessions are capped by the authorization server (about two weeks with Bluesky; refreshing tokens does not extend the overall session). A transient launch-restore failure (for example a cold start before the network is ready) is not a logout: Pantry retries automatically with bounded backoff and again when the app returns to the foreground or reconnects. When a session does expire, the sign-in form is prefilled with the last handle or DID used on this device so re-signing in takes one tap before your provider’s approval page.
- **Additive stock model.** Shared items are keyed by barcode (or a stable manual key), metadata merges deterministically, and quantity is derived by folding append-only stock-change movements in timestamp/author/record-key order rather than overwriting a single shared quantity. Concurrent offline uses clamp at zero and converge, Put away batches are idempotent by `batchId`, and Undo reverses the exact movement it references without creating stock when the original change had no effect. See the [AT Protocol sync overview](docs/design/overviews/atproto-sync.md) and [invariants](docs/design/invariants.md).
- **Privacy and PDS boundary.** A non-public Space is not broadcast to the public atproto firehose or public internet, but household records (items, stock changes, shopping picks) are stored on each member's chosen PDS host, which **can read them**. There is no client-side end-to-end encryption in v1; households choose which PDS provider to use. Access in v1 is the non-public policy plus the explicit member list (client attestation is not assumed). The static app host serves only app assets and OAuth metadata; product lookup still sends only barcode/product queries to Open Food Facts, never pantry history.
- **Independent manual items.** Barcoded items refer to the same key on both phones. Two barcode-free manual items created independently with different keys can appear as duplicates in the shared view until edited or removed.
- **Backup in shared mode.** **Export backup** downloads the current folded household view from this device's cache (works offline) as the same Pantry JSON shape; **Import and merge backup** merges items and quantities through the same seed/merge path, adds only records authored by your account, keeps existing shared metadata, and never deletes or rewrites another member's records or another member's authored data. Malformed files are rejected without changing shared state. Local-only import keeps its replace behavior.

### Leave, sign out, and exit

Open **Settings → Household sync → Leave or sign out** (the **Leave household sync** sheet):

- **Download household backup** saves the current folded view offline from cached records (strictly failing rather than exporting partial/empty data); **Import and merge backup** is also available from Settings.
- **Download own records** exports only records authored by your account (raw record data plus schema/URI metadata) from this device's cached records, working offline. The export is marked partial if the cached records could not be read completely; credentials are never included. (The underlying `exportOwnRecords` helper can optionally refresh from a supplied Space transport, but the shipped sheet leaves that transport unwired.)
- **Sign out and leave Space** requires confirmation (**Sign out and leave**), clears this device's session and active Space, returns the app to local-only storage, and keeps your local pantry, pending Put away scans, and shopping list untouched. It does not delete records already stored in the Space or on the PDS.
- **If the authority leaves or deactivates**, the Space may stop working, and records authored only by an unavailable member may no longer be readable. Your recovery path is to export your own records and use **Re-seed a new Space**, which creates a new Space, seeds your current folded pantry view as your own authored metadata/opening movements, and leaves old Space and local data untouched. Space deletion is not auto-purged from this device's cache or outbox.

Other commands:

```bash
npm run check     # TypeScript + Svelte diagnostics
npm test          # node:test suite: pantry logic, scan queue/batch commit, lookup caching, profiles, shared sync, invites, backups/exit, and lexicon validation
npm run build     # Production build in dist/ (also validates dist/client-metadata.json and PWA precache manifest)
npm run preview   # HTTP preview on localhost:4173 (testing only; separate origin from npm run lan)
```

## Publish the PWA and Lexicons (operator-only)

Publishing is a one-time operator setup. **Every public action requires explicit operator approval and involvement**: enabling GitHub Pages, triggering a deploy, changing Cloudflare DNS/HTTPS, publishing Lexicon records, and running live two-account/device checks are not automated by repo behavior, and nothing in the local instructions above performs them.

### Verified live state (2026-12-30)

The public setup was completed and verified by the operator and agent on 2026-12-30:

- `https://pantry.grrrck.xyz/` returns `200` over HTTPS; plain HTTP redirects (`301`) to HTTPS; GitHub Pages serves root-relative hashed assets, `manifest.webmanifest`, `sw.js`, and `precache-assets.json` as expected.
- `public/client-metadata.json` matches the live `https://pantry.grrrck.xyz/client-metadata.json` byte-for-byte and advertises only public OAuth client metadata (Pantry origin, redirect URI, logo, `atproto` + Pantry Space scope, DPoP/public-client settings).
- Cloudflare DNS has the explicit CNAME `pantry.grrrck.xyz → gadenbuie.github.io`, the GitHub Pages account-verification TXT record is in place, and HTTPS is enforced on GitHub Pages.
- `_lexicon.pantry.grrrck.xyz` TXT resolves to the authority DID, and all four `com.atproto.lexicon.schema` records (`xyz.grrrck.pantry.space`, `.item`, `.movement`, `.shoppingPick`) resolve from the authority's PDS.
- Real-device verification completed on the installed iPhone Home Screen PWAs with two AT Protocol accounts/PDS hosts: Space creation, invite/join/OAuth, member approval, seed/merge path, shared pantry edits, offline edits, concurrent same-item Use, clamp/Undo, Put away batch idempotency, metadata/tombstone sync, explicit shopping picks, and pick-mode exit. The Pantry pull-to-refresh gesture and feedback are covered by automated tests (`tests/pull-refresh.test.ts`) and local responsive layout checks; real installed-iPhone pull-to-refresh verification remains an operator step. Offline cold-start loading uses a skeleton/loading state covered by automated tests; the installed-iPhone offline cold-start check remains an operator verification step. Exports and sign-out/leave fallback are covered by automated tests; no destructive live sign-out was performed on family pantry data.
- Repository hygiene check: no `.lan-certs/`, private keys/certificates, `.env`, or credential files are tracked, and the production `dist/` contains no certificate artifacts. The GitHub Pages workflow remains manual `workflow_dispatch` only; later deploys still require explicit operator authorization.

The steps below are the repeatable operator runbook; substitute fresh values for `<github-username>`/`<publisher-did>` if the setup changes.

- Public app origin: `https://pantry.grrrck.xyz/` (stable once phones install it, because browser storage is origin-scoped).
- OAuth metadata URL (`client_id`): `https://pantry.grrrck.xyz/client-metadata.json`; redirect URI is exactly `https://pantry.grrrck.xyz/`.
- Lexicon authority: `xyz.grrrck.pantry.*` under domain `pantry.grrrck.xyz`; DNS TXT name is `_lexicon.pantry.grrrck.xyz` (exact authority domain, not hierarchical).
- Pantry Lexicons: `xyz.grrrck.pantry.space`, `xyz.grrrck.pantry.item`, `xyz.grrrck.pantry.movement`, and `xyz.grrrck.pantry.shoppingPick`.

### 1. Build and inspect locally (no public action)

```bash
npm ci
npm run check
npm test
npm run build
ls -la dist
```

`vite.config.ts` builds for the domain root (`base: '/'`), uses the production `pantry-prod-*` profile, copies `public/client-metadata.json` to `dist/client-metadata.json`, and emits root-relative assets, `dist/manifest.webmanifest`, `dist/sw.js`, `dist/precache-assets.json`, and `dist/.nojekyll`. The production build excludes `.lan-certs/` and LAN certificate middleware; `dist/` must contain no `.lan-certs`, `.key`, `.pem`, `.crt`, `.p12`, or `.pfx` files. You can serve `dist/` locally with a plain static server (for example `python3 -m http.server 8000 --directory dist`) to check `/` and `/client-metadata.json` before anything is public.

`.github/workflows/pages.yml` is the prepared deployment workflow. It runs **only** on manual `workflow_dispatch` (no `push` or automatic deploy on merge), builds with `npm ci` and `npm run build`, and deploys `dist/` with GitHub's Pages actions. With a custom Actions workflow, GitHub uses the repository's Pages custom-domain setting; a root `CNAME` file is not required.

### 2. Approve, enable, and deploy GitHub Pages

Do these only after explicit operator approval:

1. Confirm with the operator that no other GitHub Pages site already claims `pantry.grrrck.xyz`, and decide the approved Git ref to publish.
2. In the Pantry repository on GitHub, open **Settings → Pages**, set **Build and deployment → Source** to **GitHub Actions**, and set **Custom domain** to `pantry.grrrck.xyz`. Save.
3. In the GitHub **account** Pages settings, verify the apex domain `grrrck.xyz` so immediate subdomains such as `pantry.grrrck.xyz` are protected from takeover. Add the GitHub-generated TXT record `_github-pages-challenge-<github-username>.grrrck.xyz` with the exact value GitHub displays, and retain it permanently.
4. The operator manually triggers **Actions → Deploy GitHub Pages → Run workflow** on the approved ref (or explicitly authorizes the agent to trigger it). The workflow is not triggered by merging.
5. After DNS and certificate provisioning complete, return to **Settings → Pages** and enable **Enforce HTTPS**.

### 3. Configure Cloudflare DNS, verification, and HTTPS

In Cloudflare DNS for `grrrck.xyz` (operator action):

- Add an explicit **CNAME** record: `pantry.grrrck.xyz → <github-username>.github.io`. Do not point it at the repository name or `*.pages.github.io`; prefer this explicit record even if a wildcard `*.grrrck.xyz` record already points at GitHub Pages, because wildcard DNS increases domain-takeover risk.
- Keep the record **DNS only** (gray cloud) initially while GitHub verifies the domain and provisions its certificate; optionally enable Cloudflare proxying only if/when compatible with GitHub Pages.
- Retain the TXT record `_github-pages-challenge-<github-username>.grrrck.xyz` from the GitHub account Pages verification step (the exact name and value are GitHub-generated). It does not conflict with the separate `_lexicon.pantry.grrrck.xyz` TXT record.
- GitHub certificate issuance can take up to an hour or occasionally longer. Wait for the certificate to be ready, then enable **Enforce HTTPS** in GitHub Pages settings.

Verify DNS and HTTPS (operator or authorized check):

```bash
dig +short CNAME pantry.grrrck.xyz
# expected: <github-username>.github.io.

dig +short TXT _github-pages-challenge-<github-username>.grrrck.xyz
# expected: the GitHub-provided verification value

curl -I https://pantry.grrrck.xyz/
# expected: valid HTTPS certificate and response; plain HTTP redirects to HTTPS once Enforce HTTPS is on
```

### 4. Verify the published origin

After the approved deploy and HTTPS setup:

```bash
curl -fsS https://pantry.grrrck.xyz/ | head
curl -fsS https://pantry.grrrck.xyz/client-metadata.json
curl -fsSI https://pantry.grrrck.xyz/manifest.webmanifest
curl -fsSI https://pantry.grrrck.xyz/sw.js
curl -fsSI https://pantry.grrrck.xyz/precache-assets.json
diff -u public/client-metadata.json <(curl -fsS https://pantry.grrrck.xyz/client-metadata.json)
```

The site must load at the origin root with working hashed `/assets/...` files, a root-scoped manifest and service worker, `client-metadata.json` matching `public/client-metadata.json` and served as JSON at `https://pantry.grrrck.xyz/client-metadata.json`, and no LAN certificate link or artifact. Lexicon schemas are never fetched over HTTPS from the Pages site; resolution goes DNS → DID → PDS repository.

### 5. Publish the Pantry Lexicons and `_lexicon` DNS TXT

The publisher validates the four schemas under `lexicons/` and writes each as a `com.atproto.lexicon.schema` record with the NSID as the record key in the authority account's own PDS repository. It defaults to a **dry run** and needs no credentials.

For routine republishing, use the friendly operator helper with the Pantry authority defaults built in (dry run by default, step-by-step progress, and a hidden app-password prompt for publishing):

```bash
npm run republish-lexicons -- --help   # help page with defaults and safety notes
npm run republish-lexicons             # safe dry run; no password or network
npm run republish-lexicons -- --publish  # live publish; prompts for an app password
```

The lower-level script is available when overriding the account/PDS with environment variables:

```bash
node scripts/publish-lexicons.mjs --help
node scripts/publish-lexicons.mjs --dry-run --did <publisher-did>
```

The dry run makes no network request and prints all four NSIDs plus:

```text
Name:  _lexicon.pantry.grrrck.xyz
Type:  TXT
Value: did=<publisher-did>
```

With explicit operator authorization, sign in to the operator-chosen PDS as the authority account and run the live publish using operator-provided credentials in the environment (use an app password; never commit, paste into docs, or print secrets):

```bash
export PANTRY_PUBLISH_PDS_URL=https://bsky.social   # or the chosen PDS origin
export PANTRY_PUBLISH_IDENTIFIER=<authority-handle-or-did>
read -rs PANTRY_PUBLISH_PASSWORD                    # enter the app password without echo
export PANTRY_PUBLISH_PASSWORD
node scripts/publish-lexicons.mjs --publish --did <expected-authority-did>
unset PANTRY_PUBLISH_PASSWORD
```

The script refuses `--publish` without the environment credentials, aborts before writing if the signed-in DID does not match `--did`/`PANTRY_LEXICON_DID`, and never logs passwords or tokens. Re-running is idempotent (it updates the same four record keys), but published Lexicon identifiers are public and effectively permanent: make only compatible changes, or use new NSIDs for breaking changes. Published schemas are public records; household pantry Space records remain non-public.

In Cloudflare DNS, add or retain the TXT record pointing the authority domain at that account DID, then verify resolution from NSID → `_lexicon.pantry.grrrck.xyz` TXT → DID → PDS `com.atproto.lexicon.schema` record for all four NSIDs:

```bash
dig +short TXT _lexicon.pantry.grrrck.xyz
# expected: "did=<publisher-did>"
```

A resolving service looks up the exact `_lexicon.pantry.grrrck.xyz` record, resolves the DID document to the PDS endpoint, and fetches `at://<did>/com.atproto.lexicon.schema/<nsid>` (for example via atproto Lexicon resolution tooling or the PDS `com.atproto.repo.getRecord` XRPC). The Space type lexicon and record lexicons must resolve before OAuth `space:` scopes for them are accepted; otherwise a PDS can reject sign-in with `invalid_scope`.

### 6. Complete live verification

After the app, HTTPS, and Lexicons are live, perform real-account and installed-iPhone-PWA verification on `https://pantry.grrrck.xyz/` with at least two atproto accounts/PDSes, record the observed URLs/DNS/device results, and confirm no secrets or certificates are committed. Unit tests use fake backends and never make live network, PDS, OAuth, or DNS calls; real behavior is verified by the operator.

## Main workflows

- **Scan sounds & haptics:** Scans play an ascending chime (plus a short vibration where supported) when the item is already in your pantry or found via product lookup, and a lower double tone (plus a double vibration) when no product match is found. The speaker button mutes sounds without disabling haptics. Note: iOS Safari does not support browser vibration (`navigator.vibrate`); Android Chrome does.
- **Put away:** Choose **Put away** and scan everything you want to put away. Each scan goes into a persistent queue, and scanning the same barcode again increases its count (pull a label away briefly before scanning another identical package). Undo the last scan anytime with the **Undo** button next to the last-scan status. When you're done, tap **Review** — this turns the camera off — to step through items, edit names/details/quantities, and **Add all** in one batch, which takes you back to the Pantry. Tap **Back to scanner** if you want to scan more instead. The queue and your edits stay in `localStorage` even if you close the scanner, walk away, reload, or the app crashes — reopen it later from the queue card on the Pantry screen.
- **Use:** Choose **Use an item**, scan, and confirm. Usage clamps at zero and every adjustment can be undone.
- **Shop & check at the store:** Tap **Shop** in the bottom action bar (or the desktop left rail) and choose **Plan** or **Check**. **Check** scans barcodes to show how many are at home without changing counts unless you tap Add/Use. The barcode icon inside the pantry search field (expanded via the search icon in the top toolbar, between `+` and the cart) is a shortcut straight into Check mode.
- **Grocery planning:** Low/out counts sit in the pantry filter chips, and the **Shopping list** contains **only the items you pick** — nothing is added automatically just because stock is low or out. Tap **Shop → Plan** (or open the cart and choose **Add/remove items** at the bottom): each card's `−`/`+` stepper switches to `N [ ]`, showing pantry stock next to a checkbox. Tap items to check or uncheck them, then use the bottom bar's **Done** or **View list** to finish or copy/share the clean text list (cart badge shows how many items are on your list). New items start with Low-stock warning **off** (threshold `0` — items still show **Out** at `0`); turn on a Low warning only for items you want watched by raising the threshold in review or item details.
- **Weekly usage:** Open **Settings → Usage & activity** for items consumed in the last 7 days, a rolling 4-week weekly average, and full history with undo. Individual item pace also appears in each item's detail sheet.
- **Backup:** Settings exports/imports JSON backups. Local-only data is stored in `localStorage` on the device with no account required, and local-only import replaces the saved pantry. Shared household mode exports the folded household view from cached records (works offline) and imports by merging into the household pantry without deleting or rewriting another member's records. Leaving shared sync also offers a folded backup and an own-records export (see **Leave, sign out, and exit**). The production build includes a small service worker for offline app-shell loading; it checks for a new build on launch and when the app returns to the foreground, then reloads once when the updated shell takes over.

## Dependencies

Runtime dependencies are deliberately minimal, with no Pantry-operated sync server:

- `svelte` — UI
- `@zxing/browser` and `@zxing/library` — 1D barcode decoding, loaded lazily
- `@atproto/oauth-client-browser` — official AT Protocol browser OAuth client for optional shared sync, loaded lazily only when sign-in/callback/restore needs it
- `@atproto/lex-space` and `@atproto/lex` — official AT Protocol Space and Lexicon SDKs behind the lazy Space/transport adapters, loaded only on shared-sync operations
- Vite, TypeScript, and `svelte-check` — build tooling

Local-only startup loads no AT Protocol SDK chunk and makes no auth or sync request. Shared sync uses only official AT Protocol packages behind adapter boundaries; tests use fake SDK/HTTP bindings and make no live network calls. Product lookup, barcode rules, and offline scanning behavior are unchanged from the sections above and below.

### Barcode approach (researched before implementation)

The app owns one camera stream and swaps only the frame decoder:

1. **Native `BarcodeDetector` on Android Chromium** — zero JS decoder download, hardware/Play Services accelerated. It is feature-checked per format.
2. **Lazy ZXing 1D reader everywhere else** — iOS Safari still does not ship a working enabled-by-default `BarcodeDetector`, so ZXing (`EAN_13`, `UPC_A`, `EAN_8` only) loads on demand from our own canvas loop. Both loops validate GS1 check digits and require two matching live reads before opening confirmation.

We own the `MediaStream` and canvas loop rather than handing camera lifecycle to a library, preventing ZXing or another library from stopping/restarting tracks underneath the confirmation sheet. The scanner itself stays mounted while you confirm, so consecutive items do not restart the camera. The custom service worker precaches lazy build chunks for offline scanning. Photo-library scanning and manual barcode entry are always available.

Product lookup uses the current **Open Food Facts v3.6 API with `product_type=all`** (which follows CORS-enabled redirects across food, beauty, pet food, and products databases). UPCitemdb's trial endpoint was intentionally rejected because its responses restrict CORS to `www.upcitemdb.com`. Results are cached locally (90-day hits, shorter negative cache).
