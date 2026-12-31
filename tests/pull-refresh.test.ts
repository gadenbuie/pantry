import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  beginPullRefresh,
  classifyPullRefreshCycle,
  completePullRefresh,
  createPullRefreshState,
  describePullRefresh,
  dismissPullRefresh,
  endPullRefresh,
  isPullRefreshActive,
  isPullRefreshSettled,
  movePullRefresh,
  PULL_REFRESH_INDICATOR_HEIGHT,
  PULL_REFRESH_MAX_PULL,
  PULL_REFRESH_SLOP,
  PULL_REFRESH_THRESHOLD,
  type PullRefreshState,
  type PullTouchPoint
} from '../src/lib/pullToRefresh.ts';

function touch(clientY: number, clientX = 20, identifier = 1): PullTouchPoint {
  return { clientX, clientY, identifier };
}

function begin(
  state: PullRefreshState = createPullRefreshState(),
  options: { touches?: PullTouchPoint[]; scrollY?: number; enabled?: boolean } = {}
): PullRefreshState {
  return beginPullRefresh(state, {
    enabled: options.enabled ?? true,
    touches: options.touches ?? [touch(100)],
    scrollY: options.scrollY ?? 0
  });
}

function move(
  state: PullRefreshState,
  clientY: number,
  options: { clientX?: number; touches?: PullTouchPoint[]; scrollY?: number; enabled?: boolean } = {}
) {
  return movePullRefresh(state, {
    enabled: options.enabled ?? true,
    touches: options.touches ?? [touch(clientY, options.clientX ?? 20)],
    scrollY: options.scrollY ?? 0
  });
}

test('pull-to-refresh is inert when disabled and only tracks one touch at scroll top', () => {
  const idle = createPullRefreshState();
  assert.equal(begin(idle, { enabled: false }).status, 'idle');
  assert.equal(begin(idle, { scrollY: 1 }).status, 'idle');
  assert.equal(
    begin(idle, { touches: [touch(100, 10, 1), touch(100, 40, 2)] }).status,
    'idle',
    'two-finger touches never start a pull (pinch zoom stays free)'
  );

  const tracking = begin(idle);
  assert.equal(tracking.status, 'tracking');
  assert.equal(tracking.touchId, 1);

  const secondFinger = begin(tracking, { touches: [touch(100, 10, 1), touch(100, 40, 2)] });
  assert.equal(secondFinger.status, 'idle', 'a second finger cancels an in-progress pull');

  const armed = move(begin(idle), 100 + PULL_REFRESH_SLOP + PULL_REFRESH_THRESHOLD * 2).state;
  assert.equal(armed.status, 'armed');
  const secondFingerOnArmed = begin(armed, { touches: [touch(100, 10, 1), touch(100, 40, 2)] });
  assert.equal(secondFingerOnArmed.status, 'idle', 'a second finger cancels an armed pull');
});

test('pull refresh active lifecycle spans gesture and feedback and clears when dismissed to idle', () => {
  assert.equal(isPullRefreshActive('idle'), false);

  let state = begin(createPullRefreshState());
  assert.equal(state.status, 'tracking');
  assert.equal(isPullRefreshActive(state.status), true);

  state = move(state, 100 + PULL_REFRESH_SLOP + 20).state;
  assert.equal(state.status, 'pulling');
  assert.equal(isPullRefreshActive(state.status), true);

  state = move(state, 100 + PULL_REFRESH_SLOP + PULL_REFRESH_THRESHOLD * 2).state;
  assert.equal(state.status, 'armed');
  assert.equal(isPullRefreshActive(state.status), true);

  state = endPullRefresh(state).state;
  assert.equal(state.status, 'refreshing');
  assert.equal(isPullRefreshActive(state.status), true);

  const success = completePullRefresh(state, 'refreshed');
  assert.equal(isPullRefreshActive(success.status), true);
  assert.equal(isPullRefreshActive(completePullRefresh(state, 'error').status), true);
  assert.equal(isPullRefreshActive(completePullRefresh(state, 'inactive').status), true);
  assert.equal(isPullRefreshActive(dismissPullRefresh(success).status), false);
});

