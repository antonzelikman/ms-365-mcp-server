/**
 * Finds promises about time in outgoing text. A time of day is never allowed; a commitment to a day
 * is allowed only with a dated promise that a person owns (see lint.ts).
 *
 * Naming a coming day is itself read as a commitment: only a sentence about the past, a request to
 * the customer or standing terms (payment, claims) is let through.
 */
import type { Rules } from './data.js';
import { alternation, bounded, findWords, normalise, wordSource } from './text.js';

export interface Commitments {
  timeOfDay: string[];
  day: string[];
  /** The nearest day the commitments name, counted in days from today. */
  within?: number;
}

const HOURS = '(?:hours?|hrs?|timmar|timme|timer|time|tim)(?!\\p{L})';
const AMOUNT = '(?:\\d+|a few|a couple of|några|noen|nogle|ett par|et par)';

const CLOCK_PATTERNS = [
  /(?<!\p{L})(?:kl\.?|klockan|klokken|klokka|klo|kello)\s*\d{1,2}(?:[.:]\d{2})?/giu,
  // Office hours written bare; 1:10 or 1:50 000 is a mixing ratio.
  /(?<![\d:])(?:0?[7-9]|1\d|2[0-3]):[0-5]\d(?![\d:])(?! ?\d{3})/g,
  /(?<!\p{L})(?:at|från|fra|till|til)\s+\d{1,2}:[0-5]\d(?! ?\d)/giu,
  /(?<![\d.,]|(?:eur|sek|nok|dkk|€) ?)(?:0?[7-9]|1\d|2[0-3])\.(?:00|15|30|45)(?!\d|[.,]\d)(?!\s*(?:eur|sek|nok|dkk|usd|€|kr|ml|mm|cm|mg|kg|g|l|%)(?!\p{L}))/giu,
  /(?<![\p{L}\d])\d{1,2}(?:[.:]\d{2})?\s?(?:a\.m\.|p\.m\.|am(?!\p{L})|pm(?!\p{L})|o'clock)/giu,
  /(?<!\p{L})(?:noon|midday|lunchtime|end of (?:the )?(?:business )?day|close of business|EOD|COB)(?!\p{L})/giu,
  /(?<!\p{L})(?:before|före|innan|før|inden|ennen)\s+(?:[01]?\d|2[0-4])(?=\s*(?:[,!?)]|\.(?!\s*\p{Ll}|\d)|$))/giu,
  /(?<!\p{L})(?:between|mellan|mellom|mellem)\s+(?:[01]?\d|2[0-4])\s*(?:and|och|og|-|–)\s*(?:[01]?\d|2[0-4])(?=\s*(?:[.,!?)]|$))/giu,
  new RegExp(
    `(?<!\\p{L})(?:within|inom|innen|inden(?: for)?)\\s+(?:the\\s+(?:next\\s+)?)?${AMOUNT}\\s*${HOURS}`,
    'giu'
  ),
  /(?:\d+|parin|muutaman)\s*tunnin\s+(?:kuluessa|sisällä|päästä)/giu,
];

/** "in two hours" is about us only in a sentence where we are doing something. */
const HOURS_FROM_NOW = new RegExp(
  `(?<!\\p{L})(?:in|om|i løpet av)\\s+(?:the\\s+(?:next\\s+)?)?${AMOUNT}\\s*${HOURS}`,
  'giu'
);

function sources(rules: Rules) {
  const c = rules.commitment;
  const months = alternation(c.months);
  /** Naming one of these is a commitment on its own. */
  const coming = [
    alternation(c.tomorrow),
    alternation(c.dayAfterTomorrow),
    alternation(c.weekdays.flat()),
    alternation(c.weekPhrases),
  ];
  /** These need our doing or a deadline around them: a date is often just a fact. */
  const dated = [
    alternation(c.today),
    `(?:${alternation(c.weekNumberWords)})\\s*\\d{1,2}`,
    `\\d{4}-\\d{2}-\\d{2}`,
    `\\d{1,2}\\s*(?:\\.|:e|st|nd|rd|th)?\\s*(?:of\\s+)?(?:${months})\\p{L}*`,
    `(?:${months})\\s+\\d{1,2}`,
    `\\d{1,2}(?:st|nd|rd|th)(?!\\p{L})`,
    `(?:0?[1-9]|[12]\\d|3[01])/(?:0?[1-9]|1[0-2])(?:/\\d{2,4})?(?![\\d/])`,
    `[0-3]?\\d\\.(?:1[0-2]|0?[1-9])\\.(?:\\d{2,4})?`,
    `(?:\\d+(?:\\s*[-–]\\s*\\d+)?|${alternation(c.vagueAmounts)})\\s*(?:${alternation(c.periodNouns)})`,
  ];
  return { coming: coming.join('|'), dated: dated.join('|') };
}

