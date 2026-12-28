export type ToastTone = 'success' | 'error';
export type ToastKind = 'delete' | 'create' | 'modify' | 'complete' | 'success' | 'error';
export type ToastPhase = 'active' | 'undoing' | 'restored';
export type ToastHostLayer = 'root' | 'dialog';

export interface ToastUndoAction {
  readonly label?: string;
  readonly restoredMessage?: string;
  readonly onUndo: () => Promise<void> | void;
}

export interface ToastOptions {
  readonly tone?: ToastTone;
  readonly kind?: ToastKind;
  readonly subtitle?: string;
  readonly durationMs?: number;
  readonly undo?: ToastUndoAction;
}

export interface ToastPayload {
  readonly id: number;
  readonly message: string;
  readonly subtitle?: string;
  readonly tone: ToastTone;
  readonly kind: ToastKind;
  readonly durationMs: number;
  readonly remainingMs: number;
  readonly paused: boolean;
  readonly phase: ToastPhase;
  readonly startedAt: number;
  readonly undo?: ToastUndoAction;
}

export interface ToastSnapshot {
  readonly toast: ToastPayload | null;
  readonly activeHostId: string | null;
}

export const TOAST_DURATION_MS = 3200;
export const UNDO_TOAST_DURATION_MS = 6000;
export const RESTORED_TOAST_DURATION_MS = 1400;

interface RegisteredHost {
  readonly id: string;
  readonly layer: ToastHostLayer;
  readonly order: number;
}

type TimerHandle = ReturnType<typeof setTimeout>;

export interface ToastStoreOptions {
  readonly durationMs?: number;
  readonly undoDurationMs?: number;
  readonly restoredDurationMs?: number;
  readonly schedule?: (fn: () => void, ms: number) => TimerHandle;
  readonly cancel?: (handle: TimerHandle) => void;
  readonly now?: () => number;
}

const SERVER_SNAPSHOT: ToastSnapshot = Object.freeze({
  toast: null,
  activeHostId: null,
});

function resolveOptions(toneOrOptions?: ToastTone | ToastOptions): ToastOptions {
  if (typeof toneOrOptions === 'string') {
    return { tone: toneOrOptions };
  }
  return toneOrOptions ?? {};
}

export function createToastStore(options: ToastStoreOptions = {}) {
  const defaultDurationMs = options.durationMs ?? TOAST_DURATION_MS;
  const defaultUndoDurationMs = options.undoDurationMs ?? UNDO_TOAST_DURATION_MS;
  const restoredDurationMs = options.restoredDurationMs ?? RESTORED_TOAST_DURATION_MS;
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel = options.cancel ?? ((handle: TimerHandle) => clearTimeout(handle));
  const now = options.now ?? (() => Date.now());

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

  function armDismissTimer(id: number, ms: number) {
    clearTimer();
    activeTimer = schedule(() => {
      activeTimer = null;
      if (currentToast?.id === id) {
        currentToast = null;
        emitIfChanged();
      }
    }, ms);
  }

  function show(message: string, toneOrOptions?: ToastTone | ToastOptions): number {
    const opts = resolveOptions(toneOrOptions);
    const kind: ToastKind = opts.kind ?? (opts.tone === 'error' ? 'error' : 'success');
    const tone: ToastTone = opts.tone ?? (kind === 'error' ? 'error' : 'success');
    const durationMs =
      opts.durationMs ?? (opts.undo ? defaultUndoDurationMs : defaultDurationMs);
    const subtitle = opts.subtitle?.trim() || undefined;
    const id = nextToastId++;

    currentToast = Object.freeze({
      id,
      message,
      subtitle,
      tone,
      kind,
      durationMs,
      remainingMs: durationMs,
      paused: false,
      phase: 'active',
      startedAt: now(),
      undo: opts.undo,
    });
    armDismissTimer(id, durationMs);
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

  function pause(id?: number) {
    if (!currentToast) return;
    if (id !== undefined && currentToast.id !== id) return;
    if (currentToast.phase !== 'active' || currentToast.paused) return;

    const elapsed = Math.max(0, now() - currentToast.startedAt);
    const remainingMs = Math.max(250, currentToast.remainingMs - elapsed);
    clearTimer();
    currentToast = Object.freeze({
      ...currentToast,
      remainingMs,
      paused: true,
    });
    emitIfChanged();
  }

  function resume(id?: number) {
    if (!currentToast) return;
    if (id !== undefined && currentToast.id !== id) return;
    if (currentToast.phase !== 'active' || !currentToast.paused) return;

    const targetId = currentToast.id;
    const remainingMs = Math.max(250, currentToast.remainingMs);
    currentToast = Object.freeze({
      ...currentToast,
      remainingMs,
      paused: false,
      startedAt: now(),
    });
    armDismissTimer(targetId, remainingMs);
    emitIfChanged();
  }

  async function triggerUndo(id?: number): Promise<boolean> {
    if (!currentToast) return false;
    if (id !== undefined && currentToast.id !== id) return false;
    if (currentToast.phase !== 'active' || !currentToast.undo) return false;

    const targetId = currentToast.id;
    const undo = currentToast.undo;
    const subtitle = currentToast.subtitle;
    const elapsed = currentToast.paused ? 0 : Math.max(0, now() - currentToast.startedAt);
    const remainingMs = Math.max(250, currentToast.remainingMs - elapsed);

    clearTimer();
    currentToast = Object.freeze({
      ...currentToast,
      remainingMs,
      paused: true,
      phase: 'undoing',
    });
    emitIfChanged();

    try {
      await undo.onUndo();
    } catch (cause) {
      if (currentToast?.id === targetId) {
        const errorMessage =
          cause instanceof Error && cause.message.trim()
            ? cause.message
            : 'Could not undo change.';
        show(errorMessage, { tone: 'error', kind: 'error', subtitle });
      }
      return false;
    }

    if (currentToast?.id !== targetId) {
      return false;
    }

    currentToast = Object.freeze({
      id: targetId,
      message: undo.restoredMessage ?? 'Changes undone',
      subtitle,
      tone: 'success',
      kind: 'complete',
      durationMs: restoredDurationMs,
      remainingMs: restoredDurationMs,
      paused: false,
      phase: 'restored',
      startedAt: now(),
      undo: undefined,
    });
    armDismissTimer(targetId, restoredDurationMs);
    emitIfChanged();
    return true;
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
    pause,
    resume,
    triggerUndo,
    registerHost,
    subscribe,
    getSnapshot,
    getServerSnapshot,
    reset,
  };
}

export const toastStore = createToastStore();

export function showToast(message: string, toneOrOptions?: ToastTone | ToastOptions): number {
  return toastStore.show(message, toneOrOptions);
}

export function dismissToast(id?: number): void {
  toastStore.dismiss(id);
}

export function pauseToast(id?: number): void {
  toastStore.pause(id);
}

export function resumeToast(id?: number): void {
  toastStore.resume(id);
}

export function triggerToastUndo(id?: number): Promise<boolean> {
  return toastStore.triggerUndo(id);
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
