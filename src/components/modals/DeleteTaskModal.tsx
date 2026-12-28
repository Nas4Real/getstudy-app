import React, { useState } from 'react';
import { Trash2, X } from 'lucide-react';
import { ModalShell } from '../common/ModalShell';
import { CLOSE_ICON_BUTTON, DESTRUCTIVE_PILL, SECONDARY_PILL } from '../common/uiTokens';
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
      titleId="delete-task-heading"
      onClose={close}
      closeDisabled={deleting}
      autofocusSurface
      maxWidthClass="max-w-[500px]"
      bodyClassName="px-6 sm:px-7 pt-6 pb-6 flex flex-col gap-3"
      footer={
        <div className="flex items-center justify-end gap-3">
          <button
            type="button"
            disabled={deleting}
            onClick={close}
            className={`${SECONDARY_PILL} px-5 py-2.5 text-[14.5px]`}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={deleting}
            onClick={() => void confirm(task)}
            className={`${DESTRUCTIVE_PILL} px-5 py-2.5 text-[14.5px]`}
          >
            <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{deleting ? 'Deleting…' : 'Delete Task'}</span>
          </button>
        </div>
      }
    >
      <div className="flex items-start justify-between gap-4">
        <h2
          id="delete-task-heading"
          className="text-[22px] sm:text-[24px] font-extrabold text-white tracking-[-0.025em] leading-[1.2]"
        >
          Delete Task
        </h2>
        <button
          type="button"
          disabled={deleting}
          onClick={close}
          aria-label="Close delete task"
          title="Close (Esc)"
          className={`${CLOSE_ICON_BUTTON} -mr-1.5 -mt-0.5`}
        >
          <X className="w-[18px] h-[18px]" aria-hidden="true" />
        </button>
      </div>

      <p className="text-[15.5px] sm:text-[16px] text-zinc-200 leading-relaxed">
        Remove <strong className="text-white font-bold">&ldquo;{task.title}&rdquo;</strong>? You can undo this right after deleting.
      </p>

      {error && (
        <p role="alert" className="text-[14px] font-medium text-red-400">
          {error}
        </p>
      )}
    </ModalShell>
  );
};
