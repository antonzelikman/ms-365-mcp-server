/**
 * One call of the customer-mail tool: read the thread, compose, lint, and only then, on a real send,
 * write one mail and prove that it arrived in Sent Items whole.
 */
import { composeHtml, composeText, resolveParts } from './compose.js';
import { loadPack, type Pack, type Rules, type Signature, type Templates } from './data.js';
import { inputSchema, type CustomerMailInput } from './input.js';
import { lintCustomerMail, verdictFor } from './lint.js';
import { Mailbox, type GraphMessage, type GraphPort } from './mailbox.js';
import { customerQuestion, ownText, squash } from './text.js';
import type { Conversation, Finding, PromiseInput } from './types.js';

export interface SendDeps {
  graph: GraphPort;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: { info: (line: string) => void; error: (line: string) => void };
  /** The private directory with the company's mail data. Without it nothing is read or sent. */
  dataDir: string | undefined;
}

export type Verdict =
  | 'DRYRUN_OK'
  | 'SENT'
  | 'REWRITE'
  | 'ESCALATE'
  | 'ALREADY_SENT'
  | 'FAILED'
  | 'SENT_BROKEN'
  | 'SEND_UNVERIFIED';

export interface Alert {
  type: 'customer-mail-escalation';
  order: string | null;
  thread: { messageId: string; conversationId: string; subject: string } | null;
  customer: { address: string; name?: string };
  question: string | null;
  missing: string[];
  whoDecides: string;
  /** Ready to forward, in Swedish. */
  message: string;
}

export interface CustomerMailResult {
  verdict: Verdict;
  sent: boolean | 'unknown';
  dryrun: boolean;
  next: string;
  findings: Finding[];
  error?: string;
  mail?: {
    mailbox: string;
    to: string[];
    cc: string[];
    subject: string;
    text: string;
    signature: { inlineImages: string[] };
  };
  promise?: PromiseInput | null;
  thread?: {
    messageId: string;
    conversationId: string;
    sentBefore: number;
    lastSentAt: string | null;
  } | null;
  customer?: { address: string; name?: string; lastMessageAt: string; question: string } | null;
  alert?: Alert;
  sentMessage?: { id: string; sentDateTime?: string; signatureVerified: boolean };
}

const NEXT: Record<Verdict, string> = {
  DRYRUN_OK: 'Nothing was sent. Call again with dryrun: false (a boolean) to send this mail.',
  SENT: 'Sent and verified in Sent Items. Register the promise, if one is echoed.',
  REWRITE:
    'Nothing was sent. Fix the findings and call again. If you cannot fix them, forward alert.message to a person.',
  ESCALATE:
    'Nothing was sent and nothing may be sent. Forward alert.message to a person. Do not send a filler mail by any other tool.',
  ALREADY_SENT: 'Nothing was sent: the customer already has this mail.',
  FAILED: 'Nothing was sent.',
  SENT_BROKEN:
    'The mail has gone out but is faulty. Do NOT send it again. Report the findings to the owner and whoever maintains the connector.',
  SEND_UNVERIFIED:
    'It is not known whether the mail went. Do NOT send it again. Look in Sent Items of the shared mailbox and report it.',
};

const LOOK_ATTEMPTS = 6;
const LOOK_PAUSE_MS = 2000;
const READ_ATTEMPTS = 3;
/** How far back a new mail looks for the same subject to the same people. */
const NEW_MAIL_MEMORY_MS = 14 * 24 * 3_600_000;

/** Recipients with a real send in progress in this server, so two calls cannot both pass the checks. */
const sending = new Set<string>();

const lower = (address: string | undefined) => (address ?? '').toLowerCase();
const bareSubject = (subject: string | undefined) =>
  squash(subject ?? '')
    .replace(/^(?:(?:re|sv|vs|aw|fw|fwd|vb|ang)\s*:\s*)+/i, '')
    .toLowerCase();
const timeOf = (message: GraphMessage) =>
  new Date(message.receivedDateTime ?? message.sentDateTime ?? 0);
const ownBody = (message: GraphMessage) =>
  message.uniqueBody?.content ?? message.body?.content ?? '';
const sender = (message: GraphMessage) => lower(message.from?.emailAddress.address);
const recipientsOf = (message: GraphMessage) =>
  [...(message.toRecipients ?? []), ...(message.ccRecipients ?? [])].map((r) =>
    lower(r.emailAddress.address)
  );
const isInternal = (address: string, rules: Rules) =>
  rules.internalDomains.some((domain) => address.endsWith(`@${domain.toLowerCase()}`));

