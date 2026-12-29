import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupProduct } from '../src/lib/lookup.ts';

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('accepts OFF v3.6 success_with_warnings payloads and caches hits', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        status: 'success_with_warnings',
        product: { product_name: 'Cola Zero', brands: 'BrandA, Other', quantity: '355 ml', image_front_small_url: 'https://example.com/a.jpg' }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;

  const first = await lookupProduct('049000042566');
  const second = await lookupProduct('049000042566');
  assert.equal(first?.name, 'Cola Zero');
  assert.equal(first?.brand, 'BrandA');
  assert.equal(second?.size, '355 ml');
  assert.equal(calls, 1);
});

test('network failures are not cached as product misses', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('offline');
    return new Response(
      JSON.stringify({ status: 'success', product: { product_name: 'Rice', brands: '' } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;

  assert.equal(await lookupProduct('123456789012'), null);
  assert.equal((await lookupProduct('123456789012'))?.name, 'Rice');
  assert.equal(calls, 2);
});

test('true 404 product misses are cached briefly', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ status: 'failure', result: { id: 'product_not_found' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;

  assert.equal(await lookupProduct('987654321098'), null);
  assert.equal(await lookupProduct('987654321098'), null);
  assert.equal(calls, 1);
});
