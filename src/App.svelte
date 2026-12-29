<script lang="ts">
  import { pantry } from './lib/store';
  import { toasts } from './lib/toast';
  import type { ScanMode } from './lib/types';
  import Icon from './components/Icon.svelte';
  import ItemSheet from './components/ItemSheet.svelte';
  import AdjustSheet from './components/AdjustSheet.svelte';
  import SettingsSheet from './components/SettingsSheet.svelte';
  import ToastHost from './components/ToastHost.svelte';
  import PantryView from './views/PantryView.svelte';
  import InsightsView from './views/InsightsView.svelte';
  import ScannerView from './views/ScannerView.svelte';

  let tab: 'pantry' | 'insights' = 'pantry';
  let scanMode: ScanMode | null = null;
  let selectedItemId: string | null = null;
  let settingsOpen = false;
  let manualAdd: { open: boolean; name: string } = { open: false, name: '' };
  let manualKey = 0;

  function startScan(mode: ScanMode) {
    selectedItemId = null;
    settingsOpen = false;
    manualAdd = { open: false, name: '' };
    scanMode = mode;
  }

  function openManual(name = '') {
    manualKey += 1;
    manualAdd = { open: true, name };
  }

  function loadDemo() {
    pantry.loadDemo();
    toasts.push({ text: 'Sample pantry loaded', detail: 'Clear it anytime from Settings.' }, 3500);
  }

  function handleManualSaved(text: string, detail: string | undefined, undoMovementId: string | undefined) {
    manualAdd = { open: false, name: '' };
    toasts.push({ text, detail, undoMovementId });
  }
</script>

<svelte:head>
  <title>Pantry · Scan & track</title>
</svelte:head>

