<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { pantry } from '../lib/store';
  import { isValidBarcode, normalizeBarcode } from '../lib/pantry';
  import { lookupProduct } from '../lib/lookup';
  import { scanQueue, updateRepeatScanGuard, type RepeatScanGuard } from '../lib/scanQueue';
  import { createBarcodeDecoder, type BarcodeDecoder } from '../lib/scanner';
  import { toasts } from '../lib/toast';
  import type { ProductInfo, ScanMode } from '../lib/types';
  import Icon from '../components/Icon.svelte';
  import AdjustSheet from '../components/AdjustSheet.svelte';
  import QueueReviewSheet from '../components/QueueReviewSheet.svelte';
  import Sheet from '../components/Sheet.svelte';

  export let initialMode: ScanMode = 'add';
  export let onExit: () => void;

  type Candidate = {
    barcode: string;
    itemId?: string;
    product: ProductInfo | null;
    lookupState: 'idle' | 'loading' | 'done';
    token: number;
  };

  let mode: ScanMode = initialMode;
  let videoEl: HTMLVideoElement;
  let photoInput: HTMLInputElement;
  let cameraState: 'starting' | 'ready' | 'error' = 'starting';
  let cameraErrorTitle = '';
  let cameraErrorDetail = '';
  let engineKind: 'native' | 'zxing' | '' = '';
  let torchSupported = false;
  let torchOn = false;
  let soundOn = true;
  let candidate: Candidate | null = null;
  let candidateKey = 0;

  let manualCodeOpen = false;
  let manualInput = '';
  let manualError = '';
  let manualItemOpen = false;
  let photoBusy = false;
  let reviewOpen = false;
  let reviewInitialIndex: number | null = null;
  let lastQueuedKey = '';
  let repeatGuard: RepeatScanGuard = null;

  let stream: MediaStream | null = null;
  let decoder: BarcodeDecoder | null = null;
  let decoderPromise: Promise<BarcodeDecoder> | null = null;
  let loopTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  let session = 0;
  let cooldownUntil = 0;
  let pairCode = '';
  let pairFirstAt = 0;
  let audioContext: AudioContext | null = null;
  let scanFeedbackToken = 0;
  let undoStack: string[] = [];
  let undoNotice = '';
  let undoNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  let motionNeedsPermission = false;
  let lastMotionSample: { x: number; y: number; z: number; at: number } | null = null;
  let shakeFirstPeakAt = 0;
  let shakeLastPeakAt = 0;
  let shakePeakCount = 0;
  let lastShakeUndoAt = 0;

  $: queueItems = $scanQueue.items;
  $: totalQueuedUnits = queueItems.reduce((sum, item) => sum + item.count, 0);
  $: lastQueuedItem = queueItems.find((item) => item.key === lastQueuedKey);
  $: lastQueuedPending = Boolean(lastQueuedItem && lastQueuedItem.lookupState !== 'done');
  $: lastQueuedMiss = Boolean(
    lastQueuedItem && lastQueuedItem.barcode && lastQueuedItem.lookupState === 'done' && !lastQueuedItem.name.trim()
  );
  $: isPaused = Boolean(candidate || manualCodeOpen || manualItemOpen || photoBusy || reviewOpen);

  onMount(() => {
    if (soundOn) ensureAudio();
    scanQueue.refreshPendingLookups();
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('devicemotion', handleDeviceMotion);
    const motionCtor = window.DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> } | undefined;
    motionNeedsPermission = Boolean(motionCtor?.requestPermission);
    void startCamera();
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('devicemotion', handleDeviceMotion);
      if (undoNoticeTimer) clearTimeout(undoNoticeTimer);
    };
  });

  onDestroy(() => {
    destroyed = true;
    stopCamera();
    audioContext?.close().catch(() => undefined);
  });

  function ensureAudio() {
    try {
      if (!audioContext) {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) audioContext = new AudioCtx();
      }
      if (audioContext?.state === 'suspended') void audioContext.resume();
    } catch {
      // Sound is optional.
    }
  }

  function scheduleTone(
    ctx: AudioContext,
    frequency: number,
    type: OscillatorType,
    offsetSec: number,
    durationSec: number,
    volume: number
  ) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const start = ctx.currentTime + offsetSec;
    const end = start + durationSec;
    osc.type = type;
    osc.frequency.setValueAtTime(frequency, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(volume, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
    osc.start(start);
    osc.stop(end + 0.02);
  }

  function playScanFeedback(kind: 'found' | 'not-found') {
    try {
      // Haptics fire even when scan sounds are muted; single pulse = found, double = no match.
      navigator.vibrate?.(kind === 'found' ? 22 : [35, 45, 35]);
    } catch {
      // Vibration is unsupported on some devices/browsers (including iOS Safari).
    }
    if (!soundOn) return;
    ensureAudio();
    const ctx = audioContext;
    if (!ctx) return;
    const playNotes = () => {
      if (ctx.state !== 'running' || destroyed) return;
      if (kind === 'found') {
        // Bright ascending chime: G5 -> C6.
        scheduleTone(ctx, 783.99, 'sine', 0, 0.12, 0.16);
        scheduleTone(ctx, 1046.5, 'sine', 0.085, 0.22, 0.15);
      } else {
        // Lower, double "no match" tone: A4 -> Eb4.
        scheduleTone(ctx, 440, 'triangle', 0, 0.12, 0.15);
        scheduleTone(ctx, 311.13, 'triangle', 0.11, 0.22, 0.15);
      }
    };
    if (ctx.state === 'suspended') ctx.resume().then(playNotes).catch(() => undefined);
    else playNotes();
  }

  function playUndoFeedback() {
    try {
      navigator.vibrate?.(16);
    } catch {
      // Optional.
    }
    if (!soundOn) return;
    ensureAudio();
    const ctx = audioContext;
    if (ctx && ctx.state === 'running' && !destroyed) scheduleTone(ctx, 587.33, 'sine', 0, 0.1, 0.11);
  }

  function switchMode(next: ScanMode) {
    ensureAudio();
    mode = next;
    pairCode = '';
    repeatGuard = null;
    cooldownUntil = Date.now() + 500;
  }

  async function getDecoder(): Promise<BarcodeDecoder> {
    if (decoder) return decoder;
    if (!decoderPromise) decoderPromise = createBarcodeDecoder();
    decoder = await decoderPromise;
    engineKind = decoder.kind;
    return decoder;
  }

  function clearLoop() {
    if (loopTimer) clearTimeout(loopTimer);
    loopTimer = null;
  }

  function releaseStream() {
    const active = stream;
    stream = null;
    torchOn = false;
    torchSupported = false;
    if (active) {
      for (const track of active.getTracks()) {
        track.onended = null;
        track.stop();
      }
    }
    if (videoEl) {
      videoEl.pause();
      videoEl.srcObject = null;
    }
  }

  function stopCamera() {
    session += 1;
    clearLoop();
    releaseStream();
  }

  function handleTrackEnded() {
    if (destroyed || document.hidden || cameraState !== 'ready') return;
    clearLoop();
    releaseStream();
    cameraState = 'error';
    cameraErrorTitle = 'Camera stopped';
    cameraErrorDetail = 'Tap below to restart the camera, or enter a barcode.';
  }

  function handleVisibility() {
    if (destroyed) return;
    if (document.hidden) {
      session += 1;
      clearLoop();
      releaseStream();
      cameraState = 'starting';
    } else if (!reviewOpen) {
      void startCamera();
    } else {
      cameraState = 'starting';
    }
  }

  async function startCamera() {
    if (destroyed) return;
    ensureAudio();
    stopCamera();
    const mySession = session;
    cameraState = 'starting';
    cameraErrorTitle = '';
    cameraErrorDetail = '';

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      cameraState = 'error';
      cameraErrorTitle = 'Camera needs a secure connection';
      cameraErrorDetail = 'Open this app over HTTPS (or localhost). You can still type barcodes or scan a photo.';
      return;
    }

    try {
      // Prepare the decoder concurrently with camera permission so first scan is quick.
      const decoderTask = getDecoder().catch(() => null);
      const media = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 }
        }
      });
      if (destroyed || mySession !== session) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = media;
      const track = media.getVideoTracks()[0];
      if (track) {
        track.onended = handleTrackEnded;
        try {
          const caps = track.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined;
          torchSupported = Boolean(caps?.torch);
        } catch {
          torchSupported = false;
        }
      }
      if (videoEl) {
        videoEl.srcObject = media;
        await videoEl.play().catch(() => undefined);
      }
      decoder = await decoderTask;
      if (destroyed || mySession !== session) return;
      if (!decoder) throw new Error('Decoder unavailable');
      cameraState = 'ready';
      scheduleTick(mySession);
    } catch (error) {
      if (destroyed || mySession !== session) return;
      releaseStream();
      cameraState = 'error';
      const name = (error as DOMException)?.name ?? '';
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
        cameraErrorTitle = 'Camera permission is off';
        cameraErrorDetail = 'Allow camera access in your browser settings, then tap Try again — or enter a barcode manually.';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        cameraErrorTitle = 'No camera found';
        cameraErrorDetail = 'This device does not report an available camera. Type a barcode or choose a photo.';
      } else if (name === 'NotReadableError' || name === 'AbortError' || name === 'TrackStartError') {
        cameraErrorTitle = 'Camera is busy';
        cameraErrorDetail = 'Close other apps or tabs using the camera, then try again.';
      } else {
        cameraErrorTitle = "Couldn't open the camera";
        cameraErrorDetail = 'You can type the barcode numbers or choose a photo of the label.';
      }
    }
  }

  function scheduleTick(mySession: number) {
    clearLoop();
    loopTimer = setTimeout(() => void tick(mySession), 115);
  }

  async function tick(mySession: number) {
    if (destroyed || mySession !== session || cameraState !== 'ready') return;
    if (isPaused || document.hidden || Date.now() < cooldownUntil || !decoder || !videoEl) {
      scheduleTick(mySession);
      return;
    }
    let code: string | null = null;
    try {
      code = await decoder.decodeVideo(videoEl);
    } catch {
      code = null;
    }
    if (destroyed || mySession !== session || cameraState !== 'ready') return;
    considerCode(code);
    scheduleTick(mySession);
  }

  function considerCode(rawCode: string | null, trusted = false) {
    if (mode === 'add' && !trusted) {
      const next = updateRepeatScanGuard(repeatGuard, rawCode ? normalizeBarcode(rawCode) || null : null);
      repeatGuard = next.guard;
      if (next.blocked) return;
    }
    if (!rawCode) return;
    const code = normalizeBarcode(rawCode);
    if (!code) return;
    const now = Date.now();
    if (!trusted) {
      // Requiring 2 matching reads within 1.5s filters transient 1D misreads.
      if (pairCode === code && now - pairFirstAt <= 1500) {
        // second match -> accept
      } else {
        pairCode = code;
        pairFirstAt = now;
        return;
      }
      pairCode = '';
      pairFirstAt = 0;
    }
    processAccepted(code);
  }

  function processAccepted(code: string) {
    cooldownUntil = Date.now() + (mode === 'add' ? 700 : 1200);
    manualCodeOpen = false;
    manualItemOpen = false;
    manualError = '';
    const feedbackToken = ++scanFeedbackToken;
    const playFeedbackOnce = (kind: 'found' | 'not-found') => {
      // Skip stale lookup completions after a newer barcode has already been scanned.
      if (!destroyed && feedbackToken === scanFeedbackToken) playScanFeedback(kind);
    };

    const existing = pantry.findByBarcode(code);
    if (mode === 'add') {
      const result = scanQueue.addScan({
        barcode: code,
        name: existing?.name ?? '',
        brand: existing?.brand ?? '',
        size: existing?.size ?? '',
        image: existing?.image ?? '',
        lowThreshold: existing?.lowThreshold ?? 1,
        lookupState: existing ? 'done' : 'idle'
      });
      lastQueuedKey = result.key;
      undoStack = [...undoStack.slice(-199), result.key];
      undoNotice = '';
      repeatGuard = { code, misses: 0 };
      if (existing) playScanFeedback('found');
      else lookupProduct(code).then((product) => playFeedbackOnce(product ? 'found' : 'not-found'));
      return;
    }
    candidateKey += 1;
    const token = candidateKey;
    candidate = {
      barcode: code,
      itemId: existing?.id,
      product: null,
      lookupState: existing ? 'done' : 'loading',
      token
    };

    if (existing) playScanFeedback('found');
    else {
      lookupProduct(code).then((product) => {
        playFeedbackOnce(product ? 'found' : 'not-found');
        if (candidate && candidate.token === token) {
          candidate = { ...candidate, product, lookupState: 'done' };
        }
      });
    }
  }

  function resumeAfterSheet() {
    candidate = null;
    pairCode = '';
    pairFirstAt = 0;
    cooldownUntil = Date.now() + 1250;
  }

  function handleSaved(text: string, detail: string | undefined, undoMovementId: string | undefined) {
    manualItemOpen = false;
    manualCodeOpen = false;
    resumeAfterSheet();
    toasts.push({ text, detail, undoMovementId });
  }

  function submitManualCode() {
    const code = normalizeBarcode(manualInput);
    if (!/^\d+$/.test(code) || ![8, 12, 13].includes(code.length)) {
      manualError = 'Enter an 8, 12, or 13-digit UPC or EAN number.';
      return;
    }
    if (!isValidBarcode(code)) {
      manualError = "That last check digit doesn't match — double-check the numbers.";
      return;
    }
    manualInput = '';
    repeatGuard = null;
    processAccepted(code);
  }

  async function scanPhoto(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    photoBusy = true;
    try {
      const activeDecoder = await getDecoder();
      const url = URL.createObjectURL(file);
      try {
        const image = new Image();
        image.decoding = 'async';
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () => reject(new Error('Could not load image'));
          image.src = url;
        });
        const code = await activeDecoder.decodeImage(image);
        if (code) processAccepted(code);
        else toasts.push({ text: "Couldn't find a barcode in that photo", detail: 'Try a closer, flatter shot or enter the numbers.' });
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      toasts.push({ text: "Couldn't read that photo", detail: 'Try a different image or enter the barcode manually.' });
    } finally {
      photoBusy = false;
    }
  }

  async function toggleTorch() {
    const track = stream?.getVideoTracks()[0];
    if (!track) return;
    try {
      const next = !torchOn;
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      torchOn = next;
    } catch {
      torchSupported = false;
      torchOn = false;
      toasts.push({ text: 'Flashlight is not available on this camera' }, 2400);
    }
  }

  function openQueueReview(index: number | null = null) {
    reviewInitialIndex = index;
    reviewOpen = true;
    pairCode = '';
    repeatGuard = null;
    // Scanning is done once review opens: release the camera completely.
    stopCamera();
    cameraState = 'starting';
  }

  function closeQueueReview() {
    reviewOpen = false;
    reviewInitialIndex = null;
    pairCode = '';
    repeatGuard = null;
    cooldownUntil = Date.now() + 900;
    // Backing out of review returns to the live scanner page.
    if (!destroyed && !document.hidden) void startCamera();
    else cameraState = 'starting';
  }

  function finishReviewToPantry() {
    reviewOpen = false;
    reviewInitialIndex = null;
    onExit();
  }

  function showUndoNotice(text: string) {
    undoNotice = text;
    if (undoNoticeTimer) clearTimeout(undoNoticeTimer);
    undoNoticeTimer = setTimeout(() => {
      undoNotice = '';
      undoNoticeTimer = null;
    }, 1800);
  }

  function undoLastScan() {
    let targetKey = '';
    while (undoStack.length) {
      const candidateKey = undoStack[undoStack.length - 1];
      undoStack = undoStack.slice(0, -1);
      if (queueItems.some((item) => item.key === candidateKey)) {
        targetKey = candidateKey;
        break;
      }
    }
    if (!targetKey) {
      // After a reload the session stack is empty; fall back to the last queued item.
      targetKey = (lastQueuedItem ?? queueItems[queueItems.length - 1])?.key ?? '';
    }
    const target = queueItems.find((item) => item.key === targetKey);
    if (!target) return;

    const label = target.name || target.barcode || 'Item';
    const remaining = scanQueue.decrementItem(target.key);
    if (undoNoticeTimer) clearTimeout(undoNoticeTimer);
    if (remaining !== null && remaining > 0) {
      lastQueuedKey = target.key;
      showUndoNotice(`Undid 1 · ${label} (${remaining} left)`);
    } else {
      lastQueuedKey = '';
      showUndoNotice(`Removed from queue · ${label}`);
    }
    playUndoFeedback();
  }

  async function enableShakeToUndo() {
    const motionCtor = window.DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> } | undefined;
    if (!motionCtor?.requestPermission) {
      motionNeedsPermission = false;
      return;
    }
    try {
      const result = await motionCtor.requestPermission();
      if (result === 'granted') {
        motionNeedsPermission = false;
        toasts.push({ text: 'Shake to undo is on', detail: 'Shake your phone to undo the last scan.' }, 2600);
      } else {
        toasts.push({ text: 'Motion access is off', detail: 'Use the Undo button to undo a scan.' }, 3000);
      }
    } catch {
      toasts.push({ text: "Couldn't turn on motion", detail: 'Use the Undo button instead.' }, 3000);
    }
  }

  function handleDeviceMotion(event: DeviceMotionEvent) {
    if (destroyed || reviewOpen || mode !== 'add' || document.hidden || queueItems.length === 0) {
      lastMotionSample = null;
      return;
    }
    const linear = event.acceleration;
    const useLinear = Boolean(linear && (linear.x !== null || linear.y !== null || linear.z !== null));
    const a = useLinear ? linear : event.accelerationIncludingGravity;
    if (!a || a.x === null || a.y === null || a.z === null) return;

    const now = Date.now();
    const prev = lastMotionSample;
    lastMotionSample = { x: a.x, y: a.y, z: a.z, at: now };
    if (!prev || now - prev.at > 500) return;
    const delta = Math.hypot(a.x - prev.x, a.y - prev.y, a.z - prev.z);
    const threshold = useLinear ? 18 : 24;
    if (delta < threshold || now - shakeLastPeakAt < 110) return;

    if (now - shakeFirstPeakAt > 800) {
      shakeFirstPeakAt = now;
      shakePeakCount = 1;
    } else {
      shakePeakCount += 1;
    }
    shakeLastPeakAt = now;

    if (shakePeakCount >= 2) {
      shakePeakCount = 0;
      if (now - lastShakeUndoAt < 1800) return;
      lastShakeUndoAt = now;
      undoLastScan();
    }
  }

  function openManualItem() {
    manualError = '';
    manualCodeOpen = false;
    if (mode === 'add') {
      const nextIndex = $scanQueue.items.length;
      scanQueue.addManualScan();
      openQueueReview(nextIndex);
    } else {
      manualItemOpen = true;
    }
  }

  function handleWindowKey(event: KeyboardEvent) {
    if (event.key === 'Escape' && !candidate && !manualCodeOpen && !manualItemOpen && !reviewOpen) onExit();
  }

  $: modeTitle = mode === 'add' ? 'Scan to put away' : mode === 'use' ? 'Use from pantry' : 'Check stock';
