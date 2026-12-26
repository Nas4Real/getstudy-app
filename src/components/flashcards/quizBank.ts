import type { FlashcardItem } from '../../types';

export interface QuizOption {
  id: string;
  label: string;
  isCorrect: boolean;
  explanation: string;
}

export interface QuizQuestionData {
  prompt: string;
  hints: [string, string, string];
  options: [QuizOption, QuizOption, QuizOption];
}


const DELIMITED_MATH_RE = /\$|\\\(|\\\[/;

export function formatFormulaAsMath(formula: string | undefined, display = false): string | undefined {
  const trimmed = formula?.trim();
  if (!trimmed) return undefined;
  if (DELIMITED_MATH_RE.test(trimmed)) return trimmed;
  return display ? `$$${trimmed}$$` : `$${trimmed}$`;
}

// Only use actual answers. Small decks use self-assessment so no distractors are invented.
export function getQuizForCard(card: FlashcardItem, cards: FlashcardItem[]): QuizQuestionData {
  const alternatives = [...new Set(cards.map(item => item.back))].filter(answer => answer !== card.back);
  const displayFormula = formatFormulaAsMath(card.formula, true);
  const inlineFormula = formatFormulaAsMath(card.formula, false);
  const answer = [card.back, displayFormula].filter(Boolean).join('\n');
  const hints: QuizQuestionData['hints'] = [
    card.tags?.join(' · ') || card.subject,
    'Starts with ' + card.back.slice(0, 1) + '…',
    inlineFormula || card.back.slice(0, Math.ceil(card.back.length / 3)) + '…',
  ];
  if (alternatives.length < 2) return {
    prompt: card.front, hints,
    options: [
      { id: 'recall', label: 'I remember the answer', isCorrect: true, explanation: answer },
      { id: 'partial', label: 'I needed a hint', isCorrect: false, explanation: 'Review this card again.' },
      { id: 'again', label: 'Show me the answer', isCorrect: false, explanation: 'Keep this card due for review.' },
    ],
  };
  const options: QuizQuestionData['options'] = [
    { id: 'answer', label: card.back, isCorrect: true, explanation: displayFormula || 'This matches your saved answer.' },
    { id: 'other', label: alternatives[0], isCorrect: false, explanation: 'This answer belongs to a different card.' },
    { id: 'another', label: alternatives[1], isCorrect: false, explanation: 'This answer belongs to a different card.' },
  ];
  const index = card.id.charCodeAt(0) % 3;
  [options[0], options[index]] = [options[index], options[0]];
  return { prompt: card.front, hints, options };
}
