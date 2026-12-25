'use client';

import React, { useState } from 'react';
import { AlertCircle, CheckCircle } from 'lucide-react';
import type { ToastTone } from './ToastContext';

interface ToastProps {
  message: string | null;
  tone?: ToastTone;
}

export const Toast: React.FC<ToastProps> = ({ message, tone = 'success' }) => {
  // Preserve last displayed tone while message fades out so error toasts never flash green on dismiss.
  const [renderedTone, setRenderedTone] = useState<ToastTone>(tone);
  if (message && renderedTone !== tone) {
    setRenderedTone(tone);
  }
  const isError = renderedTone === 'error';

  return (
    <div
      role={message ? (isError ? 'alert' : 'status') : undefined}
      aria-live={isError ? 'assertive' : 'polite'}
      aria-atomic="true"
      aria-hidden={message ? undefined : true}
      className={`session-toast fixed bottom-8 left-1/2 -translate-x-1/2 z-[150] max-w-[calc(100vw-2rem)] w-max flex items-center gap-2.5 rounded-xl border bg-[#101012] px-4 py-3 text-zinc-100 shadow-2xl ${
        isError ? 'border-red-500/35' : 'border-[#303034]'
      } ${message ? 'is-visible' : ''}`}
    >
      {isError ? (
        <AlertCircle className="w-[18px] h-[18px] text-red-400 shrink-0" aria-hidden="true" />
      ) : (
        <CheckCircle className="w-[18px] h-[18px] text-green-400 shrink-0" aria-hidden="true" />
      )}
      <span className="text-[13px] font-medium">{message || ''}</span>
    </div>
  );
};
