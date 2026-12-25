import { createContext } from 'react';

export type ToastTone = 'success' | 'error';

export interface ToastPayload {
  readonly message: string;
  readonly tone: ToastTone;
}

export const ToastContext = createContext<ToastPayload | null>(null);
