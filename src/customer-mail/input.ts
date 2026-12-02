import { z } from 'zod';
import { KINDS, LANGUAGES } from './types.js';

const text = z.string().optional();

export const inputShape = {
  thread: z
    .string()
    .min(1)
    .optional()
    .describe('Message id in the shared mailbox to reply to. Leave out for a new mail.'),
  to: z.array(z.string().email()).min(1).describe('Recipient addresses.'),
  cc: z.array(z.string().email()).optional().describe('Copy addresses.'),
  subject: z
    .string()
    .optional()
    .describe('Required for a new mail. A reply keeps the subject of its thread.'),
  language: z.enum(LANGUAGES).describe('The customer’s language.'),
  kind: z.enum(KINDS).describe('What the mail is.'),
  parts: z
    .object({
      greeting: text.describe('Optional; a template greeting is used when left out.'),
      answer: text.describe('Comes first: the answer, or what has happened.'),
      facts: z.array(z.string()).optional().describe('Short facts, shown as a list.'),
      next_step: text.describe('What happens next, or what we need from the customer.'),
      closing: text.describe('Optional sign-off line only; never a name or a signature.'),
    })
    .strict()
    .describe('Plain text only. No HTML, no signature: the tool builds both.'),
  recipient_name: z.string().optional().describe('First name, for the template greeting.'),
  new_fact: z
    .boolean()
    .describe('Is there something the customer has not already been told in this thread?'),
  new_fact_note: z.string().optional().describe('One line saying what is new (when new_fact).'),
  promise: z
    .object({
      what: z.string(),
      due_date: z.string().describe('A date, YYYY-MM-DD. Never a time of day.'),
      owner: z.string().describe('The person who will keep the promise.'),
    })
    .strict()
    .optional()
    .describe('Required when the text commits us to a day. Echoed back so you can register it.'),
  order: z.string().optional().describe('Our order number, used in an escalation alert.'),
  dryrun: z
    .boolean()
    .optional()
    .describe('Default true: check and preview only. Only the boolean false sends.'),
};

export const inputSchema = z.object(inputShape).strict();

export type CustomerMailInput = z.infer<typeof inputSchema>;
