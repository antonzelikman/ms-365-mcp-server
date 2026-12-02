export const LANGUAGES = ['sv', 'no', 'fi', 'da', 'en'] as const;
export type Language = (typeof LANGUAGES)[number];

export const KINDS = ['order-confirmation', 'status', 'answer', 'reminder'] as const;
export type Kind = (typeof KINDS)[number];

/** The text of the mail after the templates have filled greeting and closing. */
export interface ResolvedParts {
  greeting: string;
  answer: string;
  facts: string[];
  next_step: string;
  closing: string;
}

export interface PromiseInput {
  what: string;
  due_date: string;
  owner: string;
}

/** A mail we have already sent in this conversation (its own text, without quoted history). */
export interface PriorMail {
  sentAt: Date;
  subject: string;
  text: string;
}

/** A mail the customer wrote in this conversation (its own text, without quoted history). */
export interface CustomerMessage {
  from: { address: string; name?: string };
  receivedAt: Date;
  subject: string;
  text: string;
}

export interface Conversation {
  sent: PriorMail[];
  /** Our drafts that never left, for instance after an attempt whose outcome was unknown. */
  unsent?: PriorMail[];
  /** Oldest first. */
  customer: CustomerMessage[];
}

/**
 * `rewrite`: the caller can fix the wording. `human`: a person has to decide, no mail goes out.
 * `nothing`: there is nothing to do (it has already been sent).
 */
export type Needs = 'rewrite' | 'human' | 'nothing';

export interface Finding {
  code: string;
  severity: 'ERROR' | 'WARNING';
  needs: Needs;
  field?: string;
  evidence?: string;
  message: string;
}
