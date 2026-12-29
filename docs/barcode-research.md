# Barcode scanning & UPC lookup research

Researched December 2026 before choosing the implementation. Goal: minimal dependencies, low friction on a phone, offline-capable scanner, and no paid account required.

## Decision

- Own a single `getUserMedia` stream and `<video>` in Svelte; keep the camera mounted while the confirmation sheet is open.
- Use **native `BarcodeDetector` on Android Chromium** when supported formats include retail 1D formats.
- Lazily load **`@zxing/browser` + `@zxing/library`** for all other browsers, especially iOS Safari. Decode with `BrowserMultiFormatOneDReader` on our own canvas loop so ZXing never owns or stops our stream.
- Restrict formats to `EAN_13`, `UPC_A`, and `EAN_8` to reduce false positives. Validate GS1 check digits locally and require two matching live reads within 1.5 seconds.
- Offer photo-library decoding, typed barcode numbers, and barcode-free manual items as fallbacks.
- Look up unknown barcodes via **Open Food Facts v3.6 with `product_type=all`** (covers sibling Open Beauty / Pet Food / Products databases via CORS redirects), with local caching. Do not cache temporary network/rate-limit failures as product misses.

## Options compared

| Option | Findings | Decision |
| --- | --- | --- |
| Native `BarcodeDetector` | 0 KB JS and OS-accelerated on Android Chrome. iOS Safari still has it disabled behind a flag; WebKit bug 281848 reports broken detection even with the flag. Android Play Services model may return empty frames briefly on first use. | Use only after Android Chromium + `getSupportedFormats()` checks. Never rely on it alone. |
| `@zxing/browser` + `@zxing/library` | MIT / Apache-2.0, actively maintained (browser 0.2.1 Jul 2026, library 0.23.0 Apr 2026). Measured lazy bundle ~125 KB gzip. Works on iOS and Android via `getUserMedia`. Supports canvas and image element decoding. | Use as lazy cross-platform decoder. |
| `html5-qrcode` | Official README says maintenance mode; wraps DOM/UI or injects its own container, bundles ZXing (~110 KB gzip). Slightly nicer file scanning DX, but less control over camera stream and UI. | Not chosen. |
| `@ericblade/quagga2` | Strong 1D localization specialist (~48 KB gzip), very active recently, but callback/DOM ceremony, CPU-heavy localization, worker/state ownership, and extra false-positive tuning. | Reasonable future alternative if field tests show ZXing misses crumpled labels. |
| `barcode-detector` (ZXing-C++ WASM) | Unified BarcodeDetector-like API, potentially stronger tough-label reads, but ~414 KB gzip WASM and defaults to CDN WASM loading unless self-hosted. | Heavier than needed initially. |
| Scandit / Dynamsoft / STRICH | Best performance on glossy, curved, tiny, or damaged labels; closed-source multi-MB WASM and commercial licenses (~$1,000+/yr for Scandit; Dynamsoft starts ~$1,499/yr). | Overkill for a household app unless real-world testing demands it. |

## Product lookup findings

- **Open Food Facts:** Keyless and CORS `*`. Current version is v3 (v2 is marked deprecated). Product reads have a per-IP rate limit around 15 requests/minute. Product responses can use `status: "success_with_warnings"`, not just `"success"`, so non-empty `product` plus non-`failure` status must be accepted. `product_type=all` was verified live to follow cross-domain 302 redirects with CORS headers.
- **UPCitemdb trial:** Keyless trial is capped around 100 requests/day and 6 requests/minute, but live responses return `Access-Control-Allow-Origin: https://www.upcitemdb.com`, so browser PWA calls are CORS-blocked. Proxied trial calls would share one server IP quota. Excluded.
- **Barcode Lookup:** Paid production plans (~$99/month), API key in query string, Cloudflare 403 from foreign CORS origins, and contract terms requiring deletion of cached product data on termination. Excluded.
- **Verified by GS1:** Web portal with a small public daily query allowance; API access generally requires GS1 membership, and results are mostly brand owner/validation rather than rich product names. Not used.
- **BYOK BarcodeReport:** Optional future enhancement (CORS verified, free tier ~100 lookups/month with user-supplied API key). Left out of the default UI to avoid requiring extra accounts or decisions.

## Key sources

- https://developer.mozilla.org/en-US/docs/Web/API/BarcodeDetector
- https://caniuse.com/mdn-api_barcodedetector
- https://bugs.webkit.org/show_bug.cgi?id=281848
- https://github.com/zxing-js/browser
- https://github.com/ericblade/quagga2
- https://github.com/mebjas/html5-qrcode
- https://openfoodfacts.github.io/openfoodfacts-server/api/
- https://openfoodfacts.github.io/openfoodfacts-server/api/tutorials/scanning-cosmetics-pet-food-and-other-products/
- https://www.upcitemdb.com/wp/docs/main/development/api-rate-limits/
- https://www.barcodelookup.com/api
- https://barcodereport.com/barcode-api
