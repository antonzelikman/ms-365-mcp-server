/** Turns the structured parts into the mail: greeting, answer, facts, next step, closing, signature. */
import type { Signature, Templates } from './data.js';
import { normalise } from './text.js';
import type { Kind, Language, ResolvedParts } from './types.js';

export interface PartsInput {
  language: Language;
  kind: Kind;
  recipient_name?: string;
  parts: Partial<ResolvedParts>;
}

const clean = (text: string | undefined) => normalise(text ?? '').trim();

export function resolveParts(input: PartsInput, templates: Templates): ResolvedParts {
  const name = clean(input.recipient_name);
  const greeting = templates.greeting[input.language];
  const closing = templates.closing[input.language];
  return {
    greeting:
      clean(input.parts.greeting) ||
      (name ? greeting.named.split('{name}').join(name) : greeting.plain),
    answer: clean(input.parts.answer),
    facts: (input.parts.facts ?? []).map(clean).filter(Boolean),
    next_step: clean(input.parts.next_step),
    closing: clean(input.parts.closing) || (closing[input.kind] ?? closing.default),
  };
}

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ENTITIES[c]);

const paragraphs = (text: string) =>
  text
    .split(/\n\s*\n/)
    .filter((block) => block.trim())
    .map(
      (block) =>
        `<p style="margin:0 0 16px">${escapeHtml(block.trim()).replace(/\n/g, '<br/>')}</p>`
    )
    .join('');

export function composeHtml(
  parts: ResolvedParts,
  signature: Signature,
  templates: Templates
): string {
  const facts = parts.facts.length
    ? `<ul style="margin:0 0 16px;padding-left:22px">${parts.facts
        .map((fact) => `<li style="margin:0 0 6px">${escapeHtml(fact)}</li>`)
        .join('')}</ul>`
    : '';
  return (
    `<div style="${templates.bodyStyle}">` +
    paragraphs(parts.greeting) +
    paragraphs(parts.answer) +
    facts +
    paragraphs(parts.next_step) +
    paragraphs(parts.closing) +
    `${signature.html}</div>`
  );
}

export function composeText(parts: ResolvedParts): string {
  return [
    parts.greeting,
    parts.answer,
    parts.facts.map((fact) => `- ${fact}`).join('\n'),
    parts.next_step,
    parts.closing,
  ]
    .filter(Boolean)
    .join('\n\n');
}
