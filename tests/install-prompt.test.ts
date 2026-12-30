import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  detectInstallPlatform,
  installPromptCopy,
  resolveInstallPrompt
} from '../src/lib/installPrompt.ts';
import { storageKeysForProfile } from '../src/lib/profile.ts';

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const ANDROID_TABLET_UA =
  'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

test('detects iPhone/iPad and Android phones but not desktops or Android tablets', () => {
  assert.equal(detectInstallPlatform({ userAgent: IPHONE_UA, platform: 'iPhone' }), 'ios');
  assert.equal(detectInstallPlatform({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)' }), 'ios');
  assert.equal(
    detectInstallPlatform({ userAgent: DESKTOP_UA, platform: 'MacIntel', maxTouchPoints: 5 }),
    'ios',
    'iPadOS desktop UA with touch points is treated as iOS'
  );
  assert.equal(detectInstallPlatform({ userAgent: ANDROID_UA, platform: 'Linux armv8l' }), 'android');
  assert.equal(detectInstallPlatform({ userAgent: ANDROID_TABLET_UA }), null);
  assert.equal(detectInstallPlatform({ userAgent: DESKTOP_UA, platform: 'MacIntel', maxTouchPoints: 0 }), null);
  assert.equal(detectInstallPlatform({}), null);
});

test('install copy is platform-specific and explains saving before signing in', () => {
  const ios = installPromptCopy('ios');
  assert.equal(ios.title, 'Save Pantry to your Home Screen');
  assert.match(ios.detail, /Share/);
  assert.match(ios.detail, /Add to Home Screen/i);
  assert.match(ios.detail, /Open the new Pantry icon/);
  assert.match(ios.detail, /sign in there/i);

  const android = installPromptCopy('android');
  assert.equal(android.title, 'Install Pantry on your phone');
  assert.match(android.detail, /browser menu/);
  assert.match(android.detail, /Install app or Add to Home screen/i);
  assert.match(android.detail, /sign in there/i);
});

test('resolveInstallPrompt hides on standalone, signed-in, dismissed, and desktop', () => {
  const base = { userAgent: IPHONE_UA, platform: 'iPhone' };
  assert.equal(resolveInstallPrompt(base)?.platform, 'ios');
  assert.equal(resolveInstallPrompt({ ...base, standalone: true }), null);
  assert.equal(resolveInstallPrompt({ ...base, signedIn: true }), null);
  assert.equal(resolveInstallPrompt({ ...base, dismissed: true }), null);
  assert.equal(resolveInstallPrompt({ userAgent: DESKTOP_UA, platform: 'MacIntel' }), null);
  assert.equal(
    resolveInstallPrompt({ userAgent: ANDROID_UA, platform: 'Linux armv8l' })?.platform,
    'android'
  );
});

test('install prompt dismissal key is profile-namespaced', () => {
  const dev = storageKeysForProfile('dev');
  const prod = storageKeysForProfile('prod');
  assert.match(dev.installPromptDismissed, /^pantry-dev-install-prompt-dismissed/);
  assert.match(prod.installPromptDismissed, /^pantry-prod-install-prompt-dismissed/);
  assert.notEqual(dev.installPromptDismissed, prod.installPromptDismissed);
});

test('PantryView shows a dismissible borderless install card only before sign-in', () => {
  const source = readFileSync(
    new URL('../src/views/PantryView.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /import \{[\s\S]*?resolveInstallPrompt,[\s\S]*?\} from '\.\.\/lib\/installPrompt'/);
  assert.match(source, /export let signedIn = false;/);
  assert.match(source, /\$: showInstallPrompt = Boolean\(installPrompt && !signedIn\);/);
  assert.match(source, /class="install-card"/);
  assert.match(source, /aria-label="Save Pantry to your Home Screen"/);
  assert.match(source, /aria-label="Dismiss save-to-home-screen tip"/);
  assert.match(source, /localStorage\.getItem\(STORAGE_KEYS\.installPromptDismissed\)/);
  assert.match(source, /localStorage\.setItem\(STORAGE_KEYS\.installPromptDismissed, '1'\)/);
  assert.match(source, /matchMedia\('\(display-mode: standalone\)'\)/);
  assert.match(source, /\.install-card \{[^}]*border: 0;/);
  assert.match(source, /\.install-dismiss \{[^}]*min-height: 44px;/);
  assert.doesNotMatch(source, /\.install-card \{[^}]*border:\s*1px/);

  const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');
  assert.match(app, /signedIn=\{authState\.phase === 'signed-in'\}/);
});
