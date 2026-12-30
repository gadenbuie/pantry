import { mount } from 'svelte';
import App from './App.svelte';
import { startAppLaunchAuth } from './lib/atproto/init';
import { createPwaUpdateController } from './lib/pwaUpdate';
import './app.css';

// Prevent iOS double-tap-to-zoom on rapid +/- taps without disabling pinch zoom.
document.addEventListener('dblclick', (event) => {
  const target = event.target as Element | null;
  if (target?.closest('button')) event.preventDefault();
});

const app = mount(App, { target: document.getElementById('app')! });

// Optional shared sync: handle an OAuth callback or restore a saved session
// without blocking local-only startup. No callback or saved session means no
// SDK load, no auth request, and no service construction.
startAppLaunchAuth().ready.catch(() => {
  // Failures are already normalized and logged; local-only startup continues.
});

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    const updates = createPwaUpdateController({
      serviceWorker: navigator.serviceWorker,
      isVisible: () => document.visibilityState === 'visible',
      onVisibilityChange: (listener) => {
        document.addEventListener('visibilitychange', listener);
        return () => document.removeEventListener('visibilitychange', listener);
      },
      onFocus: (listener) => {
        window.addEventListener('focus', listener);
        return () => window.removeEventListener('focus', listener);
      },
      reload: () => window.location.reload()
    });
    void updates.start().catch(() => {
      // Offline caching and update checks are optional enhancements.
    });
  });
}

export default app;
