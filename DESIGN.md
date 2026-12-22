# GetStudy Design System

This document defines the canonical UI architecture, visual tokens, typography, motion rules, and component primitives for the GetStudy student workspace and public landing surfaces.

## 1. Aesthetic Principles

- **Obsidian Minimalism:** Pure black (`#000000`) frames and deep obsidian (`#050507`) content surfaces separated by crisp 1px hairlines (`rgba(255,255,255,0.08)`–`0.14`).
- **Objective Hierarchy:** Restraint over decoration. Every badge, pill, and accent carries semantic meaning rather than ornamental chrome.
- **No AI Slop:** No gratuitous gradients, glowing SaaS glassmorphism over busy content, floating emoji badges, or redundant helper labels.

## 2. Surfaces & Semantic Color Tokens

Defined in `src/app/globals.css`, `tailwind.config.js`, and `src/components/common/uiTokens.ts`:

| Role | Token / Value | Usage |
|---|---|---|
| Frame / Canvas | `--surface-frame` / `#000000` | App shell, modal header/footer bands, inset inputs, dropdown menus |
| Primary Surface | `--surface-obsidian` / `#050507` | Cards, panels, modal bodies, table containers |
| Primary Border | `--border-hairline` / `white/[0.14]` | Outer card/modal frames, interactive controls |
| Subtle Divider | `--border-subtle` / `white/[0.08]` | Row dividers, inner section separators |
| Primary Action | `PRIMARY_PILL` (`bg-white text-black`) | Confirm, Save, Add, Submit CTAs |
| Secondary Action | `SECONDARY_PILL` (`bg-white/[0.04] border-white/[0.14] text-white/85`) | Cancel, neutral actions |
| Destructive Action | `DESTRUCTIVE_PILL` (`bg-red-500/15 border-red-500/35 text-red-400`) | Delete Task, Delete Folder, irreversible confirmations |
| Focus Ring | `FOCUS_RING` (`focus-visible:ring-2 focus-visible:ring-white/45`) | Keyboard focus indicator across buttons, radios, switches, tabs |
| Brand Highlight | `#facc15` | Mastered states, brand emblem, editorial serif emphasis |
| Status Accents | `emerald-400` (Indexed/Ready), `sky-400` (Indexing), `amber-400` (Queued/Medium), `red-400` (Due Today/Overdue/Failed) | Status indicators only |

## 3. Typography (Pinned Brand Stack)

All three brand fonts are self-hosted via `next/font/google` in `src/app/layout.tsx` (zero external Google Fonts requests):

- **UI Sans (`--font-jakarta` / `font-jakarta`):** `Plus Jakarta Sans` — headings, body copy, labels, navigation.
- **Tabular Numerals (`--font-space` / `NUMERAL_STYLE`):** `Space Grotesk` — dates, times, coefficients, counters, progress ratios (`tabular-nums`).
- **Editorial Accent (`--font-instrument` / `font-serif`):** `Instrument Serif` (italic) — selective landing and onboarding display emphasis.

## 4. Canonical UI Primitives

- **`Dialog` (`src/components/common/Dialog.tsx`):** Native `<dialog>` portal with focus trap, IME-safe `Escape` handling, and opener focus restoration.
- **`ModalShell` (`src/components/common/ModalShell.tsx`):** Standard 3-band obsidian modal (`#000000` framed header + `#050507` body + `#000000` framed footer) backed by `Dialog`.
- **`uiTokens.ts` (`src/components/common/uiTokens.ts`):** Single source of truth for `FOCUS_RING`, `PRIMARY_PILL`, `SECONDARY_PILL`, `DESTRUCTIVE_PILL`, `CLOSE_ICON_BUTTON`, `SANS_STYLE`, and `NUMERAL_STYLE`. Never duplicate local `LANDING_SANS_STYLE` or `FOCUS_RING` constants in components.
- **`DatePickerPopover` & `SubjectPickerPopover` (`src/components/modals/`):** Shared obsidian pickers for creation/edit modals.

## 5. Iconography

- Use `lucide-react` exclusively across `src/`.
- Decorative icons must carry `aria-hidden="true"`.
- Legacy `<iconify-icon>` web components are retired and enforced as zero-occurrence by `scripts/test-workspace-layout.mjs`.

## 6. Motion & Accessibility

- **Keyboard Focus:** `input`, `textarea`, and `select` elements suppress bare mouse outlines (`:focus:not(:focus-visible)`) while preserving visible keyboard `:focus-visible` outlines (`2px solid rgba(255,255,255,0.45)`).
- **Reduced Motion:** All Framer Motion trees wrap with `<MotionConfig reducedMotion="user">` and `<LazyMotion features={domAnimation | domMax} strict>` using `m.*` elements. Global CSS disables animations under `@media (prefers-reduced-motion: reduce)`.
- **Touch & Mobile Navigation:** Interactive controls maintain `44px` minimum touch targets. The mobile bottom navigation bar is capped at **5 primary tabs** (`Overview`, `Calendar`, `Tasks`, `Docs`, `AI`) at `11.5px+` legibility, with `Subjects` and `Flashcards` accessible from the mobile drawer.

## 7. Frontend Performance Guardrails

- **Client Dates:** Use native `Intl.DateTimeFormat` with bounded caching (`src/lib/workspace/dates.ts`). Do not import `@js-temporal/polyfill` in client bundles.
- **Server Preloading:** Workspace routes (`dashboard`, `calendar`, `tasks`) preload `initialData` in RSCs via request-cached `getWorkspaceBootstrap()` (`src/lib/workspace/requireWorkspaceUser.ts`), seeded into account-isolated `workspaceCache`.
- **Code Splitting:** Modals and heavy viewers (`KaTeX`, `AlulaAuthModal`) are dynamically imported; `@sentry/nextjs` initializes via dynamic `import()` only when configured.
- **Runtime Discipline:** No unbounded `requestAnimationFrame` loops when idle; background polling uses visibility-aware exponential backoff.
