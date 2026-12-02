import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { composeHtml, composeText, resolveParts } from '../src/customer-mail/compose.js';
import { DATA_DIR_ENV, loadPack, loadSignature, type Pack } from '../src/customer-mail/data.js';
import {
  company,
  makePack,
  MAILBOX,
  removePacks,
  signatureManifest,
  templates as packTemplates,
} from './helpers/fake-pack.js';

afterAll(removePacks);

function pack(): Pack {
  const loaded = loadPack(makePack());
  if (!('pack' in loaded)) throw new Error(loaded.problems.join(' '));
  return loaded.pack;
}

const { signature, templates } = pack();

describe('the repository', () => {
  it('ships language knowledge only: no signature, templates or company lists', () => {
    const data = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '../src/customer-mail/data'
    );
    expect(readdirSync(data)).toEqual(['language.json']);
  });
});

describe('loadPack', () => {
  const refusal = (dir: string | undefined) => {
    const loaded = loadPack(dir);
    if ('pack' in loaded) throw new Error('expected a refusal');
    return { code: loaded.code, why: loaded.problems.join(' ') };
  };

  it.each([undefined, '', '   '])('refuses when no directory is named (%j)', (dir) => {
    expect(refusal(dir)).toMatchObject({ code: 'MISSING_COMPANY_DATA' });
    expect(refusal(dir).why).toContain(DATA_DIR_ENV);
  });

  it('refuses a directory that does not exist', () => {
    expect(refusal('/nonexistent/customer-mail').code).toBe('MISSING_COMPANY_DATA');
  });

  it.each(['company.json', 'templates.json'])('refuses without %s', (file) => {
    const { code, why } = refusal(makePack({ [file]: undefined }));
    expect(code).toBe('MISSING_COMPANY_DATA');
    expect(why).toContain(file);
  });

  it.each([
    ['an empty do-not-disclose list', 'company.json', { ...company, internalDisclosure: [] }],
    ['a misspelt key', 'company.json', { ...company, internalDisclosures: [] }],
    ['no internal domain', 'company.json', { ...company, internalDomains: [] }],
    [
      'a missing language',
      'templates.json',
      { ...packTemplates, greeting: { ...packTemplates.greeting, fi: undefined } },
    ],
  ])('refuses %s', (_label, file, content) => {
    expect(refusal(makePack({ [file]: JSON.stringify(content) })).code).toBe(
      'MISSING_COMPANY_DATA'
    );
  });

  it('refuses a file that is not JSON', () => {
    expect(refusal(makePack({ 'company.json': '{ not json' })).code).toBe('MISSING_COMPANY_DATA');
  });

  it('reports a broken signature apart from missing company data', () => {
    expect(refusal(makePack({ 'partner.png': undefined })).code).toBe('MISSING_SIGNATURE_ASSETS');
  });

  it('adds the company words to the language ones', () => {
    const { rules } = pack();
    expect(rules.notAPersonAsOwner).toEqual(expect.arrayContaining(['ops', 'acme']));
    expect(rules.apologyWords.length).toBeGreaterThan(5);
    expect(rules.internalDomains).toEqual(company.internalDomains);
  });
});

describe('resolveParts', () => {
  it.each([
    ['sv', 'Hej Eva,', 'Ordern är mottagen.\n\nHälsningar'],
    ['no', 'Hei Eva,', 'Bestillingen er mottatt.\n\nHilsen'],
    ['da', 'Hej Eva,', 'Ordren er modtaget.\n\nHilsen'],
    ['fi', 'Hei Eva,', 'Tilaus on vastaanotettu.\n\nTerveisin'],
    ['en', 'Hello Eva,', 'Your order is in.\n\nRegards'],
  ] as const)('fills greeting and closing in %s', (language, greeting, closing) => {
    const parts = resolveParts(
      { language, kind: 'order-confirmation', recipient_name: 'Eva', parts: { answer: 'x' } },
      templates
    );
    expect(parts.greeting).toBe(greeting);
    expect(parts.closing).toBe(closing);
  });

  it('uses the plain greeting and sign-off elsewhere', () => {
    const parts = resolveParts({ language: 'sv', kind: 'status', parts: {} }, templates);
    expect(parts).toEqual({
      greeting: 'Hej,',
      answer: '',
      facts: [],
      next_step: '',
      closing: 'Hälsningar',
    });
  });

  it('keeps what the caller wrote, trimmed', () => {
    const parts = resolveParts(
      {
        language: 'en',
        kind: 'answer',
        parts: { greeting: ' Dear Sam, ', facts: ['one', '  ', 'two'], closing: 'Best regards' },
      },
      templates
    );
    expect(parts.greeting).toBe('Dear Sam,');
    expect(parts.facts).toEqual(['one', 'two']);
    expect(parts.closing).toBe('Best regards');
  });
});

describe('signature', () => {
  it('loads the block with its images as inline attachments', () => {
    expect(signature.mailbox).toBe(MAILBOX);
    expect(signature.images.map((i) => i.name)).toEqual(['logo.png', 'partner.png']);
    for (const image of signature.images) {
      expect(image.cid).toMatch(/^acme-[a-z]+\.[0-9a-f]{8}$/);
      expect(signature.html).toContain(`src="cid:${image.cid}"`);
      expect(image.bytes.length).toBeGreaterThan(50);
    }
    expect(signature.html).not.toMatch(/<img[^>]+src="https?:/);
    for (const text of signatureManifest.mustContain) expect(signature.html).toContain(text);
  });

  it.each([
    ['a missing image', { 'partner.png': undefined }, 'partner.png'],
    ['an image that is not a PNG', { 'logo.png': '' }, 'logo.png'],
    [
      'a block that no longer shows an image',
      { 'signature.html': '<table id="acme-signature"></table>' },
      'logo.png',
    ],
    ['a missing block', { 'signature.html': undefined }, 'signature.html'],
    ['no manifest', { 'signature.json': undefined }, 'signature.json'],
  ])('reports %s', (_label, files, named) => {
    const result = loadSignature(makePack(files));
    expect(result.signature).toBeUndefined();
    expect(result.problems.join(' ')).toContain(named);
  });
});

describe('composeHtml and composeText', () => {
  const parts = {
    greeting: 'Hej Eva,',
    answer: 'Paketet har lämnat oss.\n\nSpårningen kommer i nästa mejl.',
    facts: ['Order 100', 'Antal <2> & "klart"'],
    next_step: 'Säg till om adressen ska ändras.',
    closing: 'Hälsningar',
  };
  const html = composeHtml(parts, signature, templates);

  it('puts the answer first and the signature last, exactly once', () => {
    const order = ['Hej Eva,', 'Paketet har lämnat oss.', '<li', 'Säg till', 'Hälsningar'];
    const positions = order.map((text) => html.indexOf(text));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(html.indexOf('acme-signature')).toBeGreaterThan(positions[4]);
    expect(html.match(/id="acme-signature"/g)).toHaveLength(1);
    expect(html.endsWith(`${signature.html}</div>`)).toBe(true);
  });

  it('escapes what the caller wrote', () => {
    expect(html).toContain('Antal &lt;2&gt; &amp; &quot;klart&quot;');
  });

  it('gives a plain text preview without markup', () => {
    expect(composeText(parts)).toBe(
      'Hej Eva,\n\nPaketet har lämnat oss.\n\nSpårningen kommer i nästa mejl.\n\n- Order 100\n- Antal <2> & "klart"\n\nSäg till om adressen ska ändras.\n\nHälsningar'
    );
  });
});
