/**
 * Loads the data behind the tool.
 *
 * The repository holds language knowledge only (data/language.json). Everything about the company
 * that runs the server (signature, do-not-disclose list, templates, who decides) is read at runtime
 * from a private directory named by MS365_MCP_CUSTOMER_MAIL_DIR. Without it the tool refuses.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Language } from './types.js';

export const DATA_DIR_ENV = 'MS365_MCP_CUSTOMER_MAIL_DIR';

const LANGUAGE_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'data',
  'language.json'
);

const text = z.string().min(1);
const words = z.array(text);
const fileName = z.string().regex(/^[\w.-]+$/, 'must be a plain file name');
const help = z.string().optional();

const termSchema = z
  .object({
    term: text,
    caseSensitive: z.boolean().optional(),
    languages: words.optional(),
    exceptLanguages: words.optional(),
    notAfter: words.optional(),
    /** Phrases in which the word is harmless. */
    unlessIn: words.optional(),
  })
  .strict();

// Strict on purpose: a misspelt key must not silently switch a rule off.
const companySchema = z
  .object({
    _help: help,
    internalDomains: words.min(1),
    internalDisclosure: z.array(termSchema).min(1),
    signOffNames: words,
    signatureTraces: words,
    placeholderTokens: words.optional(),
    notAPersonAsOwner: words,
    whoDecides: z.object({ default: text }).catchall(text),
  })
  .strict();

const perLanguage = <T extends z.ZodTypeAny>(value: T) =>
  z.object({ sv: value, no: value, fi: value, da: value, en: value }).strict();

const closingSchema = z
  .object({
    default: text,
    'order-confirmation': text.optional(),
    status: text.optional(),
    answer: text.optional(),
    reminder: text.optional(),
  })
  .strict();

const templatesSchema = z
  .object({
    _help: help,
    bodyStyle: z.string(),
    greeting: perLanguage(z.object({ plain: text, named: text }).strict()),
    closing: perLanguage(closingSchema),
    alert: text,
    alertMissing: z.object({ default: text }).catchall(text),
  })
  .strict();

const manifestSchema = z
  .object({
    _help: help,
    mailbox: z.string().email(),
    html: fileName,
    mustContain: words.min(1),
    images: z.array(z.object({ file: fileName, cid: text, replaces: text }).strict()).min(1),
  })
  .strict();

export type Term = z.infer<typeof termSchema>;
type Company = z.infer<typeof companySchema>;
export type Templates = z.infer<typeof templatesSchema>;

interface LanguageRules {
  apologyWords: string[];
  apologyExceptions: string[];
  notAPersonAsOwner: string[];
  commitment: {
    verbs: string[];
    deadlineBefore: string[];
    deadlineAfter: string[];
    today: string[];
    tomorrow: string[];
    dayAfterTomorrow: string[];
    /** Monday first. */
    weekdays: string[][];
    weekPhrases: string[];
    weekNumberWords: string[];
    months: string[];
    periodNouns: string[];
    vagueAmounts: string[];
    sourcePrepositions: string[];
    partsOfDay: string[];
    futureWords: string[];
    pastWords: string[];
    requestStarts: string[];
    termsWords: string[];
    soFar: string[];
  };
  languageMarkers: Record<Language, { strong: string[]; weak: string[] }>;
  disclaimerStarts: string[];
  autoReplySubjects: string[];
  signOffStarts: string[];
}

export type Rules = LanguageRules & Omit<Company, '_help'>;

export interface InlineImage {
  name: string;
  cid: string;
  contentType: string;
  bytes: Buffer;
}

export interface Signature {
  /** The only mailbox this signature, and therefore this tool, sends from. */
  mailbox: string;
  /** The approved block with its image addresses swapped for cid: references. */
  html: string;
  mustContain: string[];
  images: InlineImage[];
}

export interface Pack {
  rules: Rules;
  templates: Templates;
  signature: Signature;
}

export type PackResult =
  | { pack: Pack }
  | { code: 'MISSING_COMPANY_DATA'; problems: string[] }
  | { code: 'MISSING_SIGNATURE_ASSETS'; problems: string[]; rules: Rules; templates: Templates };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readChecked<T extends z.ZodTypeAny>(dir: string, file: string, schema: T): z.infer<T> {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
  } catch (error) {
    throw new Error(`${file} cannot be read: ${(error as Error).message}`);
  }
  const checked = schema.safeParse(json);
  if (!checked.success) {
    const problems = checked.error.issues.map((i) => `${i.path.join('.') || file}: ${i.message}`);
    throw new Error(`${file} is not valid: ${problems.join('; ')}`);
  }
  return checked.data;
}

/**
 * Reads the signature and its images. Any problem means no signature at all: a customer mail never
 * goes out with half of one.
 */
export function loadSignature(dir: string): { signature?: Signature; problems: string[] } {
  const problems: string[] = [];
  let manifest: z.infer<typeof manifestSchema>;
  let html: string;
  try {
    manifest = readChecked(dir, 'signature.json', manifestSchema);
    html = readFileSync(path.join(dir, manifest.html), 'utf8').trim();
  } catch (error) {
    return { problems: [`The signature cannot be read: ${(error as Error).message}`] };
  }

  const images: InlineImage[] = [];
  for (const image of manifest.images) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(path.join(dir, image.file));
    } catch {
      problems.push(`Signature image ${image.file} is missing.`);
      continue;
    }
    if (!bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
      problems.push(`Signature image ${image.file} is not a PNG.`);
      continue;
    }
    if (!html.includes(`src="${image.replaces}"`)) {
      problems.push(`The signature block no longer shows ${image.file}.`);
      continue;
    }
    // The content hash keeps the cid stable for the same picture and new for a changed one.
    const cid = `${image.cid}.${createHash('sha256').update(bytes).digest('hex').slice(0, 8)}`;
    html = html.split(`src="${image.replaces}"`).join(`src="cid:${cid}"`);
    images.push({ name: image.file, cid, contentType: 'image/png', bytes });
  }

  for (const required of manifest.mustContain) {
    if (!html.includes(required)) problems.push(`The signature block lacks "${required}".`);
  }
  if (/<img[^>]+src="(?!cid:)/.test(html)) {
    problems.push('The signature block shows an image that is not attached inline.');
  }

  if (problems.length > 0) return { problems };
  return {
    signature: { mailbox: manifest.mailbox, html, mustContain: manifest.mustContain, images },
    problems,
  };
}

/** Everything the tool needs for one call, read afresh so edits take effect without a restart. */
export function loadPack(dir: string | undefined): PackResult {
  const named = dir?.trim();
  if (!named) {
    return { code: 'MISSING_COMPANY_DATA', problems: [`${DATA_DIR_ENV} is not set.`] };
  }
  let rules: Rules;
  let templates: Templates;
  try {
    const { _help, ...company } = readChecked(named, 'company.json', companySchema);
    const language = JSON.parse(readFileSync(LANGUAGE_FILE, 'utf8')) as LanguageRules;
    rules = {
      ...language,
      ...company,
      notAPersonAsOwner: [...language.notAPersonAsOwner, ...company.notAPersonAsOwner],
    };
    templates = readChecked(named, 'templates.json', templatesSchema);
  } catch (error) {
    return {
      code: 'MISSING_COMPANY_DATA',
      problems: [`${DATA_DIR_ENV}: ${(error as Error).message}`],
    };
  }
  const { signature, problems } = loadSignature(named);
  if (!signature) return { code: 'MISSING_SIGNATURE_ASSETS', problems, rules, templates };
  return { pack: { rules, templates, signature } };
}