const asked = (input: CustomerMailInput) => [...input.to, ...(input.cc ?? [])].map(lower);
/** The recipients outside our own company: whoever this mail is really to. */
const outsiders = (input: CustomerMailInput, rules: Rules) =>
  asked(input).filter((address) => !isInternal(address, rules));

const asPrior = (message: GraphMessage, rules: Rules) => ({
  sentAt: new Date(message.sentDateTime ?? message.receivedDateTime ?? 0),
  subject: message.subject ?? '',
  // Graph may leave quoted history in; it is not something we wrote this time.
  text: ownText(ownBody(message), rules),
});

function readConversation(
  messages: GraphMessage[],
  mailbox: string,
  input: CustomerMailInput,
  rules: Rules
): Conversation {
  const delivered = messages.filter((m) => !m.isDraft);
  const external = delivered.filter((m) => {
    const from = sender(m);
    if (!from || from === lower(mailbox) || isInternal(from, rules)) return false;
    const subject = lower(m.subject);
    return !rules.autoReplySubjects.some((start) => subject.startsWith(start));
  });
  const fromRecipients = external.filter((m) => asked(input).includes(sender(m)));
  const customers = outsiders(input, rules);
  // "Our mails" are what any of us wrote to these people, not what we wrote about them.
  const ours = delivered.filter((m) => {
    const from = sender(m);
    if (customers.length === 0) return from === lower(mailbox);
    if (from !== lower(mailbox) && !isInternal(from, rules)) return false;
    return recipientsOf(m).some((address) => customers.includes(address));
  });
  return {
    sent: ours.map((m) => asPrior(m, rules)),
    unsent: messages.filter((m) => m.isDraft).map((m) => asPrior(m, rules)),
    customer: (fromRecipients.length > 0 ? fromRecipients : external)
      .sort((a, b) => timeOf(a).getTime() - timeOf(b).getTime())
      .map((m) => ({
        from: {
          address: m.from!.emailAddress.address,
          name: m.from!.emailAddress.name,
        },
        receivedAt: timeOf(m),
        subject: m.subject ?? '',
        text: ownBody(m),
      })),
  };
}

/** Without a thread, mail on the same subject to the same people counts as the thread. */
async function readSameSubject(
  mailbox: Mailbox,
  input: CustomerMailInput,
  rules: Rules,
  now: Date
): Promise<Conversation> {
  const people = outsiders(input, rules).length > 0 ? outsiders(input, rules) : asked(input);
  const same = (m: GraphMessage) =>
    bareSubject(m.subject) === bareSubject(input.subject) &&
    recipientsOf(m).some((address) => people.includes(address));
  const sent = await mailbox.sentSince(new Date(now.getTime() - NEW_MAIL_MEMORY_MS));
  const drafts = await mailbox.drafts();
  return {
    customer: [],
    sent: sent.filter(same).map((m) => asPrior(m, rules)),
    unsent: drafts.filter((m) => m.isDraft && same(m)).map((m) => asPrior(m, rules)),
  };
}

/** A reply quotes the mail it answers, so everyone outside the company must already have seen it. */
function threadFinding(
  thread: GraphMessage,
  input: CustomerMailInput,
  rules: Rules
): Finding | undefined {
  const seenBy = [sender(thread), ...recipientsOf(thread)];
  const strangers = outsiders(input, rules).filter((address) => !seenBy.includes(address));
  if (strangers.length === 0) return undefined;
  return {
    code: 'WRONG_THREAD',
    severity: 'ERROR',
    needs: 'rewrite',
    message: `${strangers.join(', ')} neither sent nor received the mail being replied to, and a reply would quote it to them. Reply to a mail of theirs, or send a new mail.`,
  };
}

