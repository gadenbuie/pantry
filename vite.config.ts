import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// Emit a list of built chunks (including the lazy ZXing decoder) so the small
// custom service worker can precache them and scanning works offline on iOS too.
function offlineAssetManifest(): Plugin {
  return {
    name: 'pantry-offline-assets',
    closeBundle() {
      // OAuth client metadata is a static file at the app origin root; fail the
      // build if Vite did not copy public/client-metadata.json into dist.
      const metadataPath = resolve(process.cwd(), 'dist/client-metadata.json');
      try {
        const metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as {
          client_id?: unknown;
          redirect_uris?: unknown;
        };
        if (
          typeof metadata.client_id !== 'string' ||
          !Array.isArray(metadata.redirect_uris) ||
          metadata.redirect_uris.length === 0
        ) {
          throw new Error('unexpected client metadata shape');
        }
      } catch (error) {
        throw new Error(
          `dist/client-metadata.json is missing or invalid: ${(error as Error).message}`
        );
      }
      const assetsDir = resolve(process.cwd(), 'dist/assets');
      let files: string[] = [];
      try {
        files = readdirSync(assetsDir)
          .filter((file) => file.endsWith('.js') || file.endsWith('.css') || file.endsWith('.wasm'))
          .map((file) => `/assets/${file}`);
      } catch {
        // Non-standard build directory: service worker still precaches core files.
      }
      writeFileSync(
        resolve(process.cwd(), 'dist/precache-assets.json'),
        JSON.stringify([
          '/',
          '/manifest.webmanifest',
          '/favicon.ico',
          '/icon.svg?v=2',
          '/icons/apple-touch-icon.png',
          '/icons/icon-192.png',
          '/icons/icon-512.png',
          '/fonts/sofia-sans/sofia-sans-latin.woff2',
          '/fonts/sofia-sans/sofia-sans-latin-ext.woff2',
          ...files
        ])
      );
      const swPath = resolve(process.cwd(), 'dist/sw.js');
      try {
        writeFileSync(swPath, readFileSync(swPath, 'utf8').replaceAll('__BUILD_ID__', Date.now().toString(36)));
      } catch {
        // Service worker remains optional.
      }
    }
  };
}

// Only the public root certificate is exposed. Never serve .lan-certs statically.
function localCaPlugin(enabled: boolean): Plugin {
  const middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const pathname = req.url?.split('?')[0] ?? '';
    let decodedPath = pathname;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      // Leave undecodable paths for normal handling/deny rules.
    }
    // Defense in depth: never expose key material or certificate directory files via static serving.
    if (
      decodedPath.includes('.lan-certs') ||
      /\.(key|pem|p12|pfx)$/i.test(decodedPath) ||
      (decodedPath.endsWith('.crt') && decodedPath !== '/lan-root-ca.crt')
    ) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    if (!enabled || pathname !== '/lan-root-ca.crt') {
      next();
      return;
    }
    const caFile = resolve(process.cwd(), '.lan-certs/Pantry-Local-RootCA.crt');
    if (!existsSync(caFile)) {
      res.statusCode = 404;
      res.end('Root certificate has not been generated. Run npm run lan:certs.');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Content-Disposition', 'attachment; filename="Pantry-Local-RootCA.crt"');
    res.setHeader('Cache-Control', 'no-store');
    res.end(readFileSync(caFile));
  };

  return {
    name: 'pantry-local-root-ca',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    }
  };
}

export default defineConfig(({ mode }) => {
  const lanDev = mode === 'lan-dev';
  const lanPersonal = mode === 'personal';
  const lanHttps = lanDev || lanPersonal;
  const dataProfile = lanDev || mode === 'development' ? 'dev' : 'prod';
  const certDir = resolve(process.cwd(), '.lan-certs');
  const httpsOptions =
    lanHttps && existsSync(resolve(certDir, 'server.key')) && existsSync(resolve(certDir, 'server.pem'))
      ? {
          key: readFileSync(resolve(certDir, 'server.key')),
          cert: readFileSync(resolve(certDir, 'server.pem'))
        }
      : undefined;

  return {
    // The public production site is served from the root of the custom domain
    // (https://pantry.grrrck.xyz/), so built asset URLs are root-relative.
    base: '/',
    define: {
      'import.meta.env.VITE_PANTRY_PROFILE': JSON.stringify(dataProfile)
    },
    plugins: [svelte(), offlineAssetManifest(), localCaPlugin(lanHttps)],
    server: {
      host: lanHttps ? '0.0.0.0' : 'localhost',
      port: 5174,
      strictPort: true,
      https: httpsOptions,
      fs: {
        deny: ['.env', '.env.*', '*.{crt,key,pem,p12,pfx}', '.lan-certs', '.lan-certs/**']
      }
    },
    preview: {
      host: lanPersonal ? '0.0.0.0' : 'localhost',
      port: lanPersonal ? 8443 : 4173,
      strictPort: true,
      https: lanPersonal ? httpsOptions : undefined
    },
    build: {
      target: 'es2022',
      chunkSizeWarningLimit: 700
    }
  };
});
