<script lang="ts">
  import { activePantry } from '../lib/store';
  import { formatQuantity, formatRelativeTime, stockStatus } from '../lib/pantry';
  import { toasts } from '../lib/toast';
  import type { PantryItem, Movement } from '../lib/types';
  import Icon from '../components/Icon.svelte';

  export let onStartScan: () => void;
  export let onBack: () => void;

  let query = '';
  let showUnused = false;

  type UsageRow = { item: PantryItem; last7: number; last28: number; weekly: number };

  $: now = Date.now();
  $: rows = $activePantry.items
    .map((item): UsageRow => {
      let last7 = 0;
      let last28 = 0;
      for (const m of $activePantry.movements) {
        if (m.itemId !== item.id || m.undone || m.undoOf || m.delta >= 0) continue;
        const age = now - m.timestamp;
        if (age <= 7 * 86_400_000) last7 += -m.delta;
        if (age <= 28 * 86_400_000) last28 += -m.delta;
      }
      return { item, last7, last28, weekly: last28 / 4 };
    })
    .filter((row) => showUnused || row.weekly > 0 || row.last7 > 0)
    .filter((row) => `${row.item.name} ${row.item.brand}`.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => b.weekly - a.weekly || b.last7 - a.last7 || a.item.name.localeCompare(b.item.name));

  $: totalUsed7 = rows.reduce((sum, row) => sum + row.last7, 0);
  $: maxWeekly = Math.max(1, ...rows.map((row) => row.weekly));

  type Group = { label: string; items: Movement[] };
  $: groups = groupMovements($activePantry.movements.slice(0, 80));

  function groupMovements(movements: Movement[]): Group[] {
    const map = new Map<string, Movement[]>();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today.getTime() - 86_400_000);
    for (const movement of movements) {
      const d = new Date(movement.timestamp);
      const start = new Date(d);
      start.setHours(0, 0, 0, 0);
      const label = start.getTime() === today.getTime()
        ? 'Today'
        : start.getTime() === yesterday.getTime()
          ? 'Yesterday'
          : new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(d);
      const bucket = map.get(label);
      if (bucket) bucket.push(movement);
      else map.set(label, [movement]);
    }
    return [...map.entries()].map(([label, items]) => ({ label, items }));
  }

  function clockTime(timestamp: number) {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(timestamp);
  }

  async function undoMovement(movementId: string) {
    try {
      if (await activePantry.undoMovement(movementId)) {
        toasts.push({ text: 'Change undone' }, 2000);
      }
    } catch {
      toasts.push({ text: 'Could not undo that change' }, 2600);
    }
  }
</script>

