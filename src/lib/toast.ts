import { writable } from 'svelte/store';
import { uid } from './store.ts';
import type { ToastMessage } from './types.ts';

function createToastStore() {
  const store = writable<ToastMessage[]>([]);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  function dismiss(id: string) {
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
    store.update((items) => items.filter((item) => item.id !== id));
  }

  return {
    subscribe: store.subscribe,
    dismiss,
    push(message: Omit<ToastMessage, 'id'>, duration = 4200) {
      const id = uid();
      // Keep toasts unobtrusive: only the newest two are shown at once.
      store.update((items) => [...items.slice(-1), { ...message, id }]);
      if (duration > 0) timers.set(id, setTimeout(() => dismiss(id), duration));
      return id;
    }
  };
}

export const toasts = createToastStore();
