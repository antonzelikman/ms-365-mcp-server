import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSignature } from '../src/customer-mail/data.js';
import { sendCustomerMail, type SendDeps } from '../src/customer-mail/send.js';
import { FakeMailbox } from './helpers/fake-mailbox.js';
import { COLLEAGUE, CUSTOMER, makePack, MAILBOX, removePacks } from './helpers/fake-pack.js';

const packDir = makePack();
const signature = loadSignature(packDir).signature!;
afterAll(removePacks);

let box: FakeMailbox;
let log: { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let deps: SendDeps;

beforeEach(() => {
  box = new FakeMailbox();
  box.add({
    id: 'c1',
    from: CUSTOMER,
    fromName: 'Test Kund',
    html: '<p>Hej,</p><p>Vad händer med vår beställning? Vi har inte fått något ännu och vill gärna veta när den kommer.</p><p>Med vänliga hälsningar<br/>Test</p>',
  });
  log = { info: vi.fn(), error: vi.fn() };
  deps = { graph: box, now: () => box.now, sleep: async () => {}, log, dataDir: packDir };
});

const reply = (overrides: Record<string, unknown> = {}) => ({
  thread: 'c1',
  to: [CUSTOMER],
  language: 'sv',
  kind: 'answer',
  parts: { answer: 'Paketet har hämtats av transportören.' },
  new_fact: true,
  new_fact_note: 'Transportören har hämtat paketet',
  ...overrides,
});

const fresh = (overrides: Record<string, unknown> = {}) =>
  reply({
    thread: undefined,
    kind: 'order-confirmation',
    subject: 'Orderbekräftelse 100',
    parts: { answer: 'Vi har registrerat er beställning.', facts: ['Order 100'] },
    ...overrides,
  });

const earlierSent = (text: string, hours: number, extra = {}) =>
  box.add({
    id: `s-${hours}`,
    from: MAILBOX,
    to: [CUSTOMER],
    html: `<p>${text}</p>`,
    sentDateTime: new Date(box.now.getTime() - hours * 3_600_000).toISOString(),
    ...extra,
  });

const sentCopy = () => box.messages.find((m) => m.id.startsWith('draft-') && !m.isDraft)!;
const count = (text: string, part: string) => text.split(part).length - 1;

describe('dry run', () => {
  it('is the default: reads the thread, writes nothing and logs nothing', async () => {
    const result = await sendCustomerMail(reply(), deps);

    expect(result.verdict).toBe('DRYRUN_OK');
    expect(result.sent).toBe(false);
    expect(result.dryrun).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.mail?.text).toBe('Hej,\n\nPaketet har hämtats av transportören.\n\nHälsningar');
    expect(result.mail?.signature.inlineImages).toHaveLength(2);
    expect(result.customer?.question).toContain('Vad händer med vår beställning?');
    expect(box.writes).toEqual([]);
    expect(log.info).not.toHaveBeenCalled();
  });

  it.each([['false'], [0], [null]])('never sends on dryrun %j', async (dryrun) => {
    const result = await sendCustomerMail(reply({ dryrun }), deps);
    expect(result.verdict).toBe('FAILED');
    expect(result.error).toContain('dryrun');
    expect(box.writes).toEqual([]);
  });

  it('refuses unknown fields so a typo cannot pass silently', async () => {
    const result = await sendCustomerMail(reply({ dry_run: false }), deps);
    expect(result.verdict).toBe('FAILED');
    expect(result.error).toContain('dry_run');
  });

  it('needs a subject for a new mail', async () => {
    const result = await sendCustomerMail(fresh({ subject: undefined }), deps);
    expect(result.verdict).toBe('FAILED');
    expect(result.error).toContain('subject');
  });

  it('echoes the promise so the caller can register it', async () => {
    const promise = { what: 'Spårning', due_date: '2026-12-03', owner: 'Anna' };
    const result = await sendCustomerMail(
      reply({ parts: { answer: 'Vi skickar spårningen i morgon.' }, promise }),
      deps
    );
    expect(result.verdict).toBe('DRYRUN_OK');
    expect(result.promise).toEqual(promise);
  });

  it('fails without writing when the thread cannot be read', async () => {
    const result = await sendCustomerMail(reply({ thread: 'gone', dryrun: false }), deps);
    expect(result.verdict).toBe('FAILED');
    expect(result.error).toContain('404');
    expect(box.writes).toEqual([]);
  });
});

