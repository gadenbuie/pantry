import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const WORKFLOW_FILE = resolve(REPO_ROOT, '.github/workflows/pages.yml');
const NOJEKYLL_FILE = resolve(REPO_ROOT, 'public/.nojekyll');
const VITE_CONFIG_FILE = resolve(REPO_ROOT, 'vite.config.ts');

test('GitHub Pages build uses root paths and production storage profile', () => {
  const config = readFileSync(VITE_CONFIG_FILE, 'utf8');
  assert.match(config, /base:\s*'\/'/, 'Vite base must be the domain root');
  assert.match(config, /'import\.meta\.env\.VITE_PANTRY_PROFILE':\s*JSON\.stringify\(dataProfile\)/);
  assert.match(config, /mode === 'development' \? 'dev' : 'prod'/, 'production builds use the prod profile');

  const manifest = JSON.parse(
    readFileSync(resolve(REPO_ROOT, 'public/manifest.webmanifest'), 'utf8')
  ) as { start_url?: string; scope?: string; icons?: Array<{ src?: string }> };
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  for (const icon of manifest.icons ?? []) {
    assert.ok(icon.src?.startsWith('/'), `manifest icon ${icon.src} must be root-relative`);
  }

  const sw = readFileSync(resolve(REPO_ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /fetch\('\/precache-assets\.json'\)/);
  assert.match(sw, /caches\.match\('\/'\)/);

  const metadata = JSON.parse(
    readFileSync(resolve(REPO_ROOT, 'public/client-metadata.json'), 'utf8')
  ) as { client_id?: string; redirect_uris?: string[] };
  assert.equal(metadata.client_id, 'https://pantry.grrrck.xyz/client-metadata.json');
  assert.deepEqual(metadata.redirect_uris, ['https://pantry.grrrck.xyz/']);
  assert.equal(existsSync(NOJEKYLL_FILE), true, 'public/.nojekyll must be copied to dist');
});

test('GitHub Pages workflow is manual-only and deploys the static dist artifact', () => {
  assert.equal(existsSync(WORKFLOW_FILE), true, '.github/workflows/pages.yml must exist');
  const workflow = readFileSync(WORKFLOW_FILE, 'utf8');

  assert.match(workflow, /^on:\n  workflow_dispatch:\s*$/m, 'workflow must be workflow_dispatch only');
  assert.doesNotMatch(workflow, /^\s*(push|pull_request|schedule|release):/m, 'no automatic triggers');
  assert.doesNotMatch(workflow, /^\s*workflow_run:/m, 'no chained automatic triggers');

  assert.match(workflow, /permissions:\n  contents: read\n  pages: write\n  id-token: write/);
  assert.match(workflow, /run: npm ci/);
  assert.match(workflow, /run: npm run build/);
  assert.match(workflow, /actions\/upload-pages-artifact@/);
  assert.match(workflow, /path: dist/);
  assert.match(workflow, /actions\/deploy-pages@/);
  assert.match(workflow, /environment:\n\s+name: github-pages/);
  assert.doesNotMatch(workflow, /CNAME/i, 'custom Actions deploys use the repository Pages custom-domain setting');
});

test('production build input excludes LAN certificate material', () => {
  const config = readFileSync(VITE_CONFIG_FILE, 'utf8');
  assert.match(config, /const lanHttps = lanDev \|\| lanPersonal;/);
  assert.match(config, /localCaPlugin\(lanHttps\)/);
  assert.equal(existsSync(resolve(REPO_ROOT, 'public/lan-root-ca.crt')), false);
  assert.equal(existsSync(resolve(REPO_ROOT, 'public/.lan-certs')), false);
});

test('app icon assets exist at the root-relative paths referenced by the app and manifest', () => {
  for (const path of [
    'public/icon.svg',
    'public/favicon.ico',
    'public/icons/favicon-16.png',
    'public/icons/favicon-32.png',
    'public/icons/favicon-48.png',
    'public/icons/apple-touch-icon.png',
    'public/icons/icon-192.png',
    'public/icons/icon-512.png',
    'public/icons/icon-maskable-512.png',
    'assets/pantry-icon.webp'
  ]) {
    assert.equal(existsSync(resolve(REPO_ROOT, path)), true, `${path} must exist`);
  }
  const index = readFileSync(resolve(REPO_ROOT, 'index.html'), 'utf8');
  assert.match(index, /href="\/favicon\.ico"/);
  assert.match(index, /href="\/icons\/apple-touch-icon\.png"/);
  const app = readFileSync(resolve(REPO_ROOT, 'src/App.svelte'), 'utf8');
  assert.match(app, /src="\/icon\.svg\?v=3"/);
});

test('production build identity uses the git commit for Settings and the service worker cache', () => {
  const config = readFileSync(VITE_CONFIG_FILE, 'utf8');
  assert.match(config, /process\.env\.GITHUB_SHA/);
  assert.match(config, /rev-parse', '--short=7', 'HEAD'/);
  assert.match(config, /__APP_COMMIT__: JSON\.stringify\(buildCommit\)/);
  assert.match(config, /replaceAll\('__BUILD_ID__', buildCommit\)/);

  const settings = readFileSync(resolve(REPO_ROOT, 'src/components/SettingsSheet.svelte'), 'utf8');
  assert.match(settings, /import \{ APP_COMMIT, DATA_PROFILE \} from '\.\.\/lib\/profile'/);
  assert.match(settings, /<dt>App commit<\/dt><dd class="mono">\{APP_COMMIT\}<\/dd>/);
  const profile = readFileSync(resolve(REPO_ROOT, 'src/lib/profile.ts'), 'utf8');
  assert.match(profile, /export const APP_COMMIT/);
  assert.match(profile, /__APP_COMMIT__/);
});
