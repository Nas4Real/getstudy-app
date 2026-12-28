import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    rules: {
      // Disallow dangerouslySetInnerHTML across app code; LatexMathEngine.tsx
      // is the sole audited KaTeX sink (see THREAT-MODEL.md).
      'react/no-danger': 'error',
    },
  },
  {
    files: ['src/components/common/LatexMathEngine.tsx'],
    rules: {
      'react/no-danger': 'off',
    },
  },
  globalIgnores([
    '.next/**',
    'out/**',
    'build/**',
    'next-env.d.ts',
    'node_modules/**',
    'supabase/**',
    'scripts/**',
    'playwright-report/**',
    'test-results/**',
    'src/app/.well-known/workflow/**',
  ]),
]);

export default eslintConfig;