/** Places our part at the top of a reply draft, above the quoted history. */
function aboveQuote(quoted: string, ours: string): string {
  const body = quoted.match(/<body[^>]*>/i);
  if (!body) return `${ours}<br/>${quoted}`;
  const at = body.index! + body[0].length;
  return `${quoted.slice(0, at)}${ours}<br/>${quoted.slice(at)}`;
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;

/** What is wrong with the signature on a draft or sent copy, beyond what the quoted history holds. */
async function signatureProblems(
  mailbox: Mailbox,
  id: string,
  signature: Signature,
  quoted: string
): Promise<string[]> {
  const html = (await mailbox.read(id, 'html')).body?.content ?? '';
  const wanted = [...signature.mustContain, ...signature.images.map((i) => `cid:${i.cid}`)];
  const problems = wanted
    .filter((part) => occurrences(html, part) <= occurrences(quoted, part))
    .map((part) => `the signature part "${part}" is not in the mail`);
  const missing = await mailbox.missingImages(id, signature);
  problems.push(...missing.map((i) => `the inline image ${i.name} is not attached`));
  return problems;
}

async function hasRecipients(mailbox: Mailbox, id: string, to: string[], cc: string[]) {
  const draft = await mailbox.read(id, 'html');
  const same = (asked: string[], found: GraphMessage['toRecipients']) =>
    asked.map(lower).sort().join() ===
    (found ?? [])
      .map((r) => lower(r.emailAddress.address))
      .sort()
      .join();
  return same(to, draft.toRecipients) && same(cc, draft.ccRecipients);
}

/** Graph answered with a 4xx: it refused the request, so nothing was sent. */
const REFUSED = /Graph API (?:scope )?error: 4\d\d/;

const signatureFinding = (message: string): Finding => ({
  code: 'MISSING_SIGNATURE_ASSETS',
  severity: 'ERROR',
  needs: 'human',
  message,
});

function buildAlert(
  input: CustomerMailInput,
  findings: Finding[],
  conversation: Conversation,
  thread: GraphMessage | undefined,
  rules: Rules,
  templates: Templates
): Alert {
  const errors = findings.filter((f) => f.severity === 'ERROR');
  const lead = errors.find((f) => f.needs === 'human') ?? errors[0];
  const latest = conversation.customer[conversation.customer.length - 1];
  const question = latest ? customerQuestion(ownText(latest.text, rules)) : null;
  const customer = latest?.from ?? { address: input.to[0] };
  const subject = thread?.subject ?? input.subject ?? '';
  const whoDecides = rules.whoDecides[lead?.code] ?? rules.whoDecides.default;
  const missingText =
    templates.alertMissing[lead?.code] ??
    templates.alertMissing.default.split('{codes}').join(errors.map((f) => f.code).join(', '));
  const message = Object.entries({
    reference: input.order ? `order ${input.order}` : `ämne "${subject}"`,
    customer: customer.address,
    question: question ? `"${question}"` : 'ingen hittad i tråden',
    missing: missingText,
    who: whoDecides,
  }).reduce((text, [key, value]) => text.split(`{${key}}`).join(value), templates.alert);

  return {
    type: 'customer-mail-escalation',
    order: input.order ?? null,
    thread: thread
      ? { messageId: input.thread!, conversationId: thread.conversationId, subject }
      : null,
    customer,
    question,
    missing: errors.map((f) => f.message),
    whoDecides,
    message,
  };
}

/** Without the company data there are no templates either, so this one sentence is fixed. */
function unconfiguredAlert(input: CustomerMailInput, findings: Finding[]): Alert {
  const reference = input.order ? `order ${input.order}` : `subject "${input.subject ?? ''}"`;
  return {
    type: 'customer-mail-escalation',
    order: input.order ?? null,
    thread: null,
    customer: { address: input.to[0] },
    question: null,
    missing: findings.map((f) => f.message),
    whoDecides: 'whoever maintains the connector',
    message: `Customer mail stopped (${reference}): the tool has no company data, so no rule can be checked. Nothing was sent to the customer; do not send it by another tool.`,
  };
}

function result(
  verdict: Verdict,
  rest: Partial<CustomerMailResult> & { dryrun: boolean }
): CustomerMailResult {
  const sent = verdict === 'SENT' || verdict === 'SENT_BROKEN';
  return {
    verdict,
    sent: verdict === 'SEND_UNVERIFIED' ? 'unknown' : sent,
    next: NEXT[verdict],
    findings: [],
    ...rest,
  };
}

async function findSentCopy(
  mailbox: Mailbox,
  draft: GraphMessage,
  deps: SendDeps
): Promise<GraphMessage | undefined> {
  for (let attempt = 0; attempt < LOOK_ATTEMPTS; attempt++) {
    if (attempt > 0) await deps.sleep(LOOK_PAUSE_MS);
    try {
      const sent = await mailbox.sentInConversation(draft.conversationId);
      // Only identity counts: a mail that merely reads alike may be an older one.
      const copy =
        sent.find((m) => m.id === draft.id) ??
        sent.find(
          (m) => draft.internetMessageId && m.internetMessageId === draft.internetMessageId
        );
      if (copy) return copy;
    } catch {
      // A failed look is not an answer; the next attempt asks again.
    }
  }
  return undefined;
}

export async function sendCustomerMail(raw: unknown, deps: SendDeps): Promise<CustomerMailResult> {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`);
    return result('FAILED', { dryrun: true, error: `Invalid input. ${problems.join('; ')}` });
  }
  const input = parsed.data;
  const dryrun = input.dryrun !== false;
  if (!input.thread && !input.subject?.trim()) {
    return result('FAILED', { dryrun, error: 'Invalid input. subject: a new mail needs one.' });
  }

  const loaded = loadPack(deps.dataDir);
  if (!('pack' in loaded)) {
    const findings: Finding[] = [
      { code: loaded.code, severity: 'ERROR', needs: 'human', message: loaded.problems.join(' ') },
    ];
    const alert =
      loaded.code === 'MISSING_COMPANY_DATA'
        ? unconfiguredAlert(input, findings)
        : buildAlert(
            input,
            findings,
            { sent: [], customer: [] },
            undefined,
            loaded.rules,
            loaded.templates
          );
    return result('ESCALATE', { dryrun, findings, alert });
  }
  if (dryrun) return perform(input, dryrun, loaded.pack, deps);

  const people = [loaded.pack.signature.mailbox, ...asked(input).sort()].join();
  if (sending.has(people)) {
    return result('FAILED', {
      dryrun,
      error: 'Another real send to these people is in progress. This call sent nothing.',
    });
  }
  sending.add(people);
  try {
    return await perform(input, dryrun, loaded.pack, deps);
  } finally {
    sending.delete(people);
  }
}

async function perform(
  input: CustomerMailInput,
  dryrun: boolean,
  { rules, templates, signature }: Pack,
  deps: SendDeps
): Promise<CustomerMailResult> {
  const mailbox = new Mailbox(deps.graph, signature.mailbox);
  const now = deps.now();
  const to = input.to;
  const cc = input.cc ?? [];
  let thread: GraphMessage | undefined;
  let conversation: Conversation;
  try {
    if (input.thread) {
      thread = await mailbox.read(input.thread, 'text');
      if (thread.isDraft) throw new Error('The thread message is a draft, not a mail.');
      conversation = readConversation(
        await mailbox.conversation(thread.conversationId),
        mailbox.address,
        input,
        rules
      );
    } else {
      conversation = await readSameSubject(mailbox, input, rules, now);
    }
  } catch (error) {
    return result('FAILED', {
      dryrun,
      error: `The thread in ${mailbox.address} could not be read, so the rules cannot be checked. ${(error as Error).message}`,
    });
  }

  const parts = resolveParts(input, templates);
  const findings = lintCustomerMail({
    kind: input.kind,
    language: input.language,
    // The subject of a reply is the thread's, often the customer's own words.
    subject: input.thread ? '' : input.subject!,
    parts,
    newFact: input.new_fact,
    newFactNote: input.new_fact_note ?? '',
    promise: input.promise,
    conversation,
    now,
    rules,
  });
  const wrongThread = thread && threadFinding(thread, input, rules);
  if (wrongThread) findings.push(wrongThread);
  const warn = (code: string, message: string) =>
    findings.push({ code, severity: 'WARNING', needs: 'rewrite', message });
  if (thread && input.subject && bareSubject(input.subject) !== bareSubject(thread.subject)) {
    warn('SUBJECT_IGNORED_ON_REPLY', 'A reply keeps the subject of its thread.');
  }
  if (thread && conversation.customer.length === 0) {
    warn(
      'CUSTOMER_MESSAGE_NOT_FOUND',
      'No mail from the customer in the thread; language and question unchecked.'
    );
  }

  const text = composeText(parts);
  const subject = thread ? (thread.subject ?? '') : input.subject!;
  const latest = conversation.customer[conversation.customer.length - 1];
  const lastSent = conversation.sent.map((m) => m.sentAt.getTime()).sort((a, b) => b - a)[0];
  const common = {
    dryrun,
    findings,
    mail: {
      mailbox: mailbox.address,
      to,
      cc,
      subject,
      text,
      signature: { inlineImages: signature.images.map((i) => i.cid) },
    },
    promise: findings.some((f) => f.code === 'PROMISE_INVALID') ? null : (input.promise ?? null),
    thread: thread
      ? {
          messageId: input.thread!,
          conversationId: thread.conversationId,
          sentBefore: conversation.sent.length,
          lastSentAt: lastSent ? new Date(lastSent).toISOString() : null,
        }
      : null,
    customer: latest
      ? {
          address: latest.from.address,
          name: latest.from.name,
          lastMessageAt: latest.receivedAt.toISOString(),
          question: customerQuestion(ownText(latest.text, rules)),
        }
      : null,
  };

  const verdict = verdictFor(findings);
  if (verdict !== 'OK') {
    return result(verdict, {
      ...common,
      alert:
        verdict === 'ALREADY_SENT'
          ? undefined
          : buildAlert(input, findings, conversation, thread, rules, templates),
    });
  }
  if (dryrun) return result('DRYRUN_OK', common);

  const ours = composeHtml(parts, signature, templates);
  let draft: GraphMessage | undefined;
  let quoted = '';
  const abandon = async (error: string, extra: Finding[] = []) => {
    let note = '';
    if (draft) {
      try {
        await mailbox.remove(draft.id);
      } catch {
        note = ' The unsent draft could not be removed from the mailbox.';
      }
    }
    return result('FAILED', { ...common, findings: [...findings, ...extra], error: error + note });
  };

  try {
    if (thread) {
      draft = await mailbox.createReply(input.thread!);
      quoted = draft.body?.content ?? (await mailbox.read(draft.id, 'html')).body?.content ?? '';
      await mailbox.fillDraft(draft.id, aboveQuote(quoted, ours), to, cc);
      // A reply to one of our own mails already carries the images; attach only what is missing.
      for (const image of await mailbox.missingImages(draft.id, signature)) {
        await mailbox.addImage(draft.id, image);
      }
    } else {
      draft = await mailbox.createDraft({
        subject,
        html: ours,
        to,
        cc,
        images: signature.images,
      });
    }
    if (!(await hasRecipients(mailbox, draft.id, to, cc))) {
      return abandon('The draft does not carry the recipients that were asked for.');
    }
    const broken = await signatureProblems(mailbox, draft.id, signature, quoted);
    if (broken.length > 0) {
      const message = `The draft is not whole: ${broken.join('; ')}.`;
      return abandon(message, [signatureFinding(message)]);
    }
  } catch (error) {
    return abandon(`The mail could not be prepared. ${(error as Error).message}`);
  }

  let sendError: string | undefined;
  try {
    await mailbox.send(draft.id);
  } catch (error) {
    sendError = (error as Error).message;
  }

  const line = (outcome: Verdict, id: string, signatureState: string) =>
    `customer-mail ${outcome} mailbox=${mailbox.address} kind=${input.kind} language=${input.language} recipients=${to.length + cc.length} message=${id} signature=${signatureState}`;
  const unverified = (id: string, error: string, went?: GraphMessage) => {
    deps.log.error(line('SEND_UNVERIFIED', id, 'unchecked'));
    return result('SEND_UNVERIFIED', {
      ...common,
      error,
      ...(went
        ? {
            sent: true,
            next: 'The mail went, but its signature could not be checked. Do NOT send it again. Look at it in Sent Items and report it.',
            sentMessage: { id, sentDateTime: went.sentDateTime, signatureVerified: false },
          }
        : {}),
    });
  };

  const copy = await findSentCopy(mailbox, draft, deps);
  if (!copy) {
    if (sendError && REFUSED.test(sendError)) {
      const stillDraft = await mailbox
        .read(draft.id, 'html')
        .then((m) => m.isDraft === true)
        .catch(() => false);
      if (stillDraft) {
        deps.log.error(line('FAILED', draft.id, 'unchecked'));
        return abandon(`Graph refused to send the mail. ${sendError}`);
      }
    }
    return unverified(
      draft.id,
      sendError
        ? `The send call failed (${sendError}) and no copy shows in Sent Items.`
        : 'The mail was handed over but no copy shows in Sent Items.'
    );
  }

  let broken: string[] | undefined;
  let readError = '';
  for (let attempt = 0; attempt < READ_ATTEMPTS && !broken; attempt++) {
    if (attempt > 0) await deps.sleep(LOOK_PAUSE_MS);
    try {
      broken = await signatureProblems(mailbox, copy.id, signature, quoted);
    } catch (error) {
      readError = (error as Error).message;
    }
  }
  if (!broken) {
    return unverified(copy.id, `The sent copy could not be read back. ${readError}`, copy);
  }
  const sentMessage = {
    id: copy.id,
    sentDateTime: copy.sentDateTime,
    signatureVerified: broken.length === 0,
  };
  if (broken.length > 0) {
    const message = `The sent mail is not whole: ${broken.join('; ')}.`;
    deps.log.error(line('SENT_BROKEN', copy.id, 'FAILED'));
    return result('SENT_BROKEN', {
      ...common,
      findings: [...findings, signatureFinding(message)],
      error: message,
      sentMessage,
    });
  }
  deps.log.info(line('SENT', copy.id, 'verified'));
  return result('SENT', { ...common, sentMessage });
}