test('small jitter, horizontal swipes, upward drags, and lost scroll top cancel without preventDefault', () => {
  const tracking = begin();

  const jitter = move(tracking, 100 + PULL_REFRESH_SLOP - 1);
  assert.equal(jitter.state.status, 'tracking');
  assert.equal(jitter.preventDefault, false);

  const horizontal = move(tracking, 103, { clientX: 40 });
  assert.equal(horizontal.state.status, 'idle');
  assert.equal(horizontal.preventDefault, false);

  const upward = move(tracking, 80);
  assert.equal(upward.state.status, 'idle');
  assert.equal(upward.preventDefault, false);

  const pulling = move(tracking, 100 + PULL_REFRESH_SLOP + 20);
  assert.equal(pulling.state.status, 'pulling');
  assert.equal(pulling.preventDefault, true);

  const scrolled = move(pulling.state, 100 + PULL_REFRESH_SLOP + 40, { scrollY: 4 });
  assert.equal(scrolled.state.status, 'idle');
  assert.equal(scrolled.preventDefault, false);
});

test('pull distance resists, arms at threshold, and caps at max pull', () => {
  const tracking = begin();
  const below = move(tracking, 100 + PULL_REFRESH_SLOP + 40);
  assert.equal(below.state.engaged, true);
  assert.equal(below.state.status, 'pulling');
  assert.ok(below.state.distance > 0 && below.state.distance < PULL_REFRESH_THRESHOLD);
  assert.equal(below.preventDefault, true);

  const rawForThreshold = PULL_REFRESH_SLOP + PULL_REFRESH_THRESHOLD * 2;
  const armed = move(tracking, 100 + rawForThreshold);
  assert.equal(armed.state.status, 'armed');
  assert.equal(armed.state.distance, PULL_REFRESH_THRESHOLD);

  const capped = move(tracking, 100 + 1000);
  assert.equal(capped.state.status, 'armed');
  assert.equal(capped.state.distance, PULL_REFRESH_MAX_PULL);
});

test('releasing below threshold or cancelling does not refresh; armed release starts refreshing', () => {
  const below = move(begin(), 100 + PULL_REFRESH_SLOP + 30).state;
  const releasedBelow = endPullRefresh(below);
  assert.equal(releasedBelow.shouldRefresh, false);
  assert.equal(releasedBelow.state.status, 'idle');

  const armed = move(begin(), 100 + PULL_REFRESH_SLOP + PULL_REFRESH_THRESHOLD * 2).state;
  assert.equal(armed.status, 'armed');
  const cancelled = endPullRefresh(armed, { cancelled: true });
  assert.equal(cancelled.shouldRefresh, false);
  assert.equal(cancelled.state.status, 'idle');

  const released = endPullRefresh(armed);
  assert.equal(released.shouldRefresh, true);
  assert.equal(released.state.status, 'refreshing');
  assert.equal(released.state.distance, 0);
});

test('rapid touches are ignored while refreshing and completion maps outcomes to feedback', () => {
  const armed = move(begin(), 100 + PULL_REFRESH_SLOP + PULL_REFRESH_THRESHOLD * 2).state;
  const refreshing = endPullRefresh(armed).state;

  const during = begin(refreshing);
  assert.equal(during, refreshing, 'touchstart during refresh is ignored');
  const duringMove = move(refreshing, 400);
  assert.equal(duringMove.state, refreshing);
  assert.equal(duringMove.preventDefault, false);
  const duringEnd = endPullRefresh(refreshing);
  assert.equal(duringEnd.shouldRefresh, false);
  assert.equal(duringEnd.state, refreshing);

  const success = completePullRefresh(refreshing, 'refreshed');
  assert.equal(success.status, 'success');
  assert.equal(describePullRefresh(success).label, 'Pantry up to date');
  assert.equal(dismissPullRefresh(success).status, 'idle');
  assert.equal(isPullRefreshSettled(success.status), true);

  const failed = completePullRefresh(refreshing, 'error');
  assert.equal(failed.status, 'error');
  const failedView = describePullRefresh(failed);
  assert.equal(failedView.label, 'Couldn’t refresh');
  assert.equal(failedView.tone, 'error');

  const paused = completePullRefresh(refreshing, 'inactive');
  assert.equal(paused.status, 'inactive');
  assert.equal(describePullRefresh(paused).label, 'Sync paused');

  assert.equal(completePullRefresh(success, 'error').status, 'success', 'late completion is ignored');
});

