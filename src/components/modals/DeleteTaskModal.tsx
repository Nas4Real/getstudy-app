import React, { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { ModalShell } from '../common/ModalShell';
import { DESTRUCTIVE_PILL, SECONDARY_PILL } from '../common/uiTokens';
import type { TaskData } from '../../types';

interface DeleteTaskModalProps {
  isOpen: boolean;
  task: TaskData | null;
  onClose: () => void;
  onConfirm: (task: TaskData) => Promise<void>;
}

export const DeleteTaskModal: React.FC<DeleteTaskModalProps> = ({
  isOpen,
  task,
  onClose,
  onConfirm,
}) => {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen || !task) return null;

  function close() {
    if (!deleting) onClose();
  }

  async function confirm(item: TaskData) {
    if (deleting) return;
    setDeleting(true);
    setError('');
    try {
      await onConfirm(item);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not remove this task.');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <ModalShell
      label="Delete Task"
      title="Delete Task"
      titleId="delete-task-heading"
      onClose={close}
      closeDisabled={deleting}
      maxWidthClass="max-w-[460px]"
      bodyClassName="px-6 py-5"
      footer={
        <div className="flex items-center justify-end gap-2.5">
          <button
            type="button"
            disabled={deleting}
            onClick={close}
            className={`${SECONDARY_PILL} px-4 py-2`}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={deleting}
            onClick={() => void confirm(task)}
            className={`${DESTRUCTIVE_PILL} px-5 py-2`}
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{deleting ? 'Deleting…' : 'Delete Task'}</span>
          </button>
        </div>
      }
    >
      <p className="text-[14px] text-white/70 leading-relaxed">
        Remove <strong className="text-white font-semibold">&ldquo;{task.title}&rdquo;</strong>? This action cannot be undone.
      </p>
      {error && (
        <p role="alert" className="mt-3 text-[13px] font-medium text-red-400">
          {error}
        </p>
      )}
    </ModalShell>
  );
};
