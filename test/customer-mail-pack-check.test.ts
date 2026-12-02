/**
 * Checks a real company directory kept outside the repository. Skipped unless
 * CUSTOMER_MAIL_PACK_CHECK names it. An optional cases.json beside the data lists example mails and
 * exactly the codes each must raise.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveParts } from '../src/customer-mail/compose.js';
import { loadPack, type Pack } from '../src/customer-mail/data.js';
import { lintCustomerMail, type LintArgs } from '../src/customer-mail/lint.js';
import { findWords } from '../src/customer-mail/text.js';
import {
  KINDS,
  LANGUAGES,
  type Kind,
  type Language,
  type PromiseInput,
  type ResolvedParts,
} from '../src/customer-mail/types.js';

interface Case {
  name: string;
  language: Language;
  kind: Kind;
  subject?: string;
  parts: Partial<ResolvedParts>;
  newFact?: boolean;
  promise?: PromiseInput;
  sent?: Array<{ hoursAgo: number; text: string }>;
  customer?: string;
  expect: string[];
}

const dir = process.env.CUSTOMER_MAIL_PACK_CHECK;
const NOW = new Date('2026-12-02T09:00:00Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const casesFile = dir ? path.join(dir, 'cases.json') : '';
const cases: Case[] =
  casesFile && existsSync(casesFile) ? JSON.parse(readFileSync(casesFile, 'utf8')) : [];

function pack(): Pack {
  const loaded = loadPack(dir);
  if (!('pack' in loaded)) throw new Error(loaded.problems.join(' '));
  return loaded.pack;
}

function codes(test: Case): string[] {
  const { rules, templates } = pack();
  const args: LintArgs = {
    kind: test.kind,
    language: test.language,
    subject: test.subject ?? 'Order 100',
    parts: resolveParts(test, templates),
    newFact: test.newFact ?? true,
    newFactNote: (test.newFact ?? true) ? 'new' : '',
    promise: test.promise,
    conversation: {
      sent: (test.sent ?? []).map((m) => ({
        sentAt: ago(m.hoursAgo),
        subject: 'x',
        text: m.text,
      })),
      customer: test.customer
        ? [
            {
              from: { address: 'someone@client.test' },
              receivedAt: ago(1),
              subject: 'x',
              text: test.customer,
            },
          ]
        : [],
    },
    now: NOW,
    rules,
  };
  return [...new Set(lintCustomerMail(args).map((f) => f.code))].sort();
}

describe.skipIf(!dir)('a company directory outside the repository', () => {
  it('loads whole, signature included', () => {
    expect(pack().signature.images.length).toBeGreaterThan(0);
  });

  it('has templates that pass every rule and never apologise', () => {
    const { rules, templates } = pack();
    for (const language of LANGUAGES) {
      for (const kind of KINDS) {
        const parts = resolveParts({ language, kind, recipient_name: 'Eva', parts: {} }, templates);
        expect(findWords(`${parts.greeting}\n${parts.closing}`, rules.apologyWords)).toEqual([]);
        expect(
          codes({ name: '', language, kind, parts: { answer: 'Order 100.' }, expect: [] })
        ).toEqual([]);
      }
    }
  });

  it.each(cases.length ? cases : [{ name: '(no cases.json)' } as Case])('$name', (test) => {
    if (cases.length === 0) return;
    expect(codes(test)).toEqual([...test.expect].sort());
  });
});