test('indicator view exposes pull height/opacity, thresholds, and reduced-motion friendly flags', () => {
  const idle = describePullRefresh(createPullRefreshState());
  assert.equal(idle.height, 0);
  assert.equal(idle.label, '');
  assert.equal(idle.dragging, false);

  const tracking = describePullRefresh(begin());
  assert.equal(tracking.height, 0);

  const pulling = move(begin(), 100 + PULL_REFRESH_SLOP + 24).state;
  const pullingView = describePullRefresh(pulling);
  assert.equal(pullingView.label, 'Pull down to refresh');
  assert.ok(pullingView.height > 0 && pullingView.height <= PULL_REFRESH_INDICATOR_HEIGHT);
  assert.ok(pullingView.opacity > 0 && pullingView.opacity <= 1);
  assert.equal(pullingView.dragging, true);
  assert.equal(pullingView.spinning, false);

  const armed = move(begin(), 100 + PULL_REFRESH_SLOP + PULL_REFRESH_THRESHOLD * 2).state;
  const armedView = describePullRefresh(armed);
  assert.equal(armedView.label, 'Release to refresh');
  assert.equal(armedView.height, PULL_REFRESH_INDICATOR_HEIGHT);
  assert.equal(armedView.opacity, 1);

  const refreshing = describePullRefresh(endPullRefresh(armed).state);
  assert.equal(refreshing.label, 'Refreshing household pantry…');
  assert.equal(refreshing.height, PULL_REFRESH_INDICATOR_HEIGHT);
  assert.equal(refreshing.busy, true);
  assert.equal(refreshing.spinning, true);
});

test('classifyPullRefreshCycle distinguishes refreshed, error, and paused/inactive cycles', () => {
  const ok = { ok: true } as const;
  const failed = { ok: false } as const;
  assert.equal(classifyPullRefreshCycle({ flush: ok, pull: ok }), 'refreshed');
  assert.equal(classifyPullRefreshCycle({ flush: failed, pull: ok }), 'error');
  assert.equal(classifyPullRefreshCycle({ flush: ok, pull: failed }), 'error');
  assert.equal(classifyPullRefreshCycle({ flush: ok, pull: null }), 'inactive');
  assert.equal(classifyPullRefreshCycle({ flush: null, pull: ok }), 'inactive');
  assert.equal(classifyPullRefreshCycle(null), 'inactive');
  assert.equal(classifyPullRefreshCycle(undefined), 'inactive');
});

