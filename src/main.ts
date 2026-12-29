import { mount } from 'svelte';
import App from './App.svelte';
import './app.css';

// Prevent iOS double-tap-to-zoom on rapid +/- taps without disabling pinch zoom.
document.addEventListener('dblclick', (event) => {
  const target = event.target as Element | null;
  if (target?.closest('button')) event.preventDefault();
});

const app = mount(App, { target: document.getElementById('app')! });

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Offline caching is optional enhancement.
    });
  });
}

export default app;
