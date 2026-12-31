/**
 * Pure pull-to-refresh gesture and feedback state machine for the Pantry
 * screen. It imports no browser, Svelte, or sync code: callers feed touch
 * points, scroll offset, and eligibility, and apply the returned state plus
 * `preventDefault` to the active touchmove event. The gesture only starts at
 * the top of the page with a single touch and never blocks normal scrolling,
 * horizontal swipes, or pinch zoom.
 */

export type PullRefreshStatus =
  | 'idle'
  | 'tracking'
  | 'pulling'
  | 'armed'
  | 'refreshing'
  | 'success'
  | 'error'
  | 'inactive';

/** Result of one manual refresh triggered by a pull. */
export type PullRefreshOutcome = 'refreshed' | 'error' | 'inactive';

export interface PullTouchPoint {
  clientX: number;
  clientY: number;
  identifier?: number;
}

export interface PullRefreshState {
  status: PullRefreshStatus;
  /** Resisted pull distance in CSS pixels, capped at `PULL_REFRESH_MAX_PULL`. */
  distance: number;
  touchId: number | null;
  startX: number | null;
  startY: number | null;
  /** True once the downward pull crossed the start slop. */
  engaged: boolean;
}

export interface PullRefreshInput {
  enabled: boolean;
  touches: readonly PullTouchPoint[];
  scrollY: number;
}

export interface PullRefreshMoveResult {
  state: PullRefreshState;
  /** True only while an engaged downward pull should suppress native overscroll. */
  preventDefault: boolean;
}

export interface PullRefreshEndResult {
  state: PullRefreshState;
  shouldRefresh: boolean;
}

/** Minimum downward travel before the pull engages (keeps taps/clicks untouched). */
export const PULL_REFRESH_SLOP = 8;
/** Finger travel multiplier while pulling. */
export const PULL_REFRESH_RESISTANCE = 0.5;
/** Resisted distance at which releasing triggers refresh. */
export const PULL_REFRESH_THRESHOLD = 56;
/** Maximum resisted distance while pulling. */
export const PULL_REFRESH_MAX_PULL = 72;
/** Visible height of the indicator pill while active or showing feedback. */
export const PULL_REFRESH_INDICATOR_HEIGHT = 56;
/** How long success/error/inactive feedback stays visible before collapsing. */
export const PULL_REFRESH_RESULT_MS = 1400;

export type PullRefreshTone = 'idle' | 'pull' | 'refresh' | 'success' | 'error' | 'muted';

export interface PullRefreshView {
  label: string;
  height: number;
  opacity: number;
  tone: PullRefreshTone;
  dragging: boolean;
  busy: boolean;
  spinning: boolean;
}

export function createPullRefreshState(): PullRefreshState {
  return {
    status: 'idle',
    distance: 0,
    touchId: null,
    startX: null,
    startY: null,
    engaged: false
  };
}

export function isPullRefreshSettled(status: PullRefreshStatus): boolean {
  return status === 'success' || status === 'error' || status === 'inactive';
}

/**
 * True while a pull gesture, refresh, or settled result feedback is active.
 * The Pantry screen uses this to toggle the shared gesture class on `<html>`
 * only for the lifetime of the gesture/feedback rather than the whole mount.
 */
export function isPullRefreshActive(status: PullRefreshStatus): boolean {
  return status !== 'idle';
}

function isTracking(status: PullRefreshStatus): boolean {
  return status === 'tracking' || status === 'pulling' || status === 'armed';
}

function resistedDistance(rawTravel: number): number {
  const travel = Math.max(0, rawTravel - PULL_REFRESH_SLOP);
  return Math.min(PULL_REFRESH_MAX_PULL, travel * PULL_REFRESH_RESISTANCE);
}

function statusForDistance(distance: number): 'pulling' | 'armed' {
  return distance >= PULL_REFRESH_THRESHOLD ? 'armed' : 'pulling';
}

function cancelIfTracking(state: PullRefreshState): PullRefreshState {
  return isTracking(state.status) ? createPullRefreshState() : state;
}

function singleTouch(state: PullRefreshState, touches: readonly PullTouchPoint[]): PullTouchPoint | null {
  if (touches.length !== 1) return null;
  const touch = touches[0];
  if (!touch) return null;
  if (state.touchId !== null && touch.identifier !== state.touchId) return null;
  return touch;
}

/**
 * Handle `touchstart`. Starts tracking only for a single touch at the top of
 * the page while the gesture is enabled. A second finger cancels tracking so
 * pinch zoom is never intercepted. New touches are ignored while a refresh is
 * in flight, and a new touch clears settled success/error/inactive feedback.
 */
export function beginPullRefresh(
  state: PullRefreshState,
  input: PullRefreshInput
): PullRefreshState {
  if (!input.enabled) return createPullRefreshState();
  if (state.status === 'refreshing') return state;
  if (input.scrollY > 0) return createPullRefreshState();
  if (input.touches.length !== 1) return createPullRefreshState();
  const touch = input.touches[0];
  if (!touch) return createPullRefreshState();
  return {
    status: 'tracking',
    distance: 0,
    touchId: touch.identifier ?? null,
    startX: touch.clientX,
    startY: touch.clientY,
    engaged: false
  };
}

/**
 * Handle `touchmove`. Before engaging, small jitter is ignored, horizontal
 * swipes and upward drags cancel so normal scrolling and the filter chip row
 * keep working. Once engaged, the pull follows the finger with resistance and
 * reports `preventDefault` to suppress native pull-to-refresh/overscroll.
 */