describe('stopped mails', () => {
  it('writes nothing when the wording breaks a rule', async () => {
    const result = await sendCustomerMail(
      reply({ dryrun: false, parts: { answer: 'Lagret hittar inte paketet.' } }),
      deps
    );
    expect(result.verdict).toBe('REWRITE');
    expect(result.findings.map((f) => f.code)).toEqual(['INTERNAL_DISCLOSURE']);
    expect(box.writes).toEqual([]);
  });

  it('escalates a status without news, with a ready alert', async () => {
    earlierSent('Vi följer ärendet.', 2);
    const result = await sendCustomerMail(
      reply({
        dryrun: false,
        kind: 'status',
        order: '100',
        new_fact: false,
        new_fact_note: undefined,
        parts: { answer: 'Vi har ingen ny information.' },
      }),
      deps
    );
    expect(result.verdict).toBe('ESCALATE');
    expect(result.alert).toMatchObject({
      order: '100',
      thread: { messageId: 'c1', conversationId: 'conv-1', subject: 'Order 100' },
      customer: { address: CUSTOMER },
    });
    expect(result.alert?.question).toContain('Vad händer med vår beställning?');
    expect(result.alert?.missing.join(' ')).toContain('nothing new');
    expect(result.alert?.whoDecides).toMatch(/supply lead/);
    expect(result.alert?.message).toContain('order 100');
    expect(result.alert?.message).toContain('Nothing went to the customer.');
    expect(box.writes).toEqual([]);
  });

  it('counts earlier apologies across every page of the thread', async () => {
    box.faults.pageSize = 1;
    earlierSent('Vi beklagar dröjsmålet.', 72);
    const result = await sendCustomerMail(
      reply({ parts: { answer: 'Paketet är hämtat. Förlåt väntan.' } }),
      deps
    );
    expect(result.findings.map((f) => f.code)).toContain('REPEATED_APOLOGY');
  });

  it('does not count the customer’s own apology or mails from colleagues as the customer', async () => {
    box.add({
      id: 'colleague',
      from: COLLEAGUE,
      html: '<p>Sorry, we have checked and you are right about the order.</p>',
      sentDateTime: box.now.toISOString(),
    });
    const result = await sendCustomerMail(reply(), deps);
    expect(result.findings).toEqual([]);
    expect(result.customer?.address).toBe(CUSTOMER);
  });

  it('ignores an automatic reply when reading the customer’s language', async () => {
    box.add({
      id: 'auto',
      from: CUSTOMER,
      subject: 'Automatic reply: Order 100',
      html: '<p>Thank you for your message. We are out of the office and will have limited access.</p>',
      sentDateTime: box.now.toISOString(),
    });
    expect((await sendCustomerMail(reply(), deps)).findings).toEqual([]);
  });

  it('stops a mail in another language than the customer’s', async () => {
    const result = await sendCustomerMail(
      reply({ language: 'en', parts: { answer: 'The carrier has collected the parcel.' } }),
      deps
    );
    expect(result.findings.map((f) => f.code)).toEqual(['LANGUAGE_MISMATCH']);
  });

  it('treats a recent new mail with the same subject and recipient as the same thread', async () => {
    earlierSent('Vi har inget nytt.', 3, { conversationId: 'other', subject: 'Status order 100' });
    const result = await sendCustomerMail(
      fresh({ kind: 'status', subject: 'SV: Status order 100', new_fact: false }),
      deps
    );
    expect(result.verdict).toBe('ESCALATE');
    expect(result.findings.map((f) => f.code)).toContain('NO_NEWS_REPEAT');
  });

  it('leaves other customers’ mails out of that count', async () => {
    earlierSent('Vi har inget nytt.', 3, {
      conversationId: 'other',
      subject: 'Status order 100',
      to: ['other@client.test'],
    });
    const result = await sendCustomerMail(
      fresh({ kind: 'status', subject: 'Status order 100', new_fact: false }),
      deps
    );
    expect(result.verdict).toBe('DRYRUN_OK');
  });

  it('escalates when the signature files are broken', async () => {
    const result = await sendCustomerMail(reply({ dryrun: false }), {
      ...deps,
      dataDir: makePack({ 'logo.png': undefined }),
    });
    expect(result.verdict).toBe('ESCALATE');
    expect(result.findings.map((f) => f.code)).toEqual(['MISSING_SIGNATURE_ASSETS']);
    expect(result.alert?.message).toContain('Nothing went to the customer.');
    expect(box.writes).toEqual([]);
  });

  it.each([
    ['no directory', undefined, true],
    ['no directory', undefined, false],
    ['a directory that is not there', '/nonexistent/customer-mail', false],
  ])('refuses everything with %s (dryrun %s)', async (_label, dataDir, dryrun) => {
    const result = await sendCustomerMail(reply({ dryrun, order: '100' }), { ...deps, dataDir });
    expect(result.verdict).toBe('ESCALATE');
    expect(result.sent).toBe(false);
    expect(result.findings.map((f) => f.code)).toEqual(['MISSING_COMPANY_DATA']);
    expect(result.alert?.message).toContain('Nothing was sent to the customer');
    expect(result.alert?.message).toContain('100');
    expect(result.mail).toBeUndefined();
    expect(box.calls).toEqual([]);
  });
});

