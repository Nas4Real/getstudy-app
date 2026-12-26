export type ToastTone = 'success' | 'error';
export type ToastHostLayer = 'root' | 'dialog';

export interface ToastPayload {
  readonly id: number;
  readonly message: string;
  readonly tone: ToastTone;
}

export interface ToastSnapshot {
  readonly toast: ToastPayload | null;
  readonly activeHostId: string | null;
}

export const TOAST_DURATION_MS = 3200;

interface RegisteredHost {
  readonly id: string;
  readonly layer: ToastHostLayer;
  readonly order: number;
}

type TimerHandle = ReturnType<typeof setTimeout>;

export interface ToastStoreOptions {
  readonly durationMs?: number;
  readonly schedule?: (fn: () => void, ms: number) => TimerHandle;
  readonly cancel?: (handle: TimerHandle) => void;
}

const SERVER_SNAPSHOT: ToastSnapshot = Object.freeze({
  toast: null,
  activeHostId: null,
});

export function createToastStore(options: ToastStoreOptions = {}) {
  const durationMs = options.durationMs ?? TOAST_DURATION_MS;
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel = options.cancel ?? ((handle: TimerHandle) => clearTimeout(handle));

  const listeners = new Set<() => void>();
  const hosts = new Map<string, RegisteredHost>();
  let nextHostOrder = 1;
  let nextToastId = 1;
  let activeTimer: TimerHandle | null = null;
  let currentToast: ToastPayload | null = null;
  let snapshot: ToastSnapshot = SERVER_SNAPSHOT;

  function computeActiveHostId(): string | null {
    let bestDialog: RegisteredHost | null = null;
    let bestRoot: RegisteredHost | null = null;
    for (const host of hosts.values()) {
      if (host.layer === 'dialog') {
        if (!bestDialog || host.order > bestDialog.order) bestDialog = host;
      } else if (!bestRoot || host.order > bestRoot.order) {
        bestRoot = host;
      }
    }
    return bestDialog?.id ?? bestRoot?.id ?? null;
  }

  function emitIfChanged() {
    const activeHostId = computeActiveHostId();
    if (snapshot.toast === currentToast && snapshot.activeHostId === activeHostId) {
      return;
    }
    snapshot = Object.freeze({
      toast: currentToast,
      activeHostId,
    });
    for (const listener of listeners) {
      listener();
    }
  }

  function clearTimer() {
    if (activeTimer !== null) {
      cancel(activeTimer);
      activeTimer = null;
    }
  }

  function show(message: string, tone: ToastTone = 'success'): number {
    clearTimer();
    const id = nextToastId++;
    currentToast = Object.freeze({ id, message, tone });
    activeTimer = schedule(() => {
      activeTimer = null;
      if (currentToast?.id === id) {
        currentToast = null;
        emitIfChanged();
      }
    }, durationMs);
    emitIfChanged();
    return id;
  }

  function dismiss(id?: number) {
    if (id !== undefined && currentToast?.id !== id) return;
    clearTimer();
    if (currentToast !== null) {
      currentToast = null;
      emitIfChanged();
    }
  }

  function registerHost(id: string, layer: ToastHostLayer): () => void {
    const entry: RegisteredHost = { id, layer, order: nextHostOrder++ };
    hosts.set(id, entry);
    emitIfChanged();
    return () => {
      if (hosts.get(id) === entry) {
        hosts.delete(id);
        emitIfChanged();
      }
    };
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): ToastSnapshot {
    return snapshot;
  }

  function getServerSnapshot(): ToastSnapshot {
    return SERVER_SNAPSHOT;
  }

  function reset() {
    clearTimer();
    hosts.clear();
    currentToast = null;
    emitIfChanged();
  }

  return {
    show,
    dismiss,
    registerHost,
    subscribe,
    getSnapshot,
    getServerSnapshot,
    reset,
  };
}

export const toastStore = createToastStore();

export function showToast(message: string, tone: ToastTone = 'success'): number {
  return toastStore.show(message, tone);
}

export function dismissToast(id?: number): void {
  toastStore.dismiss(id);
}

export function registerToastHost(id: string, layer: ToastHostLayer): () => void {
  return toastStore.registerHost(id, layer);
}

export function subscribeToastStore(listener: () => void): () => void {
  return toastStore.subscribe(listener);
}

export function getToastSnapshot(): ToastSnapshot {
  return toastStore.getSnapshot();
}

export function getToastServerSnapshot(): ToastSnapshot {
  return toastStore.getServerSnapshot();
}