export function movePullRefresh(
  state: PullRefreshState,
  input: PullRefreshInput
): PullRefreshMoveResult {
  if (!input.enabled) {
    return { state: cancelIfTracking(state), preventDefault: false };
  }
  if (!isTracking(state.status)) {
    return { state, preventDefault: false };
  }
  if (input.scrollY > 0) {
    return { state: createPullRefreshState(), preventDefault: false };
  }
  if (input.touches.length !== 1) {
    return { state: createPullRefreshState(), preventDefault: false };
  }
  const touch = singleTouch(state, input.touches);
  if (!touch || state.startX === null || state.startY === null) {
    return { state: createPullRefreshState(), preventDefault: false };
  }
  const dx = touch.clientX - state.startX;
  const dy = touch.clientY - state.startY;

  if (!state.engaged) {
    const horizontal = Math.abs(dx);
    const vertical = Math.abs(dy);
    if (Math.max(horizontal, vertical) < PULL_REFRESH_SLOP) {
      return { state, preventDefault: false };
    }
    // Upward drags scroll the page; horizontal swipes drive the filter chips.
    if (dy <= 0 || horizontal > vertical) {
      return { state: createPullRefreshState(), preventDefault: false };
    }
    const distance = resistedDistance(dy);
    return {
      state: {
        ...state,
        status: statusForDistance(distance),
        distance,
        engaged: true
      },
      preventDefault: true
    };
  }

  const distance = resistedDistance(dy);
  return {
    state: {
      ...state,
      status: statusForDistance(distance),
      distance,
      engaged: true
    },
    preventDefault: true
  };
}

/**
 * Handle `touchend`/`touchcancel`. Armed releases start a refresh; everything
 * else returns to idle without refreshing.
 */
export function endPullRefresh(
  state: PullRefreshState,
  input: { cancelled?: boolean } = {}
): PullRefreshEndResult {
  if (!isTracking(state.status)) {
    return { state, shouldRefresh: false };
  }
  if (input.cancelled || state.status !== 'armed') {
    return { state: createPullRefreshState(), shouldRefresh: false };
  }
  return {
    state: {
      status: 'refreshing',
      distance: 0,
      touchId: null,
      startX: null,
      startY: null,
      engaged: false
    },
    shouldRefresh: true
  };
}

/** Record the manual refresh result while the indicator is in the refreshing state. */
export function completePullRefresh(
  state: PullRefreshState,
  outcome: PullRefreshOutcome
): PullRefreshState {
  if (state.status !== 'refreshing') return state;
  const status: PullRefreshStatus =
    outcome === 'refreshed' ? 'success' : outcome === 'error' ? 'error' : 'inactive';
  return {
    status,
    distance: 0,
    touchId: null,
    startX: null,
    startY: null,
    engaged: false
  };
}

/** Collapse settled success/error/inactive feedback back to idle. */
export function dismissPullRefresh(state: PullRefreshState): PullRefreshState {
  return isPullRefreshSettled(state.status) ? createPullRefreshState() : state;
}

/**
 * Map one `refreshNow()` cycle result (or null when paused) to pull feedback.
 * A cycle with a skipped phase means eligibility was lost mid-cycle, so it is
 * treated as inactive rather than success.
 */
export function classifyPullRefreshCycle(
  result: { flush: { ok: boolean } | null; pull: { ok: boolean } | null } | null | undefined
): PullRefreshOutcome {
  if (!result) return 'inactive';
  if (!result.flush || !result.pull) return 'inactive';
  if (!result.flush.ok || !result.pull.ok) return 'error';
  return 'refreshed';
}

/** Derive indicator copy, height, opacity, and motion flags from gesture state. */
export function describePullRefresh(state: PullRefreshState): PullRefreshView {
  switch (state.status) {
    case 'pulling': {
      const visible = state.distance > 0;
      return {
        label: visible ? 'Pull down to refresh' : '',
        height: Math.min(state.distance, PULL_REFRESH_INDICATOR_HEIGHT),
        opacity: Math.min(1, state.distance / 24),
        tone: 'pull',
        dragging: true,
        busy: false,
        spinning: false
      };
    }
    case 'armed':
      return {
        label: 'Release to refresh',
        height: PULL_REFRESH_INDICATOR_HEIGHT,
        opacity: 1,
        tone: 'pull',
        dragging: true,
        busy: false,
        spinning: false
      };
    case 'refreshing':
      return {
        label: 'Refreshing household pantry…',
        height: PULL_REFRESH_INDICATOR_HEIGHT,
        opacity: 1,
        tone: 'refresh',
        dragging: false,
        busy: true,
        spinning: true
      };
    case 'success':
      return {
        label: 'Pantry up to date',
        height: PULL_REFRESH_INDICATOR_HEIGHT,
        opacity: 1,
        tone: 'success',
        dragging: false,
        busy: false,
        spinning: false
      };
    case 'error':
      return {
        label: 'Couldn’t refresh',
        height: PULL_REFRESH_INDICATOR_HEIGHT,
        opacity: 1,
        tone: 'error',
        dragging: false,
        busy: false,
        spinning: false
      };
    case 'inactive':
      return {
        label: 'Sync paused',
        height: PULL_REFRESH_INDICATOR_HEIGHT,
        opacity: 1,
        tone: 'muted',
        dragging: false,
        busy: false,
        spinning: false
      };
    default:
      return {
        label: '',
        height: 0,
        opacity: 0,
        tone: 'idle',
        dragging: false,
        busy: false,
        spinning: false
      };
  }
}
