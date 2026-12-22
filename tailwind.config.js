/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ["class"],
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--font-jakarta)', '"Plus Jakarta Sans"', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        body: ['var(--font-jakarta)', '"Plus Jakarta Sans"', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['var(--font-jakarta)', '"Plus Jakarta Sans"', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace'],
        jakarta: ['var(--font-jakarta)', '"Plus Jakarta Sans"', 'sans-serif'],
        space: ['var(--font-space)', '"Space Grotesk"', 'var(--font-jakarta)', 'sans-serif'],
        serif: ['var(--font-instrument)', '"Instrument Serif"', 'Georgia', 'serif'],
        instrument: ['var(--font-instrument)', '"Instrument Serif"', 'Georgia', 'serif'],
      },
      colors: {
        bg: "hsl(var(--bg))",
        surface: "hsl(var(--surface))",
        "text-primary": "hsl(var(--text))",
        muted: "hsl(var(--muted))",
        stroke: "hsl(var(--stroke))",
        baseBlack: 'rgb(var(--color-base) / <alpha-value>)',
        panel: 'rgb(var(--color-panel) / <alpha-value>)',
        cardBg: 'rgb(var(--color-card) / <alpha-value>)',
        cardHover: 'rgb(var(--color-hover) / <alpha-value>)',
        borderBase: 'rgb(var(--color-border-base) / <alpha-value>)',
        borderPanel: 'rgb(var(--color-border-panel) / <alpha-value>)',
        textMuted: 'rgb(var(--color-text-muted) / <alpha-value>)',
        textSubtle: 'rgb(var(--color-text-subtle) / <alpha-value>)',
        obsidian: 'var(--surface-obsidian)',
        frame: 'var(--surface-frame)',
        algebre: '#ec4899',
        analyse: '#06b6d4',
        physique: '#10b981',
        mecanique: '#3b82f6',
        methodologie: '#f59e0b',
        langues: '#eab308',
      }
    }
  },
  plugins: [],
}
