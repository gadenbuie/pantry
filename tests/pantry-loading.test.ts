import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pantryItemCount, resolvePantryViewPhase } from '../src/lib/pantryLoading.ts';

test('Pantry view phase shows loading during hydration before empty or ready states', () => {
  assert.equal(resolvePantryViewPhase({ hydrating: true, itemCount: 0 }), 'loading');
  assert.equal(
    resolvePantryViewPhase({ hydrating: true, itemCount: 4 }),
    'loading',
    'hydration wins over any transient item count'
  );
  assert.equal(resolvePantryViewPhase({ hydrating: false, itemCount: 0 }), 'empty');
  assert.equal(resolvePantryViewPhase({ hydrating: false, itemCount: 1 }), 'ready');
});

test('pantryItemCount tolerates missing and transient empty views', () => {
  assert.equal(pantryItemCount(undefined), 0);
  assert.equal(pantryItemCount({ items: [] }), 0);
  assert.equal(pantryItemCount({ items: [{ id: 'one' } as never] }), 1);
});

test('PantryView renders a borderless loading skeleton and withholds empty/install prompts while hydrating', () => {
  const view = readFileSync(new URL('../src/views/PantryView.svelte', import.meta.url), 'utf8');
  assert.match(
    view,
    /import \{ pantryItemCount, resolvePantryViewPhase \} from '\.\.\/lib\/pantryLoading'/
  );
  assert.match(view, /\$: allCount = pantryItemCount\(\$activePantry\);/);
  assert.match(view, /\$: hydrating = \$activeStatus\.hydrating;/);
  assert.match(
    view,
    /\$: viewPhase = resolvePantryViewPhase\(\{ hydrating, itemCount: allCount \}\);/
  );
  assert.match(
    view,
    /\{#if viewPhase === 'loading'\}[\s\S]*?role="status"[\s\S]*?aria-label="Loading household pantry"[\s\S]*?Loading household pantry…[\s\S]*?\{:else if viewPhase === 'empty'\}[\s\S]*?<section class="empty-pantry card">/
  );
  assert.match(
    view,
    /\$: showInstallPrompt = Boolean\([\s\S]*?viewPhase === 'empty'[\s\S]*?\);/,
    'the install prompt never appears over the loading skeleton'
  );
  assert.match(
    view,
    /\.skeleton-card \{ pointer-events: none; animation: skeleton-pulse 1\.4s ease-in-out infinite; \}/
  );
  assert.match(
    view,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.skeleton-card \{ animation: none; \}\s*\}/
  );
});
