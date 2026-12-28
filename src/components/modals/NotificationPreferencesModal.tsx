import React, { useState, type ReactNode } from 'react';
import { BellRing, Check } from 'lucide-react';
import { ModalShell } from '../common/ModalShell';
import { FOCUS_RING, PRIMARY_PILL, SECONDARY_PILL } from '../common/uiTokens';

interface NotificationPreferencesModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialSettings?: Partial<NotificationSettings>;
  onSave?: (settings: NotificationSettings) => void | Promise<void>;
  workspaceSettings?: ReactNode;
}

const defaults = {
  exam48h: true,
  examMorning: true,
  class15m: true,
  assignment24h: true,
  assignment2h: true,
  driveSync: false,
  soundEffects: true,
};

export type NotificationSettings = typeof defaults;

interface ToggleRowProps {
  label: string;
  ariaLabel: string;
  description: string;
  checked: boolean;
  onToggle: () => void;
  disabled?: boolean;
  badge?: string;
}

const ToggleRow: React.FC<ToggleRowProps> = ({
  label,
  ariaLabel,
  description,
  checked,
  onToggle,
  disabled = false,
  badge,
}) => (
  <div className={`p-3.5 flex items-center justify-between gap-4 ${disabled ? 'opacity-60' : ''}`}>
    <div>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[13.5px] font-semibold text-white">{label}</span>
        {badge && (
          <span className="rounded-full border border-white/[0.12] bg-white/[0.06] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-300">
            {badge}
          </span>
        )}
      </div>
      <div className="text-[12.5px] text-white/55 mt-0.5">{description}</div>
    </div>
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={disabled ? false : checked}
      aria-disabled={disabled}
      disabled={disabled}
      onClick={disabled ? undefined : onToggle}
      className={`w-11 h-6 rounded-full transition-colors relative shrink-0 p-0.5 ${FOCUS_RING} ${
        disabled
          ? 'bg-white/[0.08] cursor-not-allowed'
          : checked
            ? 'bg-white cursor-pointer'
            : 'bg-white/[0.14] cursor-pointer'
      }`}
    >
      <div
        className={`w-5 h-5 rounded-full transition-transform ${
          disabled
            ? 'translate-x-0 bg-white/35'
            : checked
              ? 'translate-x-5 bg-black'
              : 'translate-x-0 bg-white/60'
        }`}
      />
    </button>
  </div>
);

export const NotificationPreferencesModal: React.FC<NotificationPreferencesModalProps> = ({
  isOpen,
  onClose,
  initialSettings,
  onSave,
  workspaceSettings,
}) => {
  const [prefs, setPrefs] = useState<NotificationSettings>({ ...defaults, ...initialSettings });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  const toggle = (key: keyof typeof prefs) => {
    setPrefs((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      await onSave?.(prefs);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save notification preferences.');
    } finally {
      setSaving(false);
    }
  };

  const close = () => {
    if (!saving) onClose();
  };

  return (
    <ModalShell
      label="Notification preferences"
      title={
        <span className="inline-flex items-center gap-2.5">
          <BellRing className="w-[18px] h-[18px] text-white/75" aria-hidden="true" />
          <span>Notification Settings</span>
        </span>
      }
      subtitle="Choose when and how GetStudy alerts you."
      titleId="notification-prefs-title"
      onClose={close}
      closeDisabled={saving}
      maxWidthClass="max-w-lg"
      bodyClassName="flex-1 overflow-y-auto px-6 py-5 flex flex-col gap-5"
      footer={
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            disabled={saving}
            onClick={close}
            className={`${SECONDARY_PILL} px-4 py-2`}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            className={`${PRIMARY_PILL} px-5 py-2`}
          >
            <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
            <span>{saving ? 'Saving…' : 'Save Preferences'}</span>
          </button>
        </div>
      }
    >
      <div>
        <h3 className="text-[11.5px] font-bold text-white/50 uppercase tracking-[0.08em] mb-2">
          Exams &amp; Deadlines
        </h3>
        <div className="rounded-xl border border-white/[0.1] bg-[#000000] divide-y divide-white/[0.08]">
          <ToggleRow
            label="48h Before Exam"
            ariaLabel="48h Before Exam"
            description="Send high-priority reminder with room and chapter list."
            checked={prefs.exam48h}
            onToggle={() => toggle('exam48h')}
          />
          <ToggleRow
            label="Morning of Exam (07:00 AM)"
            ariaLabel="Morning of Exam"
            description="Wake-up checklist and countdown alert."
            checked={prefs.examMorning}
            onToggle={() => toggle('examMorning')}
          />
          <ToggleRow
            label="Assignment Due in 24 Hours"
            ariaLabel="Assignment Due in 24 Hours"
            description="Alert for pending homework and exercises."
            checked={prefs.assignment24h}
            onToggle={() => toggle('assignment24h')}
          />
        </div>
      </div>

      <div>
        <h3 className="text-[11.5px] font-bold text-white/50 uppercase tracking-[0.08em] mb-2">
          Daily Schedule
        </h3>
        <div className="rounded-xl border border-white/[0.1] bg-[#000000] divide-y divide-white/[0.08]">
          <ToggleRow
            label="Class Starts in 15 Minutes"
            ariaLabel="Class Reminder"
            description="Alert with lab number and professor name."
            checked={prefs.class15m}
            onToggle={() => toggle('class15m')}
          />
          <ToggleRow
            label="Google Drive Cloud Sync Notice"
            ariaLabel="Drive Sync"
            description="Notifications will activate once Google Drive sync launches."
            checked={prefs.driveSync}
            onToggle={() => toggle('driveSync')}
            disabled
            badge="Coming soon"
          />
        </div>
      </div>

      <div className="grid gap-2">
        <label className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.1] bg-[#000000] p-3.5 text-[13.5px] font-semibold text-white cursor-pointer">
          <span>Assignment Due in 2 Hours</span>
          <input
            type="checkbox"
            checked={prefs.assignment2h}
            onChange={() => toggle('assignment2h')}
            className={`size-4 accent-white ${FOCUS_RING}`}
          />
        </label>
        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.08] bg-[#000000] p-3.5 text-[13.5px] font-semibold text-zinc-400 opacity-60 cursor-not-allowed">
          <span className="flex items-center gap-2">
            <span>Sound Effects</span>
            <span className="rounded-full border border-white/[0.12] bg-white/[0.06] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-300">
              Coming soon
            </span>
          </span>
          <input
            type="checkbox"
            aria-label="Sound Effects"
            checked={false}
            disabled
            readOnly
            className="size-4 accent-white cursor-not-allowed"
          />
        </div>
      </div>

      {workspaceSettings}
      {error && (
        <p role="alert" className="text-[13px] font-medium text-red-400">
          {error}
        </p>
      )}
    </ModalShell>
  );
};
