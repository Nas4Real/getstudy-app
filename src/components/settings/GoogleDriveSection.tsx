import React from 'react';

export const GoogleDriveIcon: React.FC<{ className?: string }> = ({ className = 'w-6 h-6' }) => (
  <svg className={className} viewBox="0 0 87.3 78" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <path d="M6.6 66.85L10.45 73.5C11.25 74.9 12.4 76 13.75 76.8L27.5 53H0C0 54.55 0.4 56.1 1.2 57.5L6.6 66.85Z" fill="#0066DA" />
    <path d="M43.65 25L29.9 1.2C28.55 2 27.4 3.1 26.6 4.5L1.2 48.5C0.4 49.9 0 51.45 0 53H27.5L43.65 25Z" fill="#00AC47" />
    <path d="M73.55 76.8C74.9 76 76.05 74.9 76.85 73.5L86.1 57.5C86.9 56.1 87.3 54.55 87.3 53H59.8L73.55 76.8Z" fill="#EA4335" />
    <path d="M43.65 25L57.4 1.2C56.05 0.4 54.5 0 52.9 0H34.4C32.8 0 31.25 0.45 29.9 1.2L43.65 25Z" fill="#00832D" />
    <path d="M59.8 53H27.5L13.75 76.8C15.1 77.6 16.65 78 18.25 78H69.05C70.65 78 72.2 77.55 73.55 76.8L59.8 53Z" fill="#2684FC" />
    <path d="M73.55 25.5L60.85 3.5C60.05 2.1 58.9 1 57.4 0.2L43.65 25L59.8 53H87.3C87.3 51.45 86.9 49.9 86.1 48.5L73.55 25.5Z" fill="#FFBA00" />
  </svg>
);

export interface GoogleDriveSectionProps {
  onShowToast?: (msg: string) => void;
  initialConnected?: boolean;
  connectionAvailable?: boolean;
}

export const GoogleDriveSection: React.FC<GoogleDriveSectionProps> = () => {
  return (
    <section aria-label="Cloud Storage">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-[13px] font-bold text-zinc-400 uppercase tracking-wider">
          Cloud Storage
        </h2>
        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider bg-white/[0.05] text-zinc-300 border border-white/[0.12]">
          Coming soon
        </span>
      </div>

      <div className="rounded-2xl border border-borderPanel bg-[#0c0c0e] shadow-sm overflow-hidden opacity-85">
        <div className="p-4 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
          <div className="flex items-start gap-4">
            <div className="p-3 rounded-2xl bg-[#141418] border border-borderPanel flex items-center justify-center shrink-0 shadow-inner opacity-75">
              <GoogleDriveIcon className="w-8 h-8" />
            </div>
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <h3 className="text-base font-bold text-white tracking-tight">Google Drive Sync</h3>
              </div>
              <p className="text-[13px] text-zinc-400 mt-1">
                Your documents are stored securely in GetStudy. Automatic Google Drive backup is coming soon.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0 self-start sm:self-center w-full sm:w-auto justify-end">
            <button
              type="button"
              disabled
              aria-disabled="true"
              title="Google Drive integration is coming soon"
              className="w-full sm:w-auto justify-center px-5 py-2.5 bg-white/[0.05] border border-white/[0.12] text-zinc-400 rounded-xl text-[13px] font-bold flex items-center gap-2 cursor-not-allowed opacity-70"
            >
              <GoogleDriveIcon className="w-4 h-4 opacity-70" />
              <span>Connect Google Drive</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
};
