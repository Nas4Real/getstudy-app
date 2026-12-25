import React, { type FormEvent } from 'react';
import { Check, ChevronDown, Folder, HardDrive, Plus, Search, Trash2, X } from 'lucide-react';
import { Dialog } from '../common/Dialog';
import { ModalShell } from '../common/ModalShell';
import { AiAssistantInlineHint } from '../modals/AiAssistantInlineHint';
import { DESTRUCTIVE_PILL, FOCUS_RING, NUMERAL_STYLE, PRIMARY_PILL, SANS_STYLE, SECONDARY_PILL } from '../common/uiTokens';
import type { DocumentFolder, DocumentFolderPathOption, FolderPathCursor } from '@/lib/workspace/documents';

export interface CreateFolderModalProps {
  folderBusy: boolean;
  folderId: string | null;
  newFolderName: string;
  folderError: string;
  selectedTarget: DocumentFolderPathOption;
  currentFolderOption: DocumentFolderPathOption;
  pathMenuOpen: boolean;
  folderPathSearch: string;
  settledFolderPathSearch: string;
  folderPathError: string;
  loadingFolderPaths: boolean;
  loadingMoreFolderPaths: boolean;
  folderPathOptions: DocumentFolderPathOption[];
  folderPathCursor: FolderPathCursor | null;
  pathPickerRef: React.RefObject<HTMLDivElement | null>;
  pathTriggerRef: React.RefObject<HTMLButtonElement | null>;
  onNameChange: (value: string) => void;
  onClearError: () => void;
  onTogglePathMenu: () => void;
  onClosePathMenu: () => void;
  onFolderPathSearchChange: (value: string) => void;
  onSelectTargetFolder: (option: DocumentFolderPathOption) => void;
  onLoadMoreFolderPaths: () => void;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export const CreateFolderModal: React.FC<CreateFolderModalProps> = ({
  folderBusy,
  folderId,
  newFolderName,
  folderError,
  selectedTarget,
  currentFolderOption,
  pathMenuOpen,
  folderPathSearch,
  settledFolderPathSearch,
  folderPathError,
  loadingFolderPaths,
  loadingMoreFolderPaths,
  folderPathOptions,
  folderPathCursor,
  pathPickerRef,
  pathTriggerRef,
  onNameChange,
  onClearError,
  onTogglePathMenu,
  onClosePathMenu,
  onFolderPathSearchChange,
  onSelectTargetFolder,
  onLoadMoreFolderPaths,
  onClose,
  onSubmit,
}) => {
  const closeCreate = () => {
    if (folderBusy) return;
    if (pathMenuOpen) {
      onClosePathMenu();
      pathTriggerRef.current?.focus();
      return;
    }
    onClose();
  };

  return (
    <Dialog label="New Folder" onClose={closeCreate}>
      <div
        style={SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={closeCreate}
      >
        <section
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[560px] rounded-2xl bg-[#050507] border border-white/[0.14] flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          <form onSubmit={onSubmit} noValidate className="flex flex-col">
            <div className="px-6 pt-5 pb-4 flex flex-col gap-1.5">
              <div className="flex items-start justify-between gap-3">
                <input
                  name="name"
                  type="text"
                  autoFocus
                  data-autofocus
                  required
                  maxLength={120}
                  disabled={folderBusy}
                  value={newFolderName}
                  onChange={(e) => {
                    onNameChange(e.target.value);
                    if (folderError) onClearError();
                  }}
                  aria-label="Folder name"
                  aria-invalid={!!folderError}
                  placeholder="Folder name..."
                  className="flex-1 min-w-0 bg-transparent text-[21px] sm:text-[22px] font-extrabold text-white placeholder:text-white/45 outline-none tracking-[-0.025em] leading-[1.25] caret-white"
                />

                <button
                  type="button"
                  disabled={folderBusy}
                  onClick={onClose}
                  aria-label="Close new folder popup"
                  title="Close (Esc)"
                  className={`w-8 h-8 -mr-1 -mt-0.5 rounded-full text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                >
                  <X className="w-[18px] h-[18px]" aria-hidden="true" />
                </button>
              </div>

              {folderError && (
                <p role="alert" className="text-[13px] font-medium text-red-400">
                  {folderError}
                </p>
              )}
            </div>

            <div className="px-6 pb-4">
              <div
                ref={pathPickerRef}
                className="relative"
                onKeyDown={(e) => {
                  if (pathMenuOpen && e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    onClosePathMenu();
                    pathTriggerRef.current?.focus();
                  }
                }}
              >
                <button
                  ref={pathTriggerRef}
                  type="button"
                  disabled={folderBusy}
                  aria-label={`Folder path: ${selectedTarget.path}`}
                  aria-haspopup="listbox"
                  aria-expanded={pathMenuOpen}
                  onClick={onTogglePathMenu}
                  className={`w-full min-h-[42px] px-3.5 py-2 rounded-xl bg-[#000000] border transition-colors flex items-center justify-between gap-2.5 text-left cursor-pointer ${FOCUS_RING} ${
                    pathMenuOpen
                      ? 'border-white/40 text-white'
                      : 'border-white/[0.14] hover:border-white/30 text-white/85'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Folder className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                    <span className="text-[12px] font-bold uppercase tracking-[0.07em] text-white/45 shrink-0">
                      Path
                    </span>
                    <span style={NUMERAL_STYLE} className="text-[13.5px] font-semibold text-white/85 truncate">
                      {selectedTarget.path}
                      {newFolderName.trim() ? (
                        <>
                          <span className="text-white/40"> / </span>
                          <span className="text-white font-bold">{newFolderName.trim()}</span>
                        </>
                      ) : null}
                    </span>
                  </span>
                  <ChevronDown
                    className={`w-4 h-4 text-white/55 shrink-0 transition-transform ${
                      pathMenuOpen ? 'rotate-180 text-white' : ''
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {pathMenuOpen && (
                  <div
                    role="listbox"
                    aria-label="Choose destination folder"
                    className="absolute left-0 right-0 top-full mt-2 z-50 rounded-xl border border-white/[0.16] bg-[#000000] overflow-hidden"
                  >
                    <div className="px-3 py-2 border-b border-white/[0.08] flex items-center gap-2">
                      <Search className="w-3.5 h-3.5 text-white/45 shrink-0" aria-hidden="true" />
                      <input
                        type="text"
                        value={folderPathSearch}
                        onChange={(e) => onFolderPathSearchChange(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.preventDefault();
                        }}
                        placeholder="Search folders..."
                        aria-label="Search destination folders"
                        className="flex-1 bg-transparent text-[13px] text-white placeholder:text-white/45 focus:outline-none min-w-0"
                      />
                    </div>
                    {folderPathError && (
                      <p role="alert" className="px-3 py-2 text-[12.5px] text-red-400 border-b border-white/[0.08]">
                        {folderPathError}
                      </p>
                    )}
                    <div className="max-h-56 overflow-y-auto overscroll-contain p-1.5">
                      {loadingFolderPaths || folderPathSearch !== settledFolderPathSearch ? (
                        <div className="px-3 py-2 text-[13px] text-white/55">Loading folders…</div>
                      ) : folderPathOptions.length === 0 && !folderPathCursor ? (
                        <div className="px-3 py-2 text-[13px] text-white/55">No matching folders found.</div>
                      ) : (
                        <div className="space-y-0.5">
                          {folderPathOptions.map((opt) => {
                            const isSelected = opt.id === selectedTarget.id;
                            return (
                              <button
                                key={opt.id ?? '__root__'}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                onClick={() => {
                                  onSelectTargetFolder(opt);
                                  onClosePathMenu();
                                  if (folderError) onClearError();
                                  pathTriggerRef.current?.focus();
                                }}
                                className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer text-left ${FOCUS_RING} ${
                                  isSelected
                                    ? 'bg-white/[0.08] text-white'
                                    : 'text-white/80 hover:text-white hover:bg-white/[0.06]'
                                }`}
                              >
                                <span className="flex items-center gap-2 min-w-0">
                                  {opt.id === null ? (
                                    <HardDrive className="w-3.5 h-3.5 text-white/55 shrink-0" aria-hidden="true" />
                                  ) : (
                                    <Folder className="w-3.5 h-3.5 text-white/55 shrink-0" aria-hidden="true" />
                                  )}
                                  <span className="truncate">{opt.path}</span>
                                </span>
                                {isSelected && <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />}
                              </button>
                            );
                          })}
                          {folderPathCursor && (
                            <button
                              type="button"
                              disabled={loadingMoreFolderPaths}
                              onClick={onLoadMoreFolderPaths}
                              className={`w-full px-3 py-2 rounded-lg text-[12.5px] font-semibold text-white/70 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer text-center disabled:opacity-50 ${FOCUS_RING}`}
                            >
                              {loadingMoreFolderPaths ? 'Loading more…' : 'Load more folders'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <AiAssistantInlineHint
              prefix="You can also organize folders by talking to the"
              onNavigate={closeCreate}
            />

            <div className="px-5 sm:px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] rounded-b-2xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 -ml-2">
                {selectedTarget.id !== folderId && (
                  <button
                    type="button"
                    onClick={() => onSelectTargetFolder(currentFolderOption)}
                    className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[13px] font-semibold text-white/65 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <span>Use current path</span>
                  </button>
                )}
              </div>

              <button
                type="submit"
                disabled={folderBusy}
                className={`${PRIMARY_PILL} px-5 py-2 text-[14px] shrink-0 ml-auto`}
              >
                <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                <span>{folderBusy ? 'Saving…' : 'Create Folder'}</span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </Dialog>
  );
};

export interface DeleteFolderModalProps {
  activeFolder: DocumentFolder;
  currentFullPath: string;
  folderBusy: boolean;
  folderError: string;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export const DeleteFolderModal: React.FC<DeleteFolderModalProps> = ({
  activeFolder,
  currentFullPath,
  folderBusy,
  folderError,
  onClose,
  onSubmit,
}) => (
  <ModalShell
    label="Delete Folder"
    title="Delete Folder"
    onClose={() => { if (!folderBusy) onClose(); }}
    closeDisabled={folderBusy}
    maxWidthClass="max-w-[480px]"
    autofocusSurface
    bodyClassName="px-6 sm:px-7 py-5 flex flex-col gap-4"
    footer={
      <div className="flex items-center justify-end gap-2.5">
        <button
          type="button"
          disabled={folderBusy}
          onClick={onClose}
          className={`${SECONDARY_PILL} px-4 py-2.5 text-[14px]`}
        >
          Cancel
        </button>
        <button
          type="submit"
          form="delete-folder-form"
          disabled={folderBusy}
          className={`${DESTRUCTIVE_PILL} px-5 py-2.5 text-[14px]`}
        >
          <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{folderBusy ? 'Deleting…' : 'Delete Folder'}</span>
        </button>
      </div>
    }
  >
    <form id="delete-folder-form" onSubmit={onSubmit} className="flex flex-col gap-4">
      <p className="text-[15px] text-white/80 leading-[1.6]">
        Delete the empty folder <strong className="text-white font-bold">“{activeFolder.name}”</strong>? This action cannot be undone.
      </p>

      {folderError && (
        <p role="alert" className="text-[13.5px] font-medium text-red-400">
          {folderError}
        </p>
      )}

      <div className="pt-4 border-t border-white/[0.08] flex items-center gap-2.5 text-white/60 min-w-0">
        <Folder className="w-4 h-4 shrink-0 text-white/50" aria-hidden="true" />
        <span style={NUMERAL_STYLE} className="text-[13.5px] font-medium truncate">
          {currentFullPath}
        </span>
      </div>
    </form>
  </ModalShell>
);
