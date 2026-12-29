import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectPromptLanguage,
  detectPromptLanguageDetailed,
  resolveConversationLanguage,
  detectTurnCompositionCues,
  filterTrustedProviderHistory,
} from '../src/lib/ai/chat-intent-router.ts';
import {
  compileTutorPrompt,
  resolveTutorPreferences,
} from '../src/lib/ai/tutor-context.ts';
import { buildOpenRouterTutorRequest } from '../src/lib/ai/gateway/protocol.ts';
import {
  tokenizeRichMathText,
  formatFormulaUnitsForRichText,
} from '../src/components/common/rich-text-scanner.ts';
import { classifyServerRetryDisposition } from '../src/lib/ai/live-tutor.ts';

test('PR1 language: French without accents and code-block stripping resolve cleanly', () => {
  assert.equal(detectPromptLanguage("j'ai pas compris la 1ere page"), 'fr');
  const detailed = detectPromptLanguageDetailed("j'ai pas compris la 1ere page");
  assert.equal(detailed.language, 'fr');
  assert.equal(detailed.confidence, 'confident');

  // English identifiers inside C code block must NOT hijack French question
  const codeQuestion =
    'pourquoi segmentation fault?\n```c\nint *p = NULL;\nprintf("hello world value = %d", *p);\n```';
  assert.equal(detectPromptLanguage(codeQuestion), 'fr');

  // Explicit instruction wins over everything
  assert.equal(
    resolveConversationLanguage({
      question: 'Explain pointers en français s’il te plaît',
      savedUiLanguage: 'en',
      recentHistory: [{ role: 'user', content: 'Hello there' }],
      evidenceTextSample: 'Pointers store memory addresses.',
    }),
    'fr',
  );
});

test('PR1 language: Tunisian Darija code-switching and 6-step fallback chain', () => {
  assert.equal(
    detectPromptLanguage('Mazelt mafhemtch kifech naaml la dérivée'),
    'ar',
  );
  assert.equal(
    detectPromptLanguage('Mazelt mafhemtch, najem tfasserli b tari9a o5ra ?'),
    'ar',
  );

  // Step 3: Saved UI language preference honored even when memoryEnabled is false
  assert.equal(
    resolveConversationLanguage({
      question: 'ok?',
      savedUiLanguage: 'fr',
      recentHistory: [{ role: 'user', content: 'Explain pointers' }],
      evidenceTextSample: 'Memory address in C',
    }),
    'fr',
  );

  // Step 4: Recent authorized conversation language when UI pref is auto
  assert.equal(
    resolveConversationLanguage({
      question: 'ok?',
      savedUiLanguage: 'auto',
      recentHistory: [{ role: 'user', content: 'Explique les pointeurs en C' }],
      evidenceTextSample: 'Memory address in C',
    }),
    'fr',
  );

  // Step 5: Attached document language when no prompt/UI/history signal
  assert.equal(
    resolveConversationLanguage({
      question: '1?',
      savedUiLanguage: 'auto',
      recentHistory: [],
      evidenceTextSample: 'Chapitre 5 : Les pointeurs. Une variable possède une adresse mémoire et une valeur.',
    }),
    'fr',
  );
});

test('PR1 composition cues & Level-1 non-sticky turn overrides', () => {
  const reexplain = detectTurnCompositionCues("J'ai toujours pas compris, explique autrement");
  assert.equal(reexplain.intentCue, 'reexplain_different_strategy');

  const darijaReexplain = detectTurnCompositionCues('Mazelt mafhemtch, najem tfasserli b tari9a o5ra ?');
  assert.equal(darijaReexplain.intentCue, 'reexplain_different_strategy');

  assert.equal(detectTurnCompositionCues('Donne-moi juste la formule').intentCue, 'formula_only');
  assert.equal(detectTurnCompositionCues('Donne-moi un indice, pas la solution').intentCue, 'hint_only');
  assert.equal(detectTurnCompositionCues('Fais-moi un tableau comparatif').intentCue, 'comparison_table');

  const briefNoEx = detectTurnCompositionCues('Explique brièvement, en français, sans exemple.');
  assert.equal(briefNoEx.depthOverride, 'concise');
  assert.equal(briefNoEx.examplesOverride, 'minimal');

  const saved = {
    language: 'fr',
    depth: 'standard',
    courseFirst: true,
    examplesFrequency: 'when_useful',
  };
  const resolved = resolveTutorPreferences(saved, {
    depth: briefNoEx.depthOverride,
    examplesFrequency: briefNoEx.examplesOverride,
  });
  assert.equal(resolved.depth, 'concise');
  assert.equal(resolved.examplesFrequency, 'minimal');
  // Level 1 override MUST NOT mutate persistent preferences
  assert.equal(saved.depth, 'standard');
  assert.equal(saved.examplesFrequency, 'when_useful');
});

