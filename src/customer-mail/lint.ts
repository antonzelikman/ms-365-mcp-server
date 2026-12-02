/** The rules a customer mail has to pass. Any ERROR finding stops the send. */
import { findCommitments } from './commitments.js';
import type { Rules } from './data.js';
import { otherLanguage } from './language.js';
import {
  containsBlock,
  customerQuestion,
  escapeRegExp,
  findTerms,
  findWords,
  ownText,
} from './text.js';
import type {
  Conversation,
  Finding,
  Kind,
  Language,
  Needs,
  PromiseInput,
  ResolvedParts,
} from './types.js';

export interface LintArgs {
  kind: Kind;
  language: Language;
  subject: string;
  parts: ResolvedParts;
  newFact: boolean;
  newFactNote: string;
  promise: PromiseInput | undefined;
  conversation: Conversation;
  now: Date;
  rules: Rules;
}

export type LintVerdict = 'OK' | 'REWRITE' | 'ESCALATE' | 'ALREADY_SENT';

const DAY_MS = 24 * 3_600_000;

const daysAfter = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

const HTML_TAG =
  /<\/?(?:a|b|i|u|p|br|div|span|table|tr|td|th|ul|ol|li|strong|em|img|html|body|head|style|script|font|h[1-6])(?=[\s/>])[^>]*>/i;
const PLACEHOLDER =
  /SIGNATURE_?PLACEHOLDER|\{\{[^{}]*\}\}|\[(?:signatur|signature|namn|navn|name|datum|dato|date|tracking|spårning)\]/i;
const DEPARTMENTS = 'kundservice|kundeservice|asiakaspalvelu|customer service|customer operations';

/** A line that signs off with the company's own name, which the appended signature already does. */
function signsOff(text: string, names: string[]): boolean {
  if (names.length === 0) return false;
  return new RegExp(
    `^\\s*(?:${names.map(escapeRegExp).join('|')})(?:[ ,·–-]+(?:${DEPARTMENTS}))?\\s*$`,
    'imu'
  ).test(text);
}

export function todayInStockholm(now: Date): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(now);
}

function promiseProblems(promise: PromiseInput, now: Date, rules: Rules): string[] {
  const problems: string[] = [];
  if (!promise.what.trim()) problems.push('what is empty');

  const date = promise.due_date;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : undefined;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    problems.push('due_date must be a real date as YYYY-MM-DD, never a time of day');
  } else if (date < todayInStockholm(now)) {
    problems.push('due_date is in the past');
  }

  const owner = promise.owner.trim();
  const words = owner.toLowerCase().match(/\p{L}+/gu) ?? [];
  const named =
    owner.length >= 2 &&
    !/[@\d]/.test(owner) &&
    words.length > 0 &&
    !words.some((word) => rules.notAPersonAsOwner.includes(word));
  if (!named) problems.push('owner must be a named person');
  return problems;
}