describe('real send', () => {
  it('replies in the thread with the signature and its inline images, and verifies it', async () => {
    const result = await sendCustomerMail(reply({ dryrun: false, cc: [COLLEAGUE] }), deps);

    expect(result.error).toBeUndefined();
    expect(result.verdict).toBe('SENT');
    expect(result.sent).toBe(true);
    expect(box.sendCalls).toHaveLength(1);

    const copy = sentCopy();
    expect(copy.conversationId).toBe('conv-1');
    expect(copy.to).toEqual([CUSTOMER]);
    expect(copy.cc).toEqual([COLLEAGUE]);
    expect(copy.html.indexOf('Paketet har hämtats')).toBeLessThan(
      copy.html.indexOf('<blockquote>')
    );
    expect(copy.html.indexOf('acme-signature')).toBeLessThan(copy.html.indexOf('<blockquote>'));
    for (const image of signature.images) {
      const attached = copy.attachments.filter((a) => a.contentId === image.cid);
      expect(attached).toHaveLength(1);
      expect(attached[0].isInline).toBe(true);
      expect(attached[0].contentBytes).toBe(image.bytes.toString('base64'));
    }
    expect(result.sentMessage).toMatchObject({ id: copy.id, signatureVerified: true });
  });

  it('does not attach a second copy of images the quoted thread already carries', async () => {
    box.messages[0].attachments = signature.images.map((image, i) => ({
      id: `old-${i}`,
      name: `${image.cid}.png`,
      contentType: image.contentType,
      contentId: image.cid,
      isInline: true,
      contentBytes: image.bytes.toString('base64'),
    }));
    box.messages[0].html += signature.html;

    const result = await sendCustomerMail(reply({ dryrun: false }), deps);

    expect(result.verdict).toBe('SENT');
    expect(sentCopy().attachments).toHaveLength(2);
    expect(count(sentCopy().html, 'id="acme-signature"')).toBe(2);
  });

  it('sends a reply to exactly the recipients asked for', async () => {
    box.messages[0].cc = ['other@client.test'];
    const result = await sendCustomerMail(
      reply({ dryrun: false, to: ['other@client.test'] }),
      deps
    );
    expect(result.verdict).toBe('SENT');
    expect(sentCopy().to).toEqual(['other@client.test']);
    expect(sentCopy().cc).toEqual([]);
  });

  it('sends nothing when the draft carries other recipients than asked', async () => {
    box.messages[0].cc = ['other@client.test'];
    box.faults.recipientsStick = true;
    const result = await sendCustomerMail(
      reply({ dryrun: false, to: ['other@client.test'] }),
      deps
    );
    expect(result.verdict).toBe('FAILED');
    expect(result.error).toContain('recipients');
    expect(box.sendCalls).toEqual([]);
  });

  it('sends a new mail', async () => {
    const result = await sendCustomerMail(fresh({ dryrun: false }), deps);
    expect(result.verdict).toBe('SENT');
    expect(sentCopy().subject).toBe('Orderbekräftelse 100');
    expect(sentCopy().attachments).toHaveLength(2);
    expect(sentCopy().html).toContain('Ordern är mottagen.');
  });

  it('logs exactly one line, without bodies or addresses', async () => {
    await sendCustomerMail(reply({ dryrun: false }), deps);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();
    const line = log.info.mock.calls[0][0] as string;
    expect(line).toContain('customer-mail SENT');
    expect(line).toContain('kind=answer');
    expect(line).not.toMatch(/\n|Paketet|transportören|customer@|Order 100|Acme Order Desk/);
  });

  it('refuses to send the same mail a second time', async () => {
    await sendCustomerMail(reply({ dryrun: false }), deps);
    const again = await sendCustomerMail(reply({ dryrun: false }), deps);
    expect(again.verdict).toBe('ALREADY_SENT');
    expect(box.sendCalls).toHaveLength(1);
  });
});

