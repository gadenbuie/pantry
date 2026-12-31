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

  const iosInvite = installPromptCopy('ios', 'invite');
  assert.equal(iosInvite.title, 'Save Pantry first, then paste this invite');
  assert.match(iosInvite.detail, /Copy this invite link/);
  assert.match(iosInvite.detail, /Add to Home Screen/);
  assert.match(iosInvite.detail, /Join a household Space/);
  assert.match(iosInvite.detail, /paste the link/i);

  const androidInvite = installPromptCopy('android', 'invite');
  assert.equal(androidInvite.title, 'Install Pantry first, then paste this invite');
  assert.match(androidInvite.detail, /Copy this invite link/);
  assert.match(androidInvite.detail, /Install app or Add to Home screen/);
  assert.match(androidInvite.detail, /Join a household Space/);
  assert.match(androidInvite.detail, /paste the link/i);
});

test('resolveInstallPrompt hides on standalone, signed-in, dismissed, and desktop', () => {
  const base = { userAgent: IPHONE_UA, platform: 'iPhone' };
  assert.equal(resolveInstallPrompt(base)?.platform, 'ios');
  assert.equal(resolveInstallPrompt({ ...base, standalone: true }), null);
  assert.equal(resolveInstallPrompt({ ...base, signedIn: true }), null);
  assert.equal(resolveInstallPrompt({ ...base, dismissed: true }), null);
  assert.equal(resolveInstallPrompt({ userAgent: DESKTOP_UA, platform: 'MacIntel' }), null);
  assert.equal(resolveInstallPrompt(base, 'invite')?.title, 'Save Pantry first, then paste this invite');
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
  const card = readFileSync(
    new URL('../src/components/InstallPromptCard.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /import \{[\s\S]*?resolveInstallPrompt,[\s\S]*?\} from '\.\.\/lib\/installPrompt'/);
  assert.match(source, /import InstallPromptCard from '\.\.\/components\/InstallPromptCard\.svelte'/);
  assert.match(source, /export let signedIn = false;/);
  assert.match(
    source,
    /\$: showInstallPrompt = Boolean\([\s\S]*?installPrompt &&[\s\S]*?viewPhase === 'empty' &&[\s\S]*?!signedIn &&[\s\S]*?queueCount === 0 &&[\s\S]*?listCount === 0[\s\S]*?\)/,
    'the install prompt is withheld until the pantry is truly empty, not while hydrating'
  );
  assert.match(source, /\$: viewPhase = resolvePantryViewPhase\(\{ hydrating, itemCount: allCount \}\);/);
  assert.match(
    source,
    /<InstallPromptCard[\s\S]*?platform=\{installPrompt\.platform\}[\s\S]*?onDismiss=\{dismissInstallPrompt\}[\s\S]*?dismissText="Not now"[\s\S]*?\/>/
  );
  assert.match(source, /localStorage\.getItem\(STORAGE_KEYS\.installPromptDismissed\)/);
  assert.match(source, /localStorage\.setItem\(STORAGE_KEYS\.installPromptDismissed, '1'\)/);
  assert.match(source, /matchMedia\('\(display-mode: standalone\)'\)/);
  assert.match(card, /class="install-backdrop"/);
  assert.match(card, /\{@attach portal\}/);
  assert.match(card, /document\.body\.appendChild\(node\)/);
  assert.match(card, /class="install-sheet"/);
  assert.match(card, /role="dialog"/);
  assert.match(card, /aria-modal="true"/);
  assert.match(card, /aria-labelledby="install-prompt-title"/);
  assert.match(card, /aria-label=\{dismissAriaLabel\}/);
  assert.match(card, /\$: showArrow = platform === 'ios';/);
  assert.match(card, /\{#if showArrow\}[\s\S]*?class="install-arrow"/);
  assert.match(card, /\.install-backdrop \{[\s\S]*?position: fixed;[\s\S]*?align-items: flex-end;/);
  assert.match(card, /\.install-sheet \{[\s\S]*?min-height: min\(42dvh, 360px\);[\s\S]*?max-height: min\(64dvh, 560px\);[\s\S]*?border-radius: 26px;/);
  assert.doesNotMatch(card, /border:\s*1px/);
  assert.match(card, /\.install-dismiss \{[\s\S]*?width: 44px;[\s\S]*?height: 44px;/);
  assert.match(card, /@keyframes install-sheet-up/);
  assert.match(card, /@keyframes install-arrow-bob/);
  assert.match(card, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(card, /{#if onCopy}/);
  assert.match(card, /class="primary-btn install-copy-btn"/);
  assert.match(card, /{#if copyStatus}[\s\S]*?role="status"/);
  assert.match(card, /{#if copyError}[\s\S]*?role="alert"/);
  assert.match(card, /{#if onDismiss && dismissText}/);
  assert.match(card, /window\.addEventListener\('keydown', handleKeydown, true\)/);

  const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');
  assert.match(app, /signedIn=\{authState\.phase === 'signed-in'\}/);
});

test('JoinSpaceFlow uses a distinct invite install card with Copy invite link and paste guidance', () => {
  const source = readFileSync(
    new URL('../src/components/JoinSpaceFlow.svelte', import.meta.url),
    'utf8'
  );
  assert.match(source, /import InstallPromptCard from '\.\/InstallPromptCard\.svelte'/);
  assert.match(source, /detectInstallPlatform,/);
  assert.match(source, /installPromptCopy,/);
  assert.match(source, /createInviteLink,/);
  assert.match(source, /\$: inviteInstallPrompt =[\s\S]*?invite && !standalone && installPlatform && !inviteInstallDismissed[\s\S]*?installPromptCopy\(installPlatform, 'invite'\)/);
  assert.match(
    source,
    /<InstallPromptCard[\s\S]*?title=\{inviteInstallPrompt\.title\}[\s\S]*?detail=\{inviteInstallPrompt\.detail\}[\s\S]*?platform=\{installPlatform\}[\s\S]*?copyLabel="Copy invite link"[\s\S]*?onCopy=\{handleCopyInviteLink\}[\s\S]*?copyStatus=\{inviteCopyStatus\}[\s\S]*?copyError=\{inviteCopyError\}[\s\S]*?dismissText="Continue in browser"[\s\S]*?onDismiss=\{dismissInviteInstallPrompt\}/
  );
  const copyHandler =
    source.match(/async function handleCopyInviteLink\(\): Promise<void> \{[\s\S]*?\n  \}/)?.[0] ?? '';
  assert.ok(copyHandler);
  assert.match(copyHandler, /createInviteLink\(invite\.spaceUri, inviteOptions\(\)\)/);
  assert.match(copyHandler, /await writeClipboard\(link\)/);
  assert.match(copyHandler, /Invite link copied\. Install Pantry, open the Home Screen icon, then paste it under Join a household Space\./);
  assert.match(copyHandler, /Couldn’t copy automatically\./);
});