<div class="app-shell">
  <aside class="side-nav" aria-label="Primary navigation">
    <button type="button" class="side-brand" on:click={() => (tab = 'pantry')}>
      <img class="logo-badge" src="/icon.svg?v=2" alt="" width="42" height="42" />
      <span><strong>Pantry</strong><small>Scan & track</small></span>
    </button>

    <nav class="side-links">
      <button type="button" class:active={tab === 'pantry' && !scanMode} aria-current={tab === 'pantry' && !scanMode ? 'page' : undefined} on:click={() => { tab = 'pantry'; scanMode = null; }}>
        <Icon name="home" size={20} /><span>My pantry</span>
      </button>
      <button type="button" class:active={Boolean(scanMode)} on:click={() => startScan('add')}>
        <Icon name="scan" size={20} /><span>Scan barcodes</span>
      </button>
      <button type="button" class:active={tab === 'insights' && !scanMode} aria-current={tab === 'insights' && !scanMode ? 'page' : undefined} on:click={() => { tab = 'insights'; scanMode = null; }}>
        <Icon name="chart" size={20} /><span>Usage & activity</span>
      </button>
    </nav>

    <div class="side-bottom">
      <button type="button" class="side-settings" on:click={() => (settingsOpen = true)}>
        <Icon name="settings" size={19} /><span>Backup & settings</span>
      </button>
      <div class="local-card">
        <span class="status-dot-green"></span>
        <p><strong>Saved on this device</strong><br />Works offline · No account</p>
      </div>
    </div>
  </aside>

  <main class="main-area">
    {#if tab === 'pantry'}
      <PantryView
        onStartScan={startScan}
        onManualAdd={openManual}
        onOpenItem={(id) => (selectedItemId = id)}
        onOpenSettings={() => (settingsOpen = true)}
        onLoadDemo={loadDemo}
      />
    {:else}
      <InsightsView onStartScan={() => startScan('use')} />
    {/if}
  </main>

  <nav class="bottom-nav" aria-label="Primary navigation">
    <button type="button" class="tab-btn" class:active={tab === 'pantry'} aria-current={tab === 'pantry' ? 'page' : undefined} on:click={() => (tab = 'pantry')}>
      <Icon name="home" size={21} />
      <span>Pantry</span>
    </button>
    <button type="button" class="scan-nav-btn" on:click={() => startScan('add')} aria-label="Open barcode scanner">
      <span class="scan-circle"><Icon name="scan" size={29} strokeWidth={2.2} /></span>
      <span>Scan</span>
    </button>
    <button type="button" class="tab-btn" class:active={tab === 'insights'} aria-current={tab === 'insights' ? 'page' : undefined} on:click={() => (tab = 'insights')}>
      <Icon name="chart" size={21} />
      <span>Usage</span>
    </button>
  </nav>
</div>

{#if selectedItemId}
  <ItemSheet itemId={selectedItemId} onClose={() => (selectedItemId = null)} />
{/if}

{#if manualAdd.open}
  {#key manualKey}
    <AdjustSheet
      barcode=""
      isManual={true}
      initialName={manualAdd.name}
      initialMode="add"
      lookupState="done"
      onClose={() => (manualAdd = { open: false, name: '' })}
      onSaved={handleManualSaved}
    />
  {/key}
{/if}

{#if settingsOpen}
  <SettingsSheet onClose={() => (settingsOpen = false)} />
{/if}

{#if scanMode}
  <ScannerView initialMode={scanMode} onExit={() => (scanMode = null)} />
{/if}

<ToastHost />

<style>
  .main-area { min-height: 100dvh; }
  .bottom-nav {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 40;
    display: grid;
    grid-template-columns: 1fr 1fr 1fr;
    align-items: end;
    background: rgba(255, 255, 255, 0.96);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    box-shadow: 0 -4px 18px rgba(27, 79, 114, 0.07);
    padding: 6px 10px calc(7px + env(safe-area-inset-bottom, 0px));
  }
  .bottom-nav button {
    border: 0;
    background: transparent;
    color: #4b5a63;
    font: inherit;
    font-size: 0.72rem;
    font-weight: 700;
    min-height: 54px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    cursor: pointer;
  }
  .bottom-nav .tab-btn { position: relative; margin: 2px 8px; min-height: 54px; border-radius: 16px; color: #4b5a63; transition: background 140ms ease, color 140ms ease; }
  .bottom-nav .tab-btn.active { background: #e6f0f5; color: #1b4f72; font-weight: 800; }
  .bottom-nav .scan-nav-btn { position: relative; color: #1b4f72; gap: 4px; margin-top: -26px; font-size: 0.74rem; font-weight: 800; }
  .scan-circle {
    width: 60px;
    height: 60px;
    border-radius: 20px;
    background: var(--petrol);
    color: #fff;
    display: grid;
    place-items: center;
    box-shadow: 0 8px 20px rgba(27, 79, 114, 0.26), 0 0 0 5px var(--bg);
  }
  .side-nav { display: none; }

  @media (min-width: 960px) {
    .bottom-nav { display: none; }
    .main-area { margin-left: 248px; min-width: 0; }
    .side-nav {
      position: fixed;
      left: 0;
      top: 0;
      bottom: 0;
      width: 248px;
      background: #ffffff;
      border-right: 1px solid #dfe8ee;
      padding: 28px 18px 22px;
      display: flex;
      flex-direction: column;
      z-index: 30;
    }
    .side-brand { display: flex; align-items: center; gap: 11px; border: 0; background: none; font: inherit; text-align: left; padding: 0 8px; cursor: pointer; margin-bottom: 34px; }
    .logo-badge { width: 42px; height: 42px; border-radius: 12px; display: block; flex-shrink: 0; box-shadow: 0 2px 7px rgba(27,79,114,0.16); }
    .side-brand > span:last-child { display: flex; flex-direction: column; }
    .side-brand strong { font-size: 1.2rem; letter-spacing: -0.03em; }
    .side-brand small { color: var(--muted); font-size: 0.76rem; }
    .side-links { display: flex; flex-direction: column; gap: 6px; }
    .side-links button, .side-settings { position: relative; display: flex; align-items: center; gap: 12px; min-height: 48px; border-radius: 13px; border: 0; background: transparent; color: var(--ink-soft); font: inherit; font-weight: 650; font-size: 0.92rem; padding: 0 14px; cursor: pointer; text-align: left; }
    .side-links button:hover, .side-settings:hover { background: #eef5f9; }
    .side-links button.active { background: #e6f0f5; color: #1b4f72; font-weight: 800; box-shadow: none; }
    .side-bottom { margin-top: auto; display: flex; flex-direction: column; gap: 12px; }
    .local-card { background: #eef5f9; border-radius: 14px; padding: 12px; display: flex; gap: 9px; align-items: flex-start; }
    .status-dot-green { width: 8px; height: 8px; border-radius: 50%; background: #2b7bb9; margin-top: 5px; flex-shrink: 0; }
    .local-card p { margin: 0; font-size: 0.74rem; color: var(--muted); line-height: 1.45; }
    .local-card strong { color: var(--ink-soft); font-size: 0.77rem; }
  }
</style>