describe('failing loudly', () => {
  const send = () => sendCustomerMail(reply({ dryrun: false }), deps);
  const drafts = () => box.messages.filter((m) => m.isDraft);

  it('removes its draft and sends nothing when an image cannot be attached', async () => {
    box.faults.attachFails = true;
    const result = await send();
    expect(result).toMatchObject({ verdict: 'FAILED', sent: false });
    expect(box.sendCalls).toEqual([]);
    expect(drafts()).toEqual([]);
  });

  it('checks the draft before sending and stops when an image is not on it', async () => {
    box.faults.attachVanishes = true;
    const result = await send();
    expect(result).toMatchObject({ verdict: 'FAILED', sent: false });
    expect(result.findings.map((f) => f.code)).toContain('MISSING_SIGNATURE_ASSETS');
    expect(box.sendCalls).toEqual([]);
    expect(drafts()).toEqual([]);
  });

  it.each(['no-signature', 'no-image'] as const)(
    'reports a sent copy with %s as broken',
    async (sentCopyFault) => {
      box.faults.sentCopy = sentCopyFault;
      const result = await send();
      expect(result).toMatchObject({ verdict: 'SENT_BROKEN', sent: true });
      expect(result.findings.map((f) => f.code)).toContain('MISSING_SIGNATURE_ASSETS');
      expect(result.next).toContain('Do NOT send it again');
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.info).not.toHaveBeenCalled();
    }
  );

  it('says it does not know when the sent copy never shows, and deletes nothing', async () => {
    box.faults.sentCopy = 'missing';
    const result = await send();
    expect(result).toMatchObject({ verdict: 'SEND_UNVERIFIED', sent: 'unknown' });
    expect(result.next).toContain('Do NOT send it again');
    expect(box.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('finds the mail when the send call failed but the mail went', async () => {
    box.faults.sendThrows = { delivered: true };
    expect((await send()).verdict).toBe('SENT');
    expect(box.sendCalls).toHaveLength(1);
  });

  it('says plainly that nothing went when Graph refused the send', async () => {
    box.faults.sendThrows = {
      delivered: false,
      error: 'Microsoft Graph API error: 403 Forbidden - ErrorSendAsDenied',
    };
    const result = await send();
    expect(result).toMatchObject({ verdict: 'FAILED', sent: false });
    expect(result.error).toContain('ErrorSendAsDenied');
    expect(drafts()).toEqual([]);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('never retries or deletes when the send call failed and nothing shows', async () => {
    box.faults.sendThrows = { delivered: false };
    const result = await send();
    expect(result.verdict).toBe('SEND_UNVERIFIED');
    expect(result.error).toContain('socket hang up');
    expect(box.sendCalls).toHaveLength(1);
    expect(box.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });
});

describe('who may see the quoted history', () => {
  const codesOf = async (overrides: Record<string, unknown>) => {
    const result = await sendCustomerMail(reply({ dryrun: false, ...overrides }), deps);
    return { result, codes: result.findings.map((f) => f.code) };
  };

  it('never quotes a partner’s mail to the customer', async () => {
    box.add({
      id: 'partner',
      from: 'desk@partner.test',
      html: '<p>TELL THE BACKOFFICE: we cannot find the parcel.</p>',
    });
    const { result, codes } = await codesOf({ thread: 'partner' });
    expect(result.verdict).toBe('REWRITE');
    expect(codes).toContain('WRONG_THREAD');
    expect(box.writes).toEqual([]);
  });

  it('never replies to one customer inside another’s thread', async () => {
    const { codes } = await codesOf({ to: ['someone@elsewhere.test'] });
    expect(codes).toContain('WRONG_THREAD');
    expect(box.writes).toEqual([]);
  });

  it('allows a follow-up on our own mail to that customer', async () => {
    earlierSent('Vi har tagit emot frågan.', 48, { id: 'ours' });
    expect((await codesOf({ thread: 'ours' })).result.verdict).toBe('SENT');
  });
});

describe('which mails count as ours', () => {
  // The apology comes after the answer, so only the count across the thread is at stake.
  const sorry = () =>
    reply({ parts: { answer: 'Paketet är hämtat av transportören och på väg. Förlåt väntan.' } });

  it('counts a colleague’s apology to the same customer', async () => {
    box.add({
      id: 'mate',
      from: COLLEAGUE,
      to: [CUSTOMER],
      cc: [MAILBOX],
      html: '<p>Förlåt dröjsmålet.</p>',
    });
    const result = await sendCustomerMail(sorry(), deps);
    expect(result.findings.map((f) => f.code)).toContain('REPEATED_APOLOGY');
  });

  it('leaves out what we wrote to somebody else in the conversation', async () => {
    earlierSent('Förlåt, vi undrar var paketet är.', 1, { to: ['desk@partner.test'] });
    expect((await sendCustomerMail(sorry(), deps)).findings).toEqual([]);
  });

  it('does not count quoted history when Graph leaves out uniqueBody', async () => {
    earlierSent('Vi har tagit emot frågan.</p><p>-----</p><p>Ursäkta att jag stör.', 48);
    box.faults.noUniqueBody = true;
    expect((await sendCustomerMail(sorry(), deps)).findings).toEqual([]);
  });
});

describe('never twice', () => {
  it('lets only one of two simultaneous calls send', async () => {
    const [first, second] = await Promise.all([
      sendCustomerMail(reply({ dryrun: false }), deps),
      sendCustomerMail(reply({ dryrun: false }), deps),
    ]);
    expect([first.verdict, second.verdict].sort()).toEqual(['FAILED', 'SENT']);
    expect(box.sendCalls).toHaveLength(1);
  });

  it('remembers a new mail for more than a day, cc included', async () => {
    earlierSent('Hej,</p><p>Vi har registrerat er beställning.', 100, {
      conversationId: 'other',
      subject: 'Orderbekräftelse 100',
      to: [COLLEAGUE],
      cc: [CUSTOMER],
    });
    const result = await sendCustomerMail(
      fresh({ parts: { answer: 'Vi har registrerat er beställning.', facts: [] } }),
      deps
    );
    expect(result.verdict).toBe('ALREADY_SENT');
  });

  it.each([
    ['a reply', () => reply({ dryrun: false })],
    ['a new mail', () => fresh({ dryrun: false })],
  ])('does not retry %s past an unsent draft', async (_label, mail) => {
    box.faults.sendThrows = { delivered: false };
    expect((await sendCustomerMail(mail(), deps)).verdict).toBe('SEND_UNVERIFIED');
    box.faults.sendThrows = undefined;

    const again = await sendCustomerMail(mail(), deps);
    expect(again.verdict).toBe('ESCALATE');
    expect(again.findings.map((f) => f.code)).toContain('UNSENT_COPY');
    expect(box.sendCalls).toHaveLength(1);
  });
});

describe('knowing which mail went', () => {
  it('never takes an older mail for the one it just tried to send', async () => {
    earlierSent('Paketet har hämtats av transportören.</p><p>Tack.', 0.01);
    box.faults.sendThrows = { delivered: false };
    const result = await sendCustomerMail(
      reply({
        dryrun: false,
        parts: { answer: 'Paketet har hämtats av transportören.', facts: ['Ny uppgift'] },
      }),
      deps
    );
    expect(result.verdict).toBe('SEND_UNVERIFIED');
  });

  it('finds the copy by its message id when Exchange renumbers it', async () => {
    box.faults.newIdOnSend = true;
    expect((await sendCustomerMail(reply({ dryrun: false }), deps)).verdict).toBe('SENT');
  });

  it('says the mail went when the copy shows but cannot be checked', async () => {
    box.faults.sentReadsFail = true;
    const result = await sendCustomerMail(reply({ dryrun: false }), deps);
    expect(result).toMatchObject({ verdict: 'SEND_UNVERIFIED', sent: true });
    expect(result.next).toContain('Do NOT send it again');
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});