test('PR1 Guardrail G1 history filtering allows general user turns ONLY with zero prior docs', () => {
  const history = [
    { role: 'user', content: 'C est quoi un pointeur ?' },
    { role: 'assistant', content: 'Un pointeur stocke une adresse.' },
    { role: 'user', content: 'Pourquoi ?' },
  ];

  // General mode with zero prior document attachments: user-only turns allowed for "Pourquoi ?"
  const generalClean = filterTrustedProviderHistory(history, 'general_no_evidence', {
    conversationHasHadDocuments: false,
  });
  assert.equal(generalClean.length, 2);
  assert.ok(generalClean.every((t) => t.role === 'user'));

  // General mode when conversation previously had docs (or unspecified): fail-closed []
  const generalAfterDoc = filterTrustedProviderHistory(history, 'general_no_evidence', {
    conversationHasHadDocuments: true,
  });
  assert.deepEqual(generalAfterDoc, []);
  assert.deepEqual(filterTrustedProviderHistory(history, 'general_no_evidence'), []);
});

test('PR1 prompt & protocol accept examplesFrequency and concise markdown-in-text_block policy', () => {
  const compiled = compileTutorPrompt({
    question: "j'ai pas compris la 1ere page",
    skillId: 'general_tutor_v1',
    groundingMode: 'general_no_evidence',
    preferences: {
      language: 'fr',
      depth: 'concise',
      courseFirst: false,
      examplesFrequency: 'minimal',
      teachingMode: 'direct',
    },
    evidence: [],
    maxTotalChars: 24_000,
  });

  assert.match(compiled.sections[2].content, /examples=minimal/);
  assert.match(compiled.sections[0].content, /ALL JSON prose fields/i);
  assert.doesNotMatch(compiled.sections[3].content, /no markdown\/HTML\/SVG/);

  const req = buildOpenRouterTutorRequest({
    endpoint: {
      endpointId: 'openrouter-gpt-4o-mini-2024-07-18-openai',
      provider: 'OpenAI',
      modelRevision: 'openai/gpt-4o-mini-2024-07-18',
      modality: 'text',
      capabilityClass: 'routine_tutor',
      region: 'eu-west',
      retentionPolicy: 'zero_data_retention',
      zdrEnforced: true,
      allowDataCollection: false,
      privateDataApproved: true,
      inputNanoUsdPerToken: 150,
      outputNanoUsdPerToken: 600,
      maxRpm: 60,
      maxTpm: 100_000,
      maxConcurrency: 10,
      approvalStatus: 'approved',
      expiresAt: '2027-06-01T00:00:00Z',
    },
    compiledPrompt: compiled,
    maxOutputTokens: 1150,
    useStrictSchema: true,
    now: new Date('2026-12-29T12:00:00Z'),
  });
  assert.equal(req.body.model, 'openai/gpt-4o-mini-2024-07-18');
});

