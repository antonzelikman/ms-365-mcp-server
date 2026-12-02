/**
 * A made-up company pack ("Acme"), written to a temporary directory. The real pack lives outside
 * this repository; nothing in here describes a real company.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const MAILBOX = 'orders@acme.example';
export const COLLEAGUE = 'colleague@acme.example';
export const CUSTOMER = 'customer@client.test';

export const company = {
  internalDomains: ['acme.example'],
  signOffNames: ['Acme'],
  signatureTraces: ['Acme Order Desk', 'Acme Example Ltd', `${MAILBOX} |`],
  notAPersonAsOwner: ['acme'],
  whoDecides: {
    default: 'the operations lead',
    NO_NEWS_REPEAT: 'the supply lead: is there anything new?',
    NO_ANSWER_FIRST: 'the supply lead: what is the answer?',
  },
  internalDisclosure: [
    { term: 'WHSYS', caseSensitive: true },
    { term: 'Stockflow', caseSensitive: true, languages: ['en'] },
    { term: 'stockflow', exceptLanguages: ['en'] },
    { term: 'AcmeBooks' },
    { term: 'TELL THE BACKOFFICE' },
    { term: 'logistikpartner*' },
    { term: 'logistikkpartner*' },
    { term: 'logistics partner*' },
    { term: 'logistiikkakumppan*' },
    { term: 'lager', notAfter: ['i', 'på', 'ur', 'eget', 'till'], unlessIn: ['lager räcker'] },
    { term: 'lagret', languages: ['sv'] },
    { term: 'lageret' },
    { term: 'vårt lager' },
    { term: 'warehouse*' },
    { term: 'varasto etsi*' },
    { term: 'terminal*' },
    { term: 'systemet', languages: ['sv', 'no', 'da'] },
    { term: 'their system*' },
    { term: 'järjestelmässä*' },
  ],
};

const greeting = (word: string) => ({ plain: `${word},`, named: `${word} {name},` });
const closing = (signOff: string, thanks: string) => ({
  default: signOff,
  'order-confirmation': `${thanks}\n\n${signOff}`,
});

export const templates = {
  bodyStyle: 'font-family:Arial',
  greeting: {
    sv: greeting('Hej'),
    no: greeting('Hei'),
    da: greeting('Hej'),
    fi: greeting('Hei'),
    en: greeting('Hello'),
  },
  closing: {
    sv: closing('Hälsningar', 'Ordern är mottagen.'),
    no: closing('Hilsen', 'Bestillingen er mottatt.'),
    da: closing('Hilsen', 'Ordren er modtaget.'),
    fi: closing('Terveisin', 'Tilaus on vastaanotettu.'),
    en: closing('Regards', 'Your order is in.'),
  },
  alert:
    'Customer mail stopped ({reference}). Customer: {customer}. Question: {question}. Missing: {missing} Decided by: {who}. Nothing went to the customer.',
  alertMissing: { NO_NEWS_REPEAT: 'something new to say.', default: 'a corrected text ({codes}).' },
};

export const signatureManifest = {
  mailbox: MAILBOX,
  html: 'signature.html',
  mustContain: ['acme-signature', 'Acme Order Desk', 'Acme Example Ltd', `mailto:${MAILBOX}`],
  images: [
    { file: 'logo.png', cid: 'acme-logo', replaces: 'https://assets.acme.example/logo.png' },
    {
      file: 'partner.png',
      cid: 'acme-partner',
      replaces: 'https://assets.acme.example/partner.png',
    },
  ],
};

export const signatureHtml =
  '<table id="acme-signature"><tr><td><img src="https://assets.acme.example/logo.png" alt="Acme"/></td>' +
  `<td>Acme Order Desk<br/>Acme Example Ltd<br/><a href="mailto:${MAILBOX}">${MAILBOX}</a></td></tr>` +
  '<tr><td><img src="https://assets.acme.example/partner.png" alt="Partner"/></td></tr></table>';

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpFBQAAAABJRU5ErkJggg==',
  'base64'
);

const created: string[] = [];

/** Writes the pack; `files` replaces or removes (undefined) single files. */
export function makePack(files: Record<string, string | Buffer | undefined> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'customer-mail-pack-'));
  created.push(dir);
  const content: Record<string, string | Buffer | undefined> = {
    'company.json': JSON.stringify(company),
    'templates.json': JSON.stringify(templates),
    'signature.json': JSON.stringify(signatureManifest),
    'signature.html': signatureHtml,
    'logo.png': PIXEL,
    'partner.png': Buffer.concat([PIXEL, Buffer.from([1])]),
    ...files,
  };
  for (const [name, data] of Object.entries(content)) {
    if (data !== undefined) writeFileSync(path.join(dir, name), data);
  }
  return dir;
}

export function removePacks(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}
