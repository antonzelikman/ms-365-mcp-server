import type { Rules, Term } from './data.js';
import type { Language } from './types.js';

export const normalise = (text: string) => text.normalize('NFC').replace(/\r\n?/g, '\n');

export const squash = (text: string) => normalise(text).replace(/\s+/g, ' ').trim();

export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Regex source for a listed word or phrase; a trailing * on a word matches any ending. */
export function wordSource(word: string): string {
  return word
    .normalize('NFC')
    .split(/\s+/)
    .map((part) =>
      part.endsWith('*') ? `${escapeRegExp(part.slice(0, -1))}\\p{L}*` : escapeRegExp(part)
    )
    .join('\\s+');
}

/** Never starts inside a word or after a hyphen, never ends inside a word. */
export function bounded(source: string): string {
  return `(?<![\\p{L}\\p{N}_-])(?:${source})(?![\\p{L}\\p{N}])`;
}

export const alternation = (words: string[]) =>
  [...words]
    .sort((a, b) => b.length - a.length)
    .map(wordSource)
    .join('|');

export function findWords(text: string, words: string[]): string[] {
  if (words.length === 0) return [];
  const pattern = new RegExp(bounded(alternation(words)), 'giu');
  return [...normalise(text).matchAll(pattern)].map((m) => m[0]);
}

/** The listed terms the text contains, judged for every language it is declared or written in. */
export function findTerms(text: string, terms: Term[], languages: Language[]): string[] {
  const subject = normalise(text);
  const found: string[] = [];
  for (const term of terms) {
    if (term.languages && !languages.some((l) => term.languages!.includes(l))) continue;
    if (term.exceptLanguages && languages.every((l) => term.exceptLanguages!.includes(l))) continue;
    const pattern = new RegExp(bounded(wordSource(term.term)), term.caseSensitive ? 'gu' : 'giu');
    const harmless = (term.unlessIn ?? []).flatMap((phrase) =>
      [...subject.matchAll(new RegExp(wordSource(phrase), 'giu'))].map(
        (m) => [m.index!, m.index! + m[0].length] as const
      )
    );
    for (const match of subject.matchAll(pattern)) {
      const at = match.index!;
      if (harmless.some(([from, to]) => at >= from && at < to)) continue;
      if (term.notAfter) {
        const before = subject.slice(0, at).match(/(\p{L}+)[^\p{L}]*$/u)?.[1];
        if (before && term.notAfter.includes(before.toLowerCase())) continue;
      }
      found.push(match[0]);
    }
  }
  return [...new Set(found)];
}

/** Keeps what the person wrote: no quoted history, legal footer or anything below their sign-off. */
export function ownText(text: string, rules: Rules): string {
  const kept: string[] = [];
  for (const line of normalise(text).split('\n')) {
    const trimmed = line.trim();
    if (/^>/.test(trimmed)) break;
    if (/^(-{3,}|_{5,})/.test(trimmed)) break;
    if (/^(från|fra|from|lähettäjä)\s*:/i.test(trimmed)) break;
    const lower = trimmed.toLowerCase();
    if (rules.disclaimerStarts.some((start) => lower.startsWith(start))) break;
    kept.push(line);
    if (rules.signOffStarts.some((start) => lower.startsWith(start))) break;
  }
  return kept.join('\n').trim();
}

const asLines = (text: string) =>
  normalise(text)
    .toLowerCase()
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*[-•*·]\s+/, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean);

/**
 * Whether every line of `segment` stands in `text` as a line or sentence of its own, not merely as
 * part of a sentence that may say the opposite.
 */
export function containsBlock(text: string, segment: string): boolean {
  const haystack = asLines(text).join('\n');
  return asLines(segment).every((line) => {
    const after = /[.!?:]$/.test(line) ? '(?=\\s|$)' : '(?=$|\\n|[.!?](?:\\s|$))';
    return new RegExp(`(?:^|\\n|[.!?:] )${escapeRegExp(line)}${after}`).test(haystack);
  });
}

/** The last question the customer asked, or the opening of what they wrote. */
export function customerQuestion(text: string): string {
  const flat = squash(text);
  const questions = flat.match(/[^.!?]*\?/g);
  const picked = questions ? questions[questions.length - 1] : flat;
  const clean = picked.replace(/^\s*(hej|hei|hello|hi|dear)\b[^,]{0,40},\s*/i, '').trim();
  return clean.length > 300 ? `${clean.slice(0, 297)}...` : clean;
}
