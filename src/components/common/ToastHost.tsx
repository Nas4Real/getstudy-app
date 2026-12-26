'use client';

import { useId, useLayoutEffect, useSyncExternalStore } from 'react';
import { Toast } from './Toast';
import {
  getToastServerSnapshot,
  getToastSnapshot,
  registerToastHost,
  subscribeToastStore,
  type ToastHostLayer,
} from './toastStore';

/**
 * Renders the single active <Toast /> for the topmost registered host
 * (topmost open modal <Dialog>, or the root WorkspaceApp host when no dialog is open).
 * Prevents duplicate ARIA announcements, duplicate timers, and full-shell re-renders.
 */
export function ToastHost({ layer }: { readonly layer: ToastHostLayer }) {
  const hostId = useId();
  const snapshot = useSyncExternalStore(
    subscribeToastStore,
    getToastSnapshot,
    getToastServerSnapshot,
  );

  useLayoutEffect(() => registerToastHost(hostId, layer), [hostId, layer]);

  if (snapshot.activeHostId !== hostId) return null;

  return <Toast message={snapshot.toast?.message ?? null} tone={snapshot.toast?.tone} />;
}