export function lintCustomerMail(args: LintArgs): Finding[] {
  const { parts, rules, language, conversation, now, kind } = args;
  const findings: Finding[] = [];
  const add = (code: string, needs: Needs, message: string, extra: Partial<Finding> = {}) =>
    findings.push({ code, severity: 'ERROR', needs, message, ...extra });

  const body: Array<[string, string]> = [
    ['greeting', parts.greeting],
    ['answer', parts.answer],
    ...parts.facts.map((fact, i): [string, string] => [`facts[${i}]`, fact]),
    ['next_step', parts.next_step],
    ['closing', parts.closing],
  ];
  const fields: Array<[string, string]> = [['subject', args.subject], ...body];

  const today = todayInStockholm(now);
  const apologiesIn = (text: string) =>
    findWords(text, rules.apologyWords).filter(
      (word) => !rules.apologyExceptions.includes(word.toLowerCase())
    );
  const ours = [parts.answer, ...parts.facts, parts.next_step].filter(Boolean);

  // The declared language must not be a way round the word lists.
  const written = otherLanguage(ours.join('\n'), language, rules);
  const languages = written ? [language, written] : [language];
  if (written) {
    add(
      'LANGUAGE_MISMATCH',
      'rewrite',
      `The text is written in ${written}, but language says ${language}.`,
      { field: 'text', evidence: written }
    );
  }

  let promiseOk = false;
  let namedWithin: number | undefined;
  if (args.promise) {
    const problems = promiseProblems(args.promise, now, rules);
    promiseOk = problems.length === 0;
    if (!promiseOk)
      add(
        'PROMISE_INVALID',
        'rewrite',
        `The promise cannot be registered: ${problems.join('; ')}.`
      );
  }

  for (const [field, text] of fields) {
    if (!text.trim()) continue;

    const commitments = findCommitments(text, rules, today);
    if (commitments.within !== undefined) {
      namedWithin = Math.min(namedWithin ?? commitments.within, commitments.within);
    }
    if (commitments.timeOfDay.length > 0) {
      add('CLOCK_PROMISE', 'rewrite', 'Never promise a time of day. Remove it.', {
        field,
        evidence: commitments.timeOfDay.join(' | '),
      });
    }
    if (commitments.day.length > 0 && !promiseOk) {
      add(
        'CLOCK_PROMISE',
        'rewrite',
        'This commits us to a day. Remove it, or give promise {what, due_date, owner} with a person who will keep it.',
        { field, evidence: commitments.day.join(' | ') }
      );
    }

    const disclosed = findTerms(text, rules.internalDisclosure, languages);
    if (disclosed.length > 0) {
      add(
        'INTERNAL_DISCLOSURE',
        'rewrite',
        'Our own warehouse, logistics or system trouble is not the customer’s business. Say what it means for the customer instead.',
        { field, evidence: disclosed.join(' | ') }
      );
    }

    if (HTML_TAG.test(text)) {
      add('HTML_IN_PARTS', 'rewrite', 'Parts are plain text; the tool builds the HTML.', { field });
    }
    const placeholder =
      text.match(PLACEHOLDER)?.[0] ??
      rules.placeholderTokens?.find((token) => text.includes(token));
    if (placeholder) {
      add('PLACEHOLDER_TEXT', 'rewrite', 'A placeholder is still in the text.', {
        field,
        evidence: placeholder,
      });
    }
  }

  if (promiseOk && namedWithin !== undefined) {
    const latestAllowed = daysAfter(today, namedWithin);
    if (args.promise!.due_date > latestAllowed) {
      add(
        'PROMISE_INVALID',
        'rewrite',
        `The text names ${latestAllowed}, but the promise is dated ${args.promise!.due_date}.`
      );
    }
  }

  for (const [field, text] of body) {
    const traces = rules.signatureTraces.filter((trace) => text.includes(trace));
    if (signsOff(text, rules.signOffNames) || traces.length > 0) {
      add(
        'SIGNATURE_IN_PARTS',
        'rewrite',
        'End with the greeting line only; the tool appends the approved signature.',
        { field }
      );
    }
  }

  const apologiesHere = fields.flatMap(([, text]) => apologiesIn(text));
  const apologiesBefore = conversation.sent.flatMap((mail) => apologiesIn(mail.text));
  if (apologiesHere.length > 0 && apologiesHere.length + apologiesBefore.length > 1) {
    add(
      'REPEATED_APOLOGY',
      'rewrite',
      `One apology per thread. Already sent: ${apologiesBefore.length}; in this mail: ${apologiesHere.length}.`,
      { evidence: [...apologiesBefore, ...apologiesHere].join(' | ') }
    );
  }

  if (args.newFact && !args.newFactNote.trim()) {
    add(
      'NEW_FACT_UNSTATED',
      'rewrite',
      'new_fact is true: say in new_fact_note, in one line, what is new.'
    );
  }

  const news = args.newFact && args.newFactNote.trim() !== '';
  const recent = conversation.sent
    .filter((mail) => now.getTime() - mail.sentAt.getTime() < DAY_MS)
    .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())[0];
  if (!news && recent && (kind === 'status' || kind === 'reminder')) {
    add(
      'NO_NEWS_REPEAT',
      'human',
      `We already wrote in this thread at ${recent.sentAt.toISOString()} and there is nothing new. No filler mail.`
    );
  }

  const latest = conversation.customer[conversation.customer.length - 1];
  const latestText = latest ? ownText(latest.text, rules) : '';

  if (kind === 'answer') {
    const question = latestText ? ` The customer asked: "${customerQuestion(latestText)}"` : '';
    if (!parts.answer.trim()) {
      add('NO_ANSWER_FIRST', 'human', `There is no answer to send.${question}`, {
        field: 'answer',
      });
    } else {
      const opening = (parts.answer.match(/\S+/g) ?? []).slice(0, 6).join(' ');
      if (apologiesIn(`${parts.greeting}\n${opening}`).length > 0) {
        add('NO_ANSWER_FIRST', 'rewrite', `Open with the answer, not with an apology.${question}`, {
          field: 'answer',
        });
      }
    }
  } else if (!parts.answer.trim() && parts.facts.length === 0 && !parts.next_step.trim()) {
    add('EMPTY_MAIL', 'human', 'The mail says nothing. No filler mail.');
  }

  if (latest) {
    // A short last reply ("Ok, tack") says little; then judge on everything the customer wrote.
    const sample =
      latestText.length < 60
        ? conversation.customer.map((m) => ownText(m.text, rules)).join('\n')
        : latestText;
    const detected = otherLanguage(sample, language, rules);
    if (detected) {
      add(
        'LANGUAGE_MISMATCH',
        'rewrite',
        `The customer writes in ${detected}, the mail is in ${language}.`,
        {
          evidence: detected,
        }
      );
    }
  }

  const holds = (mail: { text: string }) =>
    ours.length > 0 && ours.every((segment) => containsBlock(mail.text, segment));
  // A reminder may say the same thing again later; anything else is never sent twice.
  const twin = conversation.sent.find(
    (mail) =>
      holds(mail) && !(kind === 'reminder' && now.getTime() - mail.sentAt.getTime() >= DAY_MS)
  );
  if (twin) {
    add(
      'ALREADY_SENT',
      'nothing',
      `The same message was sent at ${twin.sentAt.toISOString()}. Never send it twice.`
    );
  } else if (conversation.unsent?.some(holds)) {
    add(
      'UNSENT_COPY',
      'human',
      'An unsent draft with the same text is in the mailbox, perhaps from an attempt whose outcome was unknown. Look before anything is sent.'
    );
  }

  return findings;
}

export function verdictFor(findings: Finding[]): LintVerdict {
  const errors = findings.filter((f) => f.severity === 'ERROR');
  if (errors.length === 0) return 'OK';
  // What has already gone needs nobody, whatever else is wrong with sending it again.
  if (errors.some((f) => f.needs === 'nothing')) return 'ALREADY_SENT';
  if (errors.some((f) => f.needs === 'human')) return 'ESCALATE';
  return 'REWRITE';
}
