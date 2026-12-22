export type AdminProposalId = '1' | '2' | '3';
export type AdminUxCode = 'A' | 'B' | 'C';
export type AdminVariantKey = `${AdminProposalId}${AdminUxCode}`;

export type AdminSurfaceMode = 'editorial' | 'split' | 'framed';
export type AdminShellMode = 'sidebar_7' | 'topnav_2tier' | 'sidebar_grouped_9' | 'topnav_1row_5';

export interface AdminVariantSpec {
  readonly key: AdminVariantKey;
  readonly proposal: AdminProposalId;
  readonly ux: AdminUxCode;
  readonly shortLabel: string;
  readonly title: string;
  readonly summary: string;
  readonly shellMode: AdminShellMode;
  readonly surfaceMode: AdminSurfaceMode;
  readonly legacyVariant: 'editorial' | 'split' | 'topnav';
}

export const ADMIN_PROPOSALS: readonly {
  readonly id: AdminProposalId;
  readonly label: string;
  readonly badge: string;
}[] = [
  { id: '1', label: '1 · Balanced 7-Hub', badge: '7 Hubs' },
  { id: '2', label: '2 · Grouped 9-Page', badge: '4 Groups · 9 Pages' },
  { id: '3', label: '3 · 5-Hub Speed', badge: '5 Hubs' },
];

export const ADMIN_VARIANT_SPECS: Readonly<Record<AdminVariantKey, AdminVariantSpec>> = {
  '1A': {
    key: '1A',
    proposal: '1',
    ux: 'A',
    shortLabel: 'A · Editorial + Drawer',
    title: '1A · Balanced 7-Hub · Editorial Blocks + Keyboard Drawer',
    summary: 'Collapsible labeled sidebar, clean full-width tables, and ↑/↓ slide-over drawer.',
    shellMode: 'sidebar_7',
    surfaceMode: 'editorial',
    legacyVariant: 'editorial',
  },
  '1B': {
    key: '1B',
    proposal: '1',
    ux: 'B',
    shortLabel: 'B · Adaptive Split',
    title: '1B · Balanced 7-Hub · Adaptive Split Workbench',
    summary: 'Labeled sidebar + 2-pane live inspector on rapid-edit pages, full-width on wide matrices.',
    shellMode: 'sidebar_7',
    surfaceMode: 'split',
    legacyVariant: 'split',
  },
  '1C': {
    key: '1C',
    proposal: '1',
    ux: 'C',
    shortLabel: 'C · 2-Tier Top-Nav',
    title: '1C · Balanced 7-Hub · Vercel 2-Tier Top-Nav + Framed Blocks',
    summary: 'Zero sidebar, clean 2-row top header (zero wrap at 1280px), structured #050507 blocks.',
    shellMode: 'topnav_2tier',
    surfaceMode: 'framed',
    legacyVariant: 'topnav',
  },
  '2A': {
    key: '2A',
    proposal: '2',
    ux: 'A',
    shortLabel: 'A · Linear Stream',
    title: '2A · Grouped 9-Page · Linear Tables + Keyboard Drawer',
    summary: '4-group sidebar with 1-click flat pages, full-width tables, and ↑/↓ slide-over drawer.',
    shellMode: 'sidebar_grouped_9',
    surfaceMode: 'editorial',
    legacyVariant: 'editorial',
  },
  '2B': {
    key: '2B',
    proposal: '2',
    ux: 'B',
    shortLabel: 'B · Split Workbench',
    title: '2B · Grouped 9-Page · Adaptive Split Workbench',
    summary: '4-group sidebar with inline 2-pane editing on Users, AI Studio, Traces, and Workers.',
    shellMode: 'sidebar_grouped_9',
    surfaceMode: 'split',
    legacyVariant: 'split',
  },
  '2C': {
    key: '2C',
    proposal: '2',
    ux: 'C',
    shortLabel: 'C · Executive Bento',
    title: '2C · Grouped 9-Page · Executive Bento + Framed Tables',
    summary: '4-group sidebar with framed #050507 metric blocks, stage pulse cards, and framed tables.',
    shellMode: 'sidebar_grouped_9',
    surfaceMode: 'framed',
    legacyVariant: 'topnav',
  },
  '3A': {
    key: '3A',
    proposal: '3',
    ux: 'A',
    shortLabel: 'A · Top-Nav Editorial',
    title: '3A · 5-Hub Speed · Single-Row Top-Nav + Keyboard Drawer',
    summary: 'Zero sidebar, single-row 5-hub bar (fits 1280px), full-width tables, and ↑/↓ drawer.',
    shellMode: 'topnav_1row_5',
    surfaceMode: 'editorial',
    legacyVariant: 'editorial',
  },
  '3B': {
    key: '3B',
    proposal: '3',
    ux: 'B',
    shortLabel: 'B · Wide Split',
    title: '3B · 5-Hub Speed · Single-Row Top-Nav + Wide Adaptive Split',
    summary: 'Zero sidebar gives full 1440px width to 2-pane live editing with zero cramped columns.',
    shellMode: 'topnav_1row_5',
    surfaceMode: 'split',
    legacyVariant: 'split',
  },
  '3C': {
    key: '3C',
    proposal: '3',
    ux: 'C',
    shortLabel: 'C · Command Framed',
    title: '3C · 5-Hub Speed · Command-First Top-Nav + Framed Blocks',
    summary: 'Single-row 5-hub top bar, prominent ⌘K command actions, and framed #050507 blocks.',
    shellMode: 'topnav_1row_5',
    surfaceMode: 'framed',
    legacyVariant: 'topnav',
  },
};

export function getVariantSpec(proposal: AdminProposalId, ux: AdminUxCode): AdminVariantSpec {
  return ADMIN_VARIANT_SPECS[`${proposal}${ux}`];
}
