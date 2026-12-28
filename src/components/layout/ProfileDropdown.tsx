import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { Settings, LogOut, Sparkles } from 'lucide-react';

interface ProfileDropdownProps {
  isOpen: boolean;
  onClose: () => void;
  onNavigateSettings: () => void;
  name: string;
  email: string;
  onSignOut: () => void;
  anchor?: 'sidebar' | 'header';
}

export const ProfileDropdown: React.FC<ProfileDropdownProps> = ({
  isOpen,
  onClose,
  onNavigateSettings,
  name, email, onSignOut,
  anchor = 'sidebar',
}) => {
  const dropdownRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!isOpen) return;
    const opener = document.activeElement;
    dropdownRef.current?.querySelector('button')?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [isOpen]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleKeyDown);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const positionClasses =
    anchor === 'header'
      ? 'fixed top-16 right-4 w-[260px] max-w-[calc(100vw-1.5rem)]'
      : 'fixed bottom-[96px] left-4 lg:left-5 w-[260px] max-w-[calc(100vw-1.5rem)]';

  return (
    <div
      ref={dropdownRef}
      role="dialog"
      aria-label="User profile and account options"
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className={`${positionClasses} bg-[#050507] border border-white/[0.08] rounded-2xl shadow-[0_12px_40px_rgba(0,0,0,0.85)] z-[200] animate-in fade-in zoom-in-95 duration-150 overflow-hidden font-jakarta select-none`}
    >

      <div className="p-3.5 border-b border-white/[0.06] flex items-center gap-3 bg-[#050507]">
        <div className="w-10 h-10 rounded-full overflow-hidden shrink-0 border border-white/[0.15]">
          <span aria-hidden="true" className="flex w-full h-full items-center justify-center bg-white/10 font-bold text-white">{name.slice(0, 1).toUpperCase()}</span>
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-white truncate">{name}</p>
          <div className="flex items-center gap-2 mt-1">
            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-white/[0.08] text-zinc-300 border border-white/[0.12]">Student</span>
            <span className="text-xs font-medium text-zinc-400 tracking-wide flex items-center gap-1.5 truncate">
              <Sparkles className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span className="truncate" title={email}>{email}</span>
            </span>
          </div>
        </div>
      </div>

      {/* Menu Options */}
      <div className="p-2 space-y-1 bg-[#050507]">
        <button
          type="button"
          onClick={() => {
            onNavigateSettings();
            onClose();
          }}
          className="w-full flex items-center gap-3 px-3 py-2 text-xs font-semibold text-zinc-300 hover:text-white hover:bg-white/[0.06] rounded-xl transition-colors text-left cursor-pointer group"
        >
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/[0.04] text-zinc-300 border border-white/[0.06] group-hover:text-white group-hover:border-white/[0.12] transition-colors">
            <Settings className="w-4 h-4" />
          </div>
          <span>Profile & Settings</span>
        </button>
      </div>

      {/* Sign Out */}
      <div className="p-2 border-t border-white/[0.06] bg-[#050507]">
        <button
          type="button"
          onClick={() => {
            onSignOut();
            onClose();
          }}
          className="w-full flex items-center gap-3 px-3 py-2 text-xs font-semibold text-zinc-400 hover:text-red-400 hover:bg-red-500/10 rounded-xl transition-colors text-left cursor-pointer group"
        >
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/[0.02] text-zinc-400 border border-white/[0.06] group-hover:text-red-400 group-hover:border-red-500/20 group-hover:bg-red-500/10 transition-colors">
            <LogOut className="w-4 h-4" />
          </div>
          <span>Sign Out</span>
        </button>
      </div>
    </div>
  );
};
