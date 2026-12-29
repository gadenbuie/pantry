# Pantry — Scan & Track

A simple, phone-first pantry tracker built with Svelte 5, TypeScript, and Vite. Track quantities, scan barcodes to put groceries away or use them, check stock at the store, see low/out-of-stock items, and estimate weekly usage.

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

The server **only serves static app files**. Pantry items, quantities, history, and the pending Put away scan queue (`pantry-dev-scan-queue-v1` / `pantry-prod-scan-queue-v1`) are stored in the **browser's `localStorage` on the device you use the app on**:

- Data entered in the phone browser lives on the phone, under that website's browser storage.
- Data entered in desktop Chrome/Safari lives on the computer, not in a shared database file on the server.
- Browsers partition `localStorage` by **exact origin**: scheme + hostname + port. `http://localhost:5174`, `https://192.168.1.20:8443`, and `https://gmba.local:8443` are three different origins.
- Installed iOS Home Screen web apps and ordinary Safari tabs can use separate storage containers. Pick one way to open your personal pantry and stick with it; use JSON backup export/import to move between containers or devices.

On top of browser origin isolation, the app explicitly namespaces its storage keys by data profile (including the product lookup cache):

| Command | Typical origin | Active profile | Pantry storage key |
| --- | --- | --- | --- |
| `npm run dev` | `http://localhost:5174` | Dev | `pantry-dev-data-v1` |
| `npm run dev:lan` | `https://<host>:5174` | Dev (amber DEV banner shown) | `pantry-dev-data-v1` |
| `npm run lan` | `https://<host>:8443` | Production / personal | `pantry-prod-data-v1` |
| `npm run preview` | `http://localhost:4173` | Production build, separate origin | `pantry-prod-data-v1` |

Practical guidance:

- Use **`npm run lan` + port 8443** as your everyday personal URL. Its fixed port is separate from dev's 5174, and its keys use `pantry-prod-*`.
- Use `npm run dev` or `npm run dev:lan` (port 5174) for experiments and tests. Both use `pantry-dev-*` keys, and LAN dev shows a visible **Dev data** banner. Settings also displays the current profile, exact origin, and storage key, and its "Clear data" action only clears the active profile.
- **Always use the same bookmarked address** for personal data. Switching from `gmba.local` to a raw IP address on the same port changes the browser origin, so the pantry will look empty until you switch back (or import a backup). On Android where `.local` resolution is unreliable, reserve your computer's LAN IP in the router or keep using one consistent IP bookmark.
- JSON backups are named `pantry-dev-backup-YYYY-MM-DD.json` or `pantry-prod-backup-YYYY-MM-DD.json` and can be imported into either profile.

Other commands:

```bash
npm run check     # TypeScript + Svelte diagnostics
npm test          # Unit tests for pantry logic, scan queue/batch commit, lookup caching, and profile keys
npm run build     # Production build in dist/
npm run preview   # HTTP preview on localhost:4173 (testing only; separate origin from npm run lan)
```

## Main workflows

- **Scan sounds & haptics:** Scans play an ascending chime (plus a short vibration where supported) when the item is already in your pantry or found via product lookup, and a lower double tone (plus a double vibration) when no product match is found. The speaker button mutes sounds without disabling haptics. Note: iOS Safari does not support browser vibration (`navigator.vibrate`); Android Chrome does.
- **Put away:** Choose **Put away** and scan everything you want to put away. Each scan goes into a persistent queue, and scanning the same barcode again increases its count (pull a label away briefly before scanning another identical package). Undo the last scan anytime with the **Undo** button next to the last-scan status. When you're done, tap **Review** — this turns the camera off — to step through items, edit names/details/quantities, and **Add all** in one batch, which takes you back to the Pantry. Tap **Back to scanner** if you want to scan more instead. The queue and your edits stay in `localStorage` even if you close the scanner, walk away, reload, or the app crashes — reopen it later from the queue card on the Pantry screen.
- **Use:** Choose **Use an item**, scan, and confirm. Usage clamps at zero and every adjustment can be undone.
- **Shop & check at the store:** Tap **Shop** in the bottom action bar (or the desktop left rail) and choose **Plan** or **Check**. **Check** scans barcodes to show how many are at home without changing counts unless you tap Add/Use. The barcode icon inside the pantry search field (expanded via the search icon in the top toolbar, between `+` and the cart) is a shortcut straight into Check mode.
- **Grocery planning:** Low/out counts sit in the pantry filter chips, and the **Shopping list** contains **only the items you pick** — nothing is added automatically just because stock is low or out. Tap **Shop → Plan** (or open the cart and choose **Add/remove items** at the bottom): each card's `−`/`+` stepper switches to `N [ ]`, showing pantry stock next to a checkbox. Tap items to check or uncheck them, then use the bottom bar's **Done** or **View list** to finish or copy/share the clean text list (cart badge shows how many items are on your list). New items start with Low-stock warning **off** (threshold `0` — items still show **Out** at `0`); turn on a Low warning only for items you want watched by raising the threshold in review or item details.
- **Weekly usage:** Open **Settings → Usage & activity** for items consumed in the last 7 days, a rolling 4-week weekly average, and full history with undo. Individual item pace also appears in each item's detail sheet.
- **Backup:** Settings exports/imports JSON backups. Data is stored in `localStorage` on the device, with no account required. The production build includes a small service worker for offline app-shell loading.

## Dependencies

Runtime dependencies are deliberately minimal:

- `svelte` — UI
- `@zxing/browser` and `@zxing/library` — 1D barcode decoding, loaded lazily
- Vite, TypeScript, and `svelte-check` — build tooling

### Barcode approach (researched before implementation)

The app owns one camera stream and swaps only the frame decoder:

1. **Native `BarcodeDetector` on Android Chromium** — zero JS decoder download, hardware/Play Services accelerated. It is feature-checked per format.
2. **Lazy ZXing 1D reader everywhere else** — iOS Safari still does not ship a working enabled-by-default `BarcodeDetector`, so ZXing (`EAN_13`, `UPC_A`, `EAN_8` only) loads on demand from our own canvas loop. Both loops validate GS1 check digits and require two matching live reads before opening confirmation.

We own the `MediaStream` and canvas loop rather than handing camera lifecycle to a library, preventing ZXing or another library from stopping/restarting tracks underneath the confirmation sheet. The scanner itself stays mounted while you confirm, so consecutive items do not restart the camera. The custom service worker precaches lazy build chunks for offline scanning. Photo-library scanning and manual barcode entry are always available.

Product lookup uses the current **Open Food Facts v3.6 API with `product_type=all`** (which follows CORS-enabled redirects across food, beauty, pet food, and products databases). UPCitemdb's trial endpoint was intentionally rejected because its responses restrict CORS to `www.upcitemdb.com`. Results are cached locally (90-day hits, shorter negative cache).
