/** Tells sv, no, da, fi and en apart by counting the marker words listed in data/rules.json. */
import type { Rules } from './data.js';
import { normalise } from './text.js';
import { LANGUAGES, type Language } from './types.js';

export function scoreLanguages(text: string, rules: Rules): Record<Language, number> {
  const words =
    normalise(text)
      .toLowerCase()
      .match(/\p{L}+/gu) ?? [];
  const scores = {} as Record<Language, number>;
  for (const language of LANGUAGES) {
    const strong = new Set(rules.languageMarkers[language].strong);
    const weak = new Set(rules.languageMarkers[language].weak);
    scores[language] = words.reduce((sum, w) => sum + (strong.has(w) ? 2 : weak.has(w) ? 1 : 0), 0);
  }
  return scores;
}

/**
 * The language the text is clearly written in, when it is clearly not `declared`.
 * Returns undefined when the declared language fits or the text is too thin to judge.
 */
export function otherLanguage(
  text: string,
  declared: Language,
  rules: Rules
): Language | undefined {
  const scores = scoreLanguages(text, rules);
  const [best] = [...LANGUAGES].sort((a, b) => scores[b] - scores[a]);
  if (best === declared) return undefined;
  const clear =
    scores[best] >= 6 &&
    scores[best] - scores[declared] >= 4 &&
    scores[best] >= 1.5 * scores[declared];
  return clear ? best : undefined;
}
