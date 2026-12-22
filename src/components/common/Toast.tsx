import React from 'react';
import { CheckCircle } from 'lucide-react';

interface ToastProps {
  message: string | null;
}

export const Toast: React.FC<ToastProps> = ({ message }) => {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={`session-toast fixed bottom-8 left-1/2 -translate-x-1/2 z-[150] max-w-[calc(100vw-2rem)] w-max flex items-center gap-2.5 rounded-xl border border-[#303034] bg-[#101012] px-4 py-3 text-zinc-100 shadow-2xl ${
        message ? 'is-visible' : ''
      }`}
    >
      <CheckCircle className="w-[18px] h-[18px] text-green-400 shrink-0" aria-hidden="true" />
      <span className="text-[13px] font-medium">{message || ''}</span>
    </div>
  );
};