const HELD_DOT = '․';

/** Splits into sentences without breaking "kl. 12" or "2. desember" apart. */
function sentences(text: string, rules: Rules): string[] {
  const months = alternation(rules.commitment.months);
  const held = normalise(text)
    .replace(/(?<!\p{L})(kl|v|d)\.(?=\s*\d)/giu, `$1${HELD_DOT}`)
    .replace(new RegExp(`(\\d)\\.(?=\\s*(?:${months}))`, 'giu'), `$1${HELD_DOT}`);
  return held
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => s.trim() !== '')
    .map((s) => s.split(HELD_DOT).join('.'));
}

/** Days from `today` (YYYY-MM-DD) to the nearest day the sentence names, if it names one. */
function nearestNamed(sentence: string, today: string, rules: Rules): number | undefined {
  const c = rules.commitment;
  const names = (list: string[]) => findWords(sentence, list).length > 0;
  const mondayFirst = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const found = [
    names(c.today) ? 0 : undefined,
    names(c.tomorrow) ? 1 : undefined,
    names(c.dayAfterTomorrow) ? 2 : undefined,
    ...c.weekdays.map((day, i) => (names(day) ? (i - mondayFirst + 7) % 7 || 7 : undefined)),
  ].filter((n): n is number => n !== undefined);
  return found.length > 0 ? Math.min(...found) : undefined;
}

export function findCommitments(text: string, rules: Rules, today: string): Commitments {
  const c = rules.commitment;
  const { coming, dated } = sources(rules);
  const deadline = new RegExp(
    `(?<!\\p{L})(?:${alternation(c.deadlineBefore)})\\s+(?:(?:den|the|på|d)\\s+)?(?:${coming}|${dated})(?!\\p{N})`,
    'giu'
  );
  const origin = new RegExp(
    `(?<!\\p{L})(?:${alternation(c.sourcePrepositions)})\\s+(?:(?:den|the|d)\\s+)?$`,
    'iu'
  );
  const request = new RegExp(
    `^\\W*(?:${c.requestStarts.map(wordSource).join('|')})(?!\\p{L})`,
    'iu'
  );
  const soFar = new RegExp(alternation(c.soFar), 'giu');

  const timeOfDay: string[] = [];
  const day: string[] = [];
  const named: number[] = [];

  for (const sentence of sentences(text, rules)) {
    const names = (source: string) =>
      [...sentence.matchAll(new RegExp(bounded(source), 'giu'))].some(
        (m) => !origin.test(sentence.slice(0, m.index))
      );
    const verbs = findWords(sentence, c.verbs).length > 0;
    const future =
      findWords(sentence, c.futureWords).length > 0 || /\p{L}['’]ll(?!\p{L})/u.test(sentence);
    const past = !future && findWords(sentence, c.pastWords).length > 0;

    for (const pattern of CLOCK_PATTERNS) {
      timeOfDay.push(...[...sentence.matchAll(pattern)].map((m) => m[0]));
    }
    if (verbs || future) {
      timeOfDay.push(...[...sentence.matchAll(HOURS_FROM_NOW)].map((m) => m[0]));
    }
    if (past) continue;
    timeOfDay.push(...findWords(sentence, c.partsOfDay));

    // Asking the customer for something, or stating terms, is not our promise.
    if (!verbs && (request.test(sentence) || findWords(sentence, c.termsWords).length > 0))
      continue;

    const open = sentence.replace(soFar, ' ');
    const committed =
      [...open.matchAll(deadline)].length > 0 ||
      findWords(open, c.deadlineAfter).length > 0 ||
      names(coming) ||
      ((verbs || future) && names(dated));
    if (!committed) continue;
    day.push(sentence.trim());
    const nearest = nearestNamed(sentence, today, rules);
    if (nearest !== undefined) named.push(nearest);
  }

  return {
    timeOfDay: [...new Set(timeOfDay)],
    day: [...new Set(day)],
    within: named.length > 0 ? Math.min(...named) : undefined,
  };
}