</script>

<svelte:window on:keydown={handleWindowKey} />

<div class="scanner-screen mode-{mode}">
  <div class="camera-stage">
    <video bind:this={videoEl} class="camera-video" class:hidden={cameraState !== 'ready'} autoplay muted playsinline></video>

    {#if cameraState === 'ready'}
      <div class="top-scrim"></div>
      <div class="viewfinder" aria-hidden="true">
        <span class="corner tl"></span>
        <span class="corner tr"></span>
        <span class="corner bl"></span>
        <span class="corner br"></span>
        <div class="laser" class:paused={isPaused}></div>
      </div>
      <div class="scan-instruction">
        {#if photoBusy}
          Reading photo…
        {:else if isPaused}
          Confirm below, then keep scanning
        {:else}
          Center barcode · hold 10–20 cm away
        {/if}
      </div>
    {:else if cameraState === 'starting'}
      <div class="camera-placeholder">
        <div class="camera-spinner"></div>
        <h2>Opening camera…</h2>
        <p>Allow camera access if prompted.</p>
      </div>
    {:else}
      <div class="camera-placeholder error">
        <div class="camera-error-icon"><Icon name="camera" size={30} /></div>
        <h2>{cameraErrorTitle}</h2>
        <p>{cameraErrorDetail}</p>
        <button type="button" class="retry-btn" on:click={() => startCamera()}><Icon name="camera" size={17} /> Try camera again</button>
      </div>
    {/if}

    <header class="scanner-topbar">
      <button type="button" class="glass-close" aria-label="Close scanner" on:click={onExit}>
        <Icon name="chevron-left" size={25} />
      </button>
      <div class="mode-segment" role="group" aria-label="Scanner mode">
        <button type="button" class:active={mode === 'add'} on:click={() => switchMode('add')}>Add</button>
        <button type="button" class:active={mode === 'use'} on:click={() => switchMode('use')}>Use</button>
        {#if mode === 'check'}
          <button type="button" class="active" on:click={() => switchMode('check')}>Check</button>
        {/if}
      </div>
      <button type="button" class="glass-sound" title={soundOn ? 'Sounds on: high chime = found, low tone = no match' : 'Scan sounds off'} aria-label={soundOn ? 'Turn scan sound off (chime = found, low tone = no match)' : 'Turn scan sound on'} on:click={() => { ensureAudio(); soundOn = !soundOn; }}>
        <Icon name={soundOn ? 'volume' : 'volume-off'} size={19} />
      </button>
    </header>

    <div class="scanner-bottom">
      {#if queueItems.length > 0}
        <div class="queue-dock-wrap">
          {#if mode === 'add'}
            <div class="last-scan-row">
              {#if lastQueuedItem && !undoNotice}
                <div class="last-scan-pill" class:no-match={lastQueuedMiss} aria-live="polite">
                  {#if lastQueuedPending}
                    <span class="pill-spinner" aria-hidden="true"></span>
                    <span>Checking {lastQueuedItem.barcode ?? 'barcode'}…</span>
                  {:else if lastQueuedMiss}
                    <Icon name="alert" size={16} />
                    <span>No online match for {lastQueuedItem.barcode} · review to name</span>
                  {:else}
                    <Icon name="check-circle" size={16} />
                    <span>{lastQueuedItem.name || `Barcode ${lastQueuedItem.barcode ?? ''}`}</span>
                  {/if}
                  <strong>×{lastQueuedItem.count}</strong>
                </div>
              {:else}
                <div class="last-scan-pill" aria-live="polite">
                  <Icon name="undo" size={16} />
                  <span>{undoNotice || 'Shake or tap Undo for the last scan'}</span>
                </div>
              {/if}
              <div class="scan-undo-actions">
                {#if motionNeedsPermission}
                  <button type="button" class="shake-enable-btn" on:click={enableShakeToUndo} title="Enable shake to undo">
                    <Icon name="shake" size={16} /><span>Shake</span>
                  </button>
                {/if}
                <button type="button" class="undo-scan-btn" on:click={undoLastScan}>
                  <Icon name="undo" size={16} /><span>Undo</span>
                </button>
              </div>
            </div>
          {/if}
          <button type="button" class="queue-dock-card" on:click={() => openQueueReview()}>
            <span class="queue-card-icon"><Icon name="box" size={22} /></span>
            <span class="queue-card-copy">
              <strong>{totalQueuedUnits} {totalQueuedUnits === 1 ? 'item' : 'items'} queued to put away</strong>
              <span>Auto-saved · review &amp; add all</span>
            </span>
            <span class="queue-review-pill">Review</span>
          </button>
        </div>
      {:else}
        <div class="mode-banner">
          <span class="mode-dot"></span>
          <div>
            <strong>{modeTitle}</strong>
            <span>{mode === 'add' ? 'Scan everything now · review & add all at the end' : mode === 'use' ? 'Scan → confirm how many → next item' : 'Scan to see what you have at home'}</span>
          </div>
        </div>
      {/if}

      <div class="utility-row">
        <button type="button" class="utility-btn" disabled={photoBusy} on:click={() => photoInput.click()}>
          <Icon name="image" size={19} />
          <span>{photoBusy ? 'Reading…' : 'Photo'}</span>
        </button>
        <button type="button" class="utility-btn primary-utility" on:click={() => { manualError = ''; manualCodeOpen = true; }}>
          <Icon name="keyboard" size={19} />
          <span>Enter barcode</span>
        </button>
        {#if torchSupported}
          <button type="button" class="utility-btn" class:torch-active={torchOn} on:click={toggleTorch}>
            <Icon name="flash" size={19} />
            <span>Flash</span>
          </button>
        {:else}
          <button type="button" class="utility-btn" on:click={openManualItem}>
            <Icon name="plus" size={19} />
            <span>Manual item</span>
          </button>
        {/if}
      </div>
    </div>

    <input bind:this={photoInput} type="file" accept="image/*" on:change={scanPhoto} hidden />
  </div>

  {#if candidate}
    {#key candidateKey}
      <AdjustSheet
        barcode={candidate.barcode}
        itemId={candidate.itemId}
        product={candidate.product}
        lookupState={candidate.lookupState}
        initialMode={mode}
        onClose={resumeAfterSheet}
        onSaved={handleSaved}
      />
    {/key}
  {/if}

  {#if manualCodeOpen}
    <Sheet title="Enter barcode" subtitle="Type the numbers printed below the bars" onClose={() => (manualCodeOpen = false)} className="scanner-sheet">
      <form class="barcode-form" on:submit|preventDefault={submitManualCode}>
        <label class="field-label" for="manual-barcode-value">UPC or EAN number</label>
        <input
          id="manual-barcode-value"
          class="barcode-input"
          class:invalid={Boolean(manualError)}
          type="text"
          inputmode="numeric"
          autocomplete="off"
          bind:value={manualInput}
          placeholder="e.g. 012345678905"
          on:input={() => (manualError = '')}
        />
        {#if manualError}<p class="barcode-error">{manualError}</p>{/if}
        <p class="barcode-help">Supports UPC-A (12 digits), EAN-13 (13 digits), and EAN-8 (8 digits).</p>
        <button type="submit" class="primary-btn full">{mode === 'add' ? 'Add to scan queue' : 'Look up barcode'}</button>
      </form>
      <button type="button" class="text-btn manual-item-link" on:click={openManualItem}>
        Item has no barcode? Add it manually
      </button>
    </Sheet>
  {/if}

  {#if reviewOpen}
    <QueueReviewSheet
      initialIndex={reviewInitialIndex}
      showBackToScanner={true}
      onClose={closeQueueReview}
      onAdded={finishReviewToPantry}
    />
  {/if}

  {#if manualItemOpen}
    <AdjustSheet
      barcode=""
      isManual={true}
      initialMode={mode === 'use' ? 'add' : mode}
      lookupState="done"
      onClose={() => (manualItemOpen = false)}
      onSaved={handleSaved}
    />
  {/if}
</div>

<style>
  .scanner-screen {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: #0d1411;
    color: #fff;
    overflow: hidden;
  }
  .camera-stage {
    position: relative;
    width: 100%;
    height: 100dvh;
    max-width: 820px;
    margin: 0 auto;
    overflow: hidden;
    background: radial-gradient(circle at center, #24352c, #0d1411 75%);
  }
  .camera-video {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    background: #121a16;
  }
  .camera-video.hidden { visibility: hidden; }
  .top-scrim {
    position: absolute;
    inset: 0 0 auto;
    height: 155px;
    background: linear-gradient(rgba(6, 12, 9, 0.78), transparent);
    pointer-events: none;
  }
  .scanner-topbar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: calc(14px + env(safe-area-inset-top, 0px)) 14px 14px;
  }
  .glass-close, .glass-sound {
    width: 44px;
    height: 44px;
    border-radius: 14px;
    border: 0;
    background: rgba(12, 22, 17, 0.6);
    backdrop-filter: blur(8px);
    color: #fff;
    display: grid;
    place-items: center;
    cursor: pointer;
    flex-shrink: 0;
  }
  .mode-segment {
    display: flex;
    background: rgba(12, 22, 17, 0.68);
    backdrop-filter: blur(10px);
    padding: 4px;
    border-radius: 15px;
    border: 0;
  }
  .mode-segment button {
    border: 0;
    background: transparent;
    color: rgba(255,255,255,0.76);
    font: inherit;
    font-weight: 700;
    font-size: 0.92rem;
    min-height: 38px;
    min-width: 72px;
    padding: 0 18px;
    border-radius: 11px;
    cursor: pointer;
  }
  .mode-segment button.active { background: #f8f7f2; color: #183c2c; box-shadow: 0 2px 8px rgba(0,0,0,0.2); }

  .viewfinder {
    position: absolute;
    top: 50%;
    left: 50%;
    width: min(82%, 430px);
    height: 178px;
    transform: translate(-50%, -60%);
    background: transparent;
    box-shadow: 0 0 0 2000px rgba(5, 12, 8, 0.33);
    border-radius: 20px;
  }
  .corner { position: absolute; width: 32px; height: 32px; border-color: #fff; border-style: solid; }
  .mode-add .corner { border-color: #8be0b1; }
  .mode-use .corner { border-color: #f3b27d; }
  .mode-check .corner { border-color: #8cd4dc; }
  .tl { top: -2px; left: -2px; border-width: 4px 0 0 4px; border-radius: 18px 0 0 0; }
  .tr { top: -2px; right: -2px; border-width: 4px 4px 0 0; border-radius: 0 18px 0 0; }
  .bl { bottom: -2px; left: -2px; border-width: 0 0 4px 4px; border-radius: 0 0 0 18px; }
  .br { bottom: -2px; right: -2px; border-width: 0 4px 4px 0; border-radius: 0 0 18px 0; }
  .laser {
    position: absolute;
    left: 14px;
    right: 14px;
    height: 2px;
    top: 18px;
    background: linear-gradient(90deg, transparent, #8be0b1, transparent);
    box-shadow: 0 0 10px #8be0b1;
    animation: scan-line 2.2s ease-in-out infinite alternate;
  }
  .mode-use .laser { background: linear-gradient(90deg, transparent, #f3b27d, transparent); box-shadow: 0 0 10px #f3b27d; }
  .laser.paused { animation-play-state: paused; opacity: 0.25; }
  .scan-instruction {
    position: absolute;
    top: calc(50% + 52px);
    left: 16px;
    right: 16px;
    text-align: center;
    font-size: 0.84rem;
    font-weight: 600;
    color: rgba(255,255,255,0.92);
    text-shadow: 0 1px 8px rgba(0,0,0,0.6);
    pointer-events: none;
  }

  .camera-placeholder {
    position: absolute;
    inset: 90px 26px 150px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    color: #d7e3dc;
  }
  .camera-placeholder h2 { margin: 14px 0 6px; font-size: 1.25rem; color: #fff; }
  .camera-placeholder p { margin: 0 0 18px; max-width: 360px; font-size: 0.88rem; line-height: 1.5; color: #aebeb4; }
  .camera-spinner { width: 42px; height: 42px; border: 3px solid rgba(255,255,255,0.2); border-top-color: #8be0b1; border-radius: 50%; animation: spin 800ms linear infinite; }
  .camera-error-icon { width: 64px; height: 64px; border-radius: 20px; background: rgba(255,255,255,0.09); display: grid; place-items: center; color: #efb35b; }
  .retry-btn { border: 0; background: rgba(255,255,255,0.12); color: #fff; border-radius: 13px; min-height: 46px; padding: 10px 16px; font: inherit; font-weight: 700; font-size: 0.9rem; display: inline-flex; align-items: center; gap: 7px; cursor: pointer; }

  .scanner-bottom {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 5;
    padding: 28px 14px calc(16px + env(safe-area-inset-bottom, 0px));
    background: linear-gradient(transparent, rgba(6, 12, 9, 0.88) 38%);
  }
  .mode-banner {
    max-width: 500px;
    margin: 0 auto 12px;
    display: flex;
    align-items: center;
    gap: 11px;
    background: rgba(15, 27, 21, 0.74);
    backdrop-filter: blur(10px);
    border: 0;
    border-radius: 16px;
    padding: 11px 14px;
  }
  .mode-dot { width: 10px; height: 10px; border-radius: 50%; background: #6ed59c; flex-shrink: 0; box-shadow: 0 0 0 4px rgba(110, 213, 156, 0.15); }
  .mode-use .mode-dot { background: #f09b63; box-shadow: 0 0 0 4px rgba(240, 155, 99, 0.16); }
  .mode-check .mode-dot { background: #76cbd4; box-shadow: 0 0 0 4px rgba(118, 203, 212, 0.16); }
  .mode-banner > div { display: flex; flex-direction: column; gap: 2px; }
  .mode-banner strong { font-size: 0.94rem; }
  .mode-banner span:not(.mode-dot) { font-size: 0.77rem; color: rgba(255,255,255,0.82); }

  .queue-dock-wrap { max-width: 500px; margin: 0 auto 12px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
  .last-scan-row { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .scan-undo-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .undo-scan-btn, .shake-enable-btn { min-height: 44px; border: 0; border-radius: 999px; padding: 0 12px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; font: inherit; font-size: 0.8rem; font-weight: 800; cursor: pointer; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22); white-space: nowrap; }
  .undo-scan-btn { background: #ffffff; color: var(--petrol); }
  .shake-enable-btn { background: #dce9ee; color: var(--petrol); }
  .undo-scan-btn:active, .shake-enable-btn:active { transform: translateY(1px); }
  .last-scan-pill { flex: 1; min-width: 0; max-width: 100%; display: flex; align-items: center; gap: 7px; background: #ffffff; color: var(--ink); border-radius: 999px; padding: 7px 12px; min-height: 44px; font-size: 0.8rem; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22); }
  .last-scan-pill > :first-child { color: var(--petrol); flex-shrink: 0; }
  .last-scan-pill.no-match > :first-child { color: var(--danger); }
  .last-scan-pill span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 650; }
  .pill-spinner { width: 14px; height: 14px; flex-shrink: 0; border-radius: 50%; border: 2px solid #c9dce8; border-top-color: var(--petrol); animation: spin 700ms linear infinite; }
  .last-scan-pill strong { color: var(--petrol); font-variant-numeric: tabular-nums; flex-shrink: 0; }
  .queue-dock-card { width: 100%; border: 0; border-radius: 18px; background: rgba(255, 255, 255, 0.97); color: var(--ink); padding: 11px 12px; display: flex; align-items: center; gap: 11px; text-align: left; font: inherit; cursor: pointer; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28); }
  .queue-dock-card:focus-visible { outline: 2px solid #8cd4dc; outline-offset: 3px; }
  .queue-card-icon { width: 42px; height: 42px; border-radius: 12px; background: #e6f0f5; color: var(--petrol); display: grid; place-items: center; flex-shrink: 0; }
  .queue-card-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .queue-card-copy strong { font-size: 0.92rem; color: var(--ink); font-variant-numeric: tabular-nums; }
  .queue-card-copy span { font-size: 0.76rem; color: var(--muted); }
  .queue-review-pill { background: var(--petrol); color: #fff; font-weight: 800; font-size: 0.85rem; border-radius: 11px; padding: 10px 13px; flex-shrink: 0; }

  .utility-row { max-width: 500px; margin: 0 auto; display: flex; gap: 8px; }
  .utility-btn {
    flex: 1;
    min-height: 50px;
    border-radius: 14px;
    border: 0;
    background: rgba(22, 34, 28, 0.82);
    color: #fff;
    font: inherit;
    font-size: 0.81rem;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: pointer;
    padding: 8px 10px;
    white-space: nowrap;
  }
  .utility-btn:disabled { opacity: 0.5; }
  .primary-utility { flex: 1.45; background: rgba(255,255,255,0.16); }
  .utility-btn.torch-active { background: #f6d27d; color: #3c2a05; border-color: #f6d27d; }

  .barcode-form { display: flex; flex-direction: column; }
  .field-label { font-size: 0.85rem; font-weight: 700; margin-bottom: 7px; color: var(--ink-soft); }
  .barcode-input { min-height: 56px; border: 0; border-radius: 14px; padding: 10px 14px; font: inherit; font-size: 1.3rem; letter-spacing: 0.06em; font-weight: 700; color: var(--ink); background: #eef1eb; appearance: none; -webkit-appearance: none; box-shadow: none; }
  .barcode-input:focus { outline: 2px solid var(--green); border-color: transparent; }
  .barcode-input.invalid { outline: 2px solid var(--danger); }
  .barcode-error { margin: 7px 0 0; font-size: 0.82rem; color: var(--danger); font-weight: 600; }
  .barcode-help { margin: 8px 0 16px; font-size: 0.8rem; color: var(--muted); line-height: 1.4; }
  .manual-item-link { margin: 10px auto 0; color: var(--muted); }

  @keyframes scan-line { from { top: 18px; } to { top: 156px; } }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .laser { animation: none; top: 88px; } }
  @media (max-width: 390px) {
    .mode-segment button { min-width: 62px; padding: 0 12px; }
    .glass-sound { width: 40px; }
    .utility-btn { font-size: 0.76rem; padding: 8px 7px; }
  }
</style>