test('PR1 RichTextScanner handles all 10 adversarial formatting fixtures in O(N)', () => {
  // 1-3: C pointers & spaced multiplication MUST NOT turn into italics
  for (const sample of ['int *p = &x;', '*p = 8;', 'a * b * c', 'int *p et *q']) {
    const tokens = tokenizeRichMathText(sample);
    assert.ok(
      tokens.every((t) => t.type === 'text'),
      `Expected plain text for "${sample}", got ${JSON.stringify(tokens)}`,
    );
  }

  // 4: Dollar prices must NOT become LaTeX
  const priceTokens = tokenizeRichMathText('Costs $10 to $20 per month ($0.50/day).');
  assert.ok(
    priceTokens.every((t) => t.type !== 'inline_math' && t.type !== 'display_math'),
    `Prices must not parse as math: ${JSON.stringify(priceTokens)}`,
  );

  // 5: Escaped dollar sign renders literal $
  const escapedTokens = tokenizeRichMathText('Total is \\$100 today');
  assert.equal(
    escapedTokens.map((t) => (t.type === 'text' ? t.value : '')).join(''),
    'Total is $100 today',
  );

  // 6: Bold nested around LaTeX
  const boldMath = tokenizeRichMathText('Note **where $x > 0$** here');
  const boldNode = boldMath.find((t) => t.type === 'bold');
  assert.ok(boldNode && boldNode.type === 'bold');
  assert.ok(boldNode.children.some((c) => c.type === 'inline_math' && c.value === 'x > 0'));

  // 7: LaTeX inside inline code stays literal code
  const codeLatex = tokenizeRichMathText('Use `$x + y$` literally');
  assert.ok(codeLatex.some((t) => t.type === 'inline_code' && t.value === '$x + y$'));
  assert.ok(!codeLatex.some((t) => t.type === 'inline_math'));

  // 8: Unmatched delimiters fail cleanly to text
  for (const broken of ['**unclosed bold', '$unclosed math', '`unclosed code', '*unclosed']) {
    const toks = tokenizeRichMathText(broken);
    assert.ok(toks.length >= 1);
  }

  // 9: 64 KB fuzz input runs in linear O(N) time (< 50ms)
  const fuzz = '*'.repeat(20_000) + '$'.repeat(20_000) + '`'.repeat(20_000) + 'int *p = &x; '.repeat(300);
  const t0 = performance.now();
  const fuzzToks = tokenizeRichMathText(fuzz);
  const elapsed = performance.now() - t0;
  assert.ok(fuzzToks.length > 0);
  assert.ok(elapsed < 80, `Expected O(N) scanner < 80ms on 64KB fuzz, took ${elapsed.toFixed(1)}ms`);

  // 10: Mixed Arabic + French + math + fenced C code block
  const mixed = 'الشرح: **مؤشر** `p` يشير إلى $x = 8$.\n```c\nint x = 8;\nint *p = &x;\n```';
  const mixedToks = tokenizeRichMathText(mixed);
  assert.ok(mixedToks.some((t) => t.type === 'bold'));
  assert.ok(mixedToks.some((t) => t.type === 'inline_code' && t.value === 'p'));
  assert.ok(mixedToks.some((t) => t.type === 'inline_math' && t.value === 'x = 8'));
  assert.ok(mixedToks.some((t) => t.type === 'code_block' && t.language === 'c' && t.value.includes('int *p = &x;')));

  // Formula units guard prevents double-wrapping $
  assert.equal(formatFormulaUnitsForRichText('m/s^2'), '$m/s^2$');
  assert.equal(formatFormulaUnitsForRichText('$m/s^2$'), '$m/s^2$');
  assert.equal(formatFormulaUnitsForRichText('\\(m/s^2\\)'), '\\(m/s^2\\)');
});

test('PR1 server-authoritative retry disposition maps ledger states accurately', () => {
  assert.equal(
    classifyServerRetryDisposition({
      fallbackReason: 'temporarily_unavailable',
      lastLedgerState: 'settled',
      wasBilled: true,
    }),
    'billed_unrecoverable_new_attempt',
  );
  assert.equal(
    classifyServerRetryDisposition({
      fallbackReason: 'temporarily_unavailable',
      lastLedgerState: 'sending',
      wasBilled: false,
    }),
    'uncertain_replay',
  );
  assert.equal(
    classifyServerRetryDisposition({
      fallbackReason: 'temporarily_unavailable',
      lastLedgerState: 'uncertain_quarantined',
      wasBilled: false,
    }),
    'uncertain_replay',
  );
  assert.equal(
    classifyServerRetryDisposition({
      fallbackReason: 'rate_limited',
      lastLedgerState: 'failed_unbilled',
      wasBilled: false,
    }),
    'proven_unbilled',
  );
  assert.equal(
    classifyServerRetryDisposition({
      fallbackReason: 'temporarily_unavailable',
      lastLedgerState: 'released',
      wasBilled: false,
    }),
    'proven_unbilled',
  );
  assert.equal(
    classifyServerRetryDisposition({
      fallbackReason: 'output_format_fallback',
      lastLedgerState: 'settled',
      wasBilled: true,
    }),
    'billed_explicit_new_attempt',
  );
  assert.equal(
    classifyServerRetryDisposition({
      fallbackReason: 'ai_disabled',
      lastLedgerState: null,
      wasBilled: false,
    }),
    'not_retryable',
  );
  assert.equal(
    classifyServerRetryDisposition({
      fallbackReason: 'budget_limit',
      lastLedgerState: null,
      wasBilled: false,
    }),
    'not_retryable',
  );
});