<div class="page insights-page">
  <header class="sticky-page-header">
    <div class="header-title">
      <button type="button" class="icon-btn outlined" aria-label="Back to pantry" title="Back to pantry" on:click={onBack}>
        <Icon name="chevron-left" size={22} />
      </button>
      <h1>Usage & activity</h1>
    </div>
  </header>

  {#if $activePantry.items.length === 0}
    <div class="card insight-empty">
      <Icon name="chart" size={32} />
      <h2>No usage to measure yet</h2>
      <p>When you scan or tap “Use” on pantry items, you'll see weekly averages here after a few weeks — and totals right away.</p>
      <button type="button" class="primary-btn" on:click={onStartScan}><Icon name="scan" size={18} /> Use an item</button>
    </div>
  {:else}
    <section class="stats-grid">
      <div class="stat-card"><span>Used in 7 days</span><strong>{totalUsed7}</strong><small>all tracked items</small></div>
      <div class="stat-card"><span>Need restocking</span><strong>{ $activePantry.items.filter((item) => stockStatus(item) !== 'ok').length }</strong><small>out or running low</small></div>
    </section>

    <section class="card pace-card">
      <div class="section-title-row">
        <div>
          <h2>Weekly pace</h2>
          <p>Average used per week over the last 4 weeks</p>
        </div>
        <label class="toggle-label">
          <input type="checkbox" bind:checked={showUnused} />
          <span>Show all</span>
        </label>
      </div>
      <div class="pace-search">
        <Icon name="search" size={17} />
        <input type="search" placeholder="Find an item…" bind:value={query} aria-label="Find item pace" />
      </div>

      {#if rows.length === 0}
        <div class="no-pace">
          <p>{query ? `No items match “${query}”.` : 'No usage recorded in the last 4 weeks yet.'}</p>
          <p class="hint">Start using the scanner when you take things out and your pace will build automatically.</p>
        </div>
      {:else}
        <ul class="pace-list">
          {#each rows as row (row.item.id)}
            <li>
              <div class="pace-top">
                <div class="pace-name">
                  <strong>{row.item.name}</strong>
                  <span>{row.last7} in last 7 days · {row.item.quantity} left</span>
                </div>
                <div class="pace-number"><strong>{formatQuantity(Math.round(row.weekly * 10) / 10)}</strong><span>/ week</span></div>
              </div>
              <div class="pace-bar"><div style={`width: ${Math.max(2, (row.weekly / maxWeekly) * 100)}%`}></div></div>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section class="activity-section">
      <div class="section-title-row activity-heading">
        <div>
          <h2>Recent activity</h2>
          <p>Every addition, use, and undo</p>
        </div>
      </div>
      {#if groups.length === 0}
        <div class="card empty-history"><p>No activity recorded yet. Add or use an item to start your history.</p></div>
      {:else}
        {#each groups as group (group.label)}
          <div class="history-group">
            <h3>{group.label}</h3>
            <div class="card group-card">
              {#each group.items as entry (entry.id)}
                <div class="movement-row" class:undone={entry.undone}>
                  <span class="delta-pill {entry.delta > 0 ? 'pos' : 'neg'}">{entry.delta > 0 ? '+' : ''}{entry.delta}</span>
                  <div class="movement-copy">
                    <strong>{entry.itemName}</strong>
                    <span>{entry.undone ? 'Undone' : entry.delta > 0 ? 'Added' : entry.source === 'undo' ? 'Undone adjustment' : 'Used'} · {entry.quantityAfter} left · {clockTime(entry.timestamp)}</span>
                  </div>
                  {#if !entry.undone && !entry.undoOf}
                    <button type="button" class="row-undo" aria-label="Undo change to {entry.itemName}" on:click={() => void undoMovement(entry.id)}>
                      <Icon name="undo" size={15} />
                    </button>
                  {/if}
                </div>
              {/each}
            </div>
          </div>
        {/each}
      {/if}
    </section>
  {/if}
</div>

<style>
  .insights-page { padding-bottom: 40px; }
  .insights-page .sticky-page-header h1 { font-size: 1.4rem; }
  .stats-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 11px; margin-bottom: 16px; }
  .stat-card { background: #e3eff6; border-radius: 18px; padding: 16px; display: flex; flex-direction: column; }
  .stat-card:nth-child(2) { background: #fbe6e1; }
  .stat-card span { font-size: 0.8rem; font-weight: 700; color: #1b4f72; }
  .stat-card:nth-child(2) span { color: #9e3526; }
  .stat-card strong { font-size: 2rem; line-height: 1.15; letter-spacing: -0.04em; margin: 5px 0 2px; }
  .stat-card small { font-size: 0.72rem; color: var(--muted); }
  .pace-card { padding: 18px 16px; }
  .section-title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .section-title-row h2 { margin: 0; font-size: 1.1rem; letter-spacing: -0.02em; }
  .section-title-row p { margin: 3px 0 0; font-size: 0.78rem; color: var(--muted); }
  .toggle-label { display: flex; align-items: center; gap: 5px; font-size: 0.78rem; color: var(--muted); cursor: pointer; padding-top: 2px; flex-shrink: 0; white-space: nowrap; }
  .toggle-label input { accent-color: var(--green); width: 16px; height: 16px; }
  .pace-search { display: flex; align-items: center; gap: 8px; margin: 14px 0; background: var(--surface-muted); border-radius: 12px; padding: 0 12px; color: var(--muted); }
  .pace-search input { border: 0; background: transparent; height: 42px; flex: 1; min-width: 0; font: inherit; font-size: 1rem; outline: none; color: var(--ink); }
  .no-pace { text-align: center; padding: 16px 8px; }
  .no-pace p { margin: 0; font-size: 0.88rem; font-weight: 600; }
  .no-pace .hint { margin-top: 6px; font-size: 0.78rem; font-weight: 400; color: var(--muted); line-height: 1.45; }
  .pace-list { list-style: none; margin: 0; padding: 0; }
  .pace-list li { padding: 11px 0; border-top: 1px solid var(--line-soft); }
  .pace-top { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .pace-name { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .pace-name strong { font-size: 0.91rem; overflow-wrap: anywhere; }
  .pace-name span { font-size: 0.75rem; color: var(--muted); }
  .pace-number { flex-shrink: 0; text-align: right; display: flex; flex-direction: column; }
  .pace-number strong { font-size: 1.25rem; letter-spacing: -0.03em; color: var(--green); }
  .pace-number span { font-size: 0.7rem; color: var(--muted); }
  .pace-bar { height: 6px; background: #e6f0f5; border-radius: 99px; margin-top: 8px; overflow: hidden; }
  .pace-bar div { height: 100%; background: #1b4f72; border-radius: 99px; }
  .activity-section { margin-top: 24px; }
  .activity-heading { margin-bottom: 12px; }
  .history-group { margin-bottom: 14px; }
  .history-group h3 { margin: 0 0 7px 4px; font-size: 0.78rem; color: var(--muted); font-weight: 700; }
  .group-card { padding: 2px 14px; }
  .movement-row { display: flex; align-items: center; gap: 11px; padding: 10px 0; border-bottom: 1px solid var(--line-soft); }
  .movement-row:last-child { border-bottom: 0; }
  .movement-row.undone { opacity: 0.55; }
  .delta-pill { width: 38px; height: 32px; border-radius: 9px; display: grid; place-items: center; font-weight: 750; font-size: 0.84rem; flex-shrink: 0; }
  .delta-pill.pos { background: #e3f0f7; color: #1b4f72; }
  .delta-pill.neg { background: #fbe5e0; color: #a82c1b; }
  .movement-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .movement-copy strong { font-size: 0.87rem; overflow-wrap: anywhere; }
  .movement-copy span { font-size: 0.73rem; color: var(--muted); }
  .row-undo { width: 36px; height: 36px; border: 0; background: #e6f0f5; border-radius: 10px; color: var(--petrol); display: grid; place-items: center; cursor: pointer; flex-shrink: 0; }
  .insight-empty { text-align: center; padding: 34px 22px; color: var(--green); }
  .insight-empty h2 { color: var(--ink); font-size: 1.2rem; margin: 12px 0 6px; }
  .insight-empty p { color: var(--muted); font-size: 0.87rem; line-height: 1.5; margin: 0 auto 18px; max-width: 380px; }
</style>
