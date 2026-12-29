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

  let view: 'pantry' | 'insights' = 'pantry';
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
  <aside class="side-nav" aria-label="Pantry and scan actions">
    <button type="button" class="side-brand" on:click={() => { view = 'pantry'; scanMode = null; }}>
      <img class="logo-badge" src="/icon.svg?v=2" alt="" width="42" height="42" />
      <span><strong>Pantry</strong><small>Scan & track</small></span>
    </button>

    <nav class="side-links" aria-label="Pantry">
      <button type="button" class:active={view === 'pantry'} aria-current={view === 'pantry' ? 'page' : undefined} on:click={() => { view = 'pantry'; scanMode = null; }}>
        <Icon name="home" size={20} /><span>My pantry</span>
      </button>
    </nav>

    <div class="side-links side-scan-links" role="group" aria-label="Scan barcode">
      <button type="button" class:active={scanMode === 'add'} on:click={() => startScan('add')}>
        <Icon name="plus" size={20} /><span>Put away</span>
      </button>
      <button type="button" class:active={scanMode === 'use'} on:click={() => startScan('use')}>
        <Icon name="minus" size={20} /><span>Use an item</span>
      </button>
      <button type="button" class:active={scanMode === 'check'} on:click={() => startScan('check')}>
        <Icon name="barcode" size={20} /><span>Check stock</span>
      </button>
    </div>

    <div class="side-bottom">
      <button type="button" class="side-settings" on:click={() => (settingsOpen = true)}>
        <Icon name="settings" size={19} /><span>Settings & backup</span>
      </button>
      <div class="local-card">
        <span class="status-dot-green"></span>
        <p><strong>Saved on this device</strong><br />Works offline · No account</p>
      </div>
    </div>
  </aside>

  <main class="main-area">
    {#if view === 'pantry'}
      <PantryView
        onStartScan={startScan}
        onManualAdd={openManual}
        onOpenItem={(id) => (selectedItemId = id)}
        onOpenSettings={() => (settingsOpen = true)}
        onLoadDemo={loadDemo}
      />
    {:else}
      <InsightsView
        onStartScan={() => startScan('use')}
        onBack={() => { view = 'pantry'; window.scrollTo({ top: 0 }); }}
      />
    {/if}
  </main>

  {#if view === 'pantry'}
    <div class="scan-dock" role="group" aria-label="Scan barcode">
      <button type="button" class="dock-btn dock-add" aria-label="Put away — scan items to add" on:click={() => startScan('add')}>
        <Icon name="plus" size={20} strokeWidth={2.5} />
        <span>Put away</span>
      </button>
      <button type="button" class="dock-btn dock-use" aria-label="Use an item — scan as you take it out" on:click={() => startScan('use')}>
        <Icon name="minus" size={20} strokeWidth={2.5} />
        <span>Use</span>
      </button>
      <button type="button" class="dock-btn dock-check" aria-label="Check stock — scan without changing counts" on:click={() => startScan('check')}>
        <Icon name="barcode" size={20} strokeWidth={2.2} />
        <span>Check</span>
      </button>
    </div>
  {/if}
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
  <SettingsSheet
    onClose={() => (settingsOpen = false)}
    onOpenInsights={() => {
      settingsOpen = false;
      view = 'insights';
      window.scrollTo({ top: 0 });
    }}
  />
{/if}

{#if scanMode}
  <ScannerView initialMode={scanMode} onExit={() => (scanMode = null)} />
{/if}

<ToastHost />

<style>
  .main-area { min-height: 100dvh; }
  .scan-dock {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 40;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
    background: rgba(255, 255, 255, 0.96);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    box-shadow: 0 -4px 18px rgba(27, 79, 114, 0.07);
    padding: 8px 12px calc(8px + env(safe-area-inset-bottom, 0px));
  }
  .dock-btn {
    min-height: 54px;
    border: 0;
    border-radius: 14px;
    font: inherit;
    font-size: 0.92rem;
    font-weight: 800;
    letter-spacing: -0.01em;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: pointer;
    white-space: nowrap;
    transition: transform 120ms ease, background 120ms ease;
  }
  @media (max-width: 359px) {
    .scan-dock { gap: 6px; padding-left: 8px; padding-right: 8px; }
    .dock-btn { font-size: 0.85rem; gap: 4px; padding: 0 4px; }
  }
  .dock-btn:active { transform: scale(0.98); }
  .dock-add { background: var(--petrol); color: #fff; }
  .dock-add:hover { background: var(--petrol-dark); }
  .dock-use { background: var(--coral); color: #fff; }
  .dock-use:hover { background: #ad3222; }
  .dock-check { background: var(--ice); color: var(--petrol); }
  .dock-check:hover { background: #d9e9f2; }
  .side-nav { display: none; }

  @media (min-width: 960px) {
    .scan-dock { display: none; }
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
    .side-scan-links { margin-top: 12px; padding-top: 14px; border-top: 1px solid var(--line-soft); }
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