test('PantryView wires a shared-only, aria-live, borderless pull-to-refresh surface', () => {
  const view = readFileSync(new URL('../src/views/PantryView.svelte', import.meta.url), 'utf8');
  assert.match(view, /from '\.\.\/lib\/pullToRefresh'/);
  assert.match(view, /export let syncMode: HouseholdSyncMode = 'local-only';/);
  assert.match(view, /export let onPullRefresh: \(\(\) => Promise<PullRefreshOutcome>\) \| null = null;/);
  assert.match(view, /\$: pullRefreshEnabled = syncMode === 'shared' && viewPhase !== 'loading';/);
  assert.match(view, /bind:this=\{pageElement\}/);
  assert.match(view, /\$: syncPullRefreshListeners\(pageElement, pullRefreshEnabled\);/);
  const pullMarkup =
    view.match(/<div\s+class="pull-refresh"[\s\S]*?<div class="pull-refresh-pill"[\s\S]*?<\/div>\s*<\/div>/)?.[0] ?? '';
  assert.ok(pullMarkup, 'pull-to-refresh indicator markup block exists');
  assert.match(pullMarkup, /class="pull-refresh"/);
  assert.match(pullMarkup, /role="status"/);
  assert.match(pullMarkup, /aria-live="polite"/);
  assert.match(pullMarkup, /\{pullRefreshView\.label\}/);
  assert.doesNotMatch(pullMarkup, /pantry-loading/);
  assert.match(view, /addEventListener\('touchstart', handleTouchStart, \{ passive: true \}\)/);
  assert.match(view, /addEventListener\('touchmove', handleTouchMove, \{ passive: false \}\)/);
  assert.match(view, /addEventListener\('touchend', handleTouchEnd, \{ passive: true \}\)/);
  assert.match(view, /addEventListener\('touchcancel', handleTouchCancel, \{ passive: true \}\)/);
  assert.match(
    view,
    /function syncPullRefreshClass\(active: boolean\): void \{[\s\S]*?document\.documentElement\.classList\.toggle\('pantry-pull-refresh', active\);/
  );
  assert.match(
    view,
    /\$: syncPullRefreshClass\(pullRefreshEnabled && isPullRefreshActive\(pullState\.status\)\);/
  );
  assert.doesNotMatch(view, /root\?\.classList\.add\('pantry-pull-refresh'\)/);
  assert.match(view, /root\?\.classList\.remove\('pantry-pull-refresh'\)/);
  assert.match(view, /target\.closest\('input, textarea, select'\)/);
  const touchStart = view.match(/function handleTouchStart\(event: TouchEvent\): void \{[\s\S]*?\n    \}/)?.[0] ?? '';
  assert.ok(touchStart, 'handleTouchStart exists');
  const multiTouchCheck = touchStart.indexOf('touches.length > 1');
  assert.notEqual(multiTouchCheck, -1, 'multi-touch cancels even when a finger lands on an input');
  assert.ok(
    multiTouchCheck < touchStart.indexOf('isPullRefreshInputTarget(event.target)'),
    'multi-touch cancellation runs before the input-target guard'
  );
  const touchEnd = view.match(/function handleTouchEnd\(event: TouchEvent\): void \{[\s\S]*?\n    \}/)?.[0] ?? '';
  assert.ok(touchEnd, 'handleTouchEnd exists');
  assert.match(touchEnd, /endPullRefresh\(pullState, \{ cancelled: event\.touches\.length > 0 \}\)/);
  assert.match(view, /if \(result\.preventDefault && event\.cancelable\) event\.preventDefault\(\);/);
  assert.match(view, /overscroll-behavior-y: contain/);
  assert.match(view, /@media \(pointer: coarse\)/);
  assert.match(view, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.pull-refresh \{ transition: none; \}[\s\S]*?\.pull-refresh-icon\.spinning :global\(svg\) \{ animation: none; \}/);
  const pullStyles = view.slice(view.indexOf('.pull-refresh {'), view.indexOf('.dev-profile-banner'));
  assert.doesNotMatch(pullStyles, /border:\s*1px/, 'no fingernail borders on the pull indicator');
});

test('App routes Pantry pull refresh through refreshNow without adding polling or transport code', () => {
  const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');
  const triggers = readFileSync(
    new URL('../src/lib/sync/triggers.ts', import.meta.url),
    'utf8'
  );
  assert.match(app, /import \{ classifyPullRefreshCycle, type PullRefreshOutcome \} from '\.\/lib\/pullToRefresh'/);
  assert.match(
    app,
    /async function handlePantryPullRefresh\(\): Promise<PullRefreshOutcome> \{[\s\S]*?triggers\.mode !== 'shared'[\s\S]*?classifyPullRefreshCycle\(await triggers\.refreshNow\(\)\)/
  );
  assert.match(app, /syncMode=\{syncStatus\.mode\}/);
  assert.match(app, /onPullRefresh=\{handlePantryPullRefresh\}/);
  assert.match(app, /async function handleRefreshSync\(\): Promise<HouseholdSyncSnapshot> \{[\s\S]*?await appSyncTriggers\?\.refreshNow\(\);[\s\S]*?return appSyncTriggers\?\.getSnapshot\(\)/);
  assert.match(triggers, /export const DEFAULT_TRIGGER_INTERVAL_MS = 45_000;/);
  assert.doesNotMatch(app, /setInterval\(/);
});
