/**
 * An in-memory stand-in for the shared mailbox, answering the Graph requests the customer-mail tool
 * makes. It imitates what Exchange does that matters here: a reply draft quotes the original and
 * copies its inline images; sending moves the draft to Sent Items.
 */
import type { GraphPort, GraphPortOptions } from '../../src/customer-mail/mailbox.js';
import { MAILBOX } from './fake-pack.js';

const BASE = `/users/${MAILBOX}`;

export interface FakeAttachment {
  id: string;
  name: string;
  contentType: string;
  contentId: string;
  isInline: boolean;
  contentBytes: string;
}

export interface FakeMessage {
  id: string;
  conversationId: string;
  internetMessageId: string;
  subject: string;
  from: string;
  fromName?: string;
  to: string[];
  cc: string[];
  html: string;
  sentDateTime: string;
  isDraft: boolean;
  folder: 'inbox' | 'archive' | 'drafts' | 'sentitems';
  attachments: FakeAttachment[];
}

export interface Faults {
  /** Adding an attachment answers with an error. */
  attachFails?: boolean;
  /** Adding an attachment answers fine but nothing is stored. */
  attachVanishes?: boolean;
  /** The send call throws; `delivered` says whether the mail went anyway. */
  sendThrows?: { delivered: boolean; error?: string };
  /** Changing a draft's To list answers fine but nothing changes. */
  recipientsStick?: boolean;
  /** A sent mail gets a new id even though immutable ids were asked for. */
  newIdOnSend?: boolean;
  /** Reading attachments of anything already sent fails. */
  sentReadsFail?: boolean;
  /** Listings leave out uniqueBody. */
  noUniqueBody?: boolean;
  /** What happens to the copy in Sent Items. */
  sentCopy?: 'missing' | 'no-signature' | 'no-image';
  /** Conversation listings come in pages of this size. */
  pageSize?: number;
}

const toText = (html: string) =>
  html
    .replace(/<blockquote[\s\S]*<\/blockquote>/g, '')
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<\/(p|li|tr|div)>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

const recipients = (list: string[]) => list.map((address) => ({ emailAddress: { address } }));
const addresses = (list: Array<{ emailAddress: { address: string } }> = []) =>
  list.map((r) => r.emailAddress.address);

export class FakeMailbox implements GraphPort {
  messages: FakeMessage[] = [];
  calls: Array<{ method: string; path: string }> = [];
  faults: Faults = {};
  now = new Date('2026-12-02T09:00:00Z');
  private counter = 0;

  add(message: Partial<FakeMessage> & { id: string; from: string; html: string }): FakeMessage {
    const full: FakeMessage = {
      conversationId: 'conv-1',
      internetMessageId: `<${message.id}@example>`,
      subject: 'Order 100',
      to: [MAILBOX],
      cc: [],
      sentDateTime: new Date(this.now.getTime() - 2 * 3_600_000).toISOString(),
      isDraft: false,
      folder: message.from === MAILBOX ? 'sentitems' : 'inbox',
      attachments: [],
      ...message,
    };
    this.messages.push(full);
    return full;
  }

  get writes() {
    return this.calls.filter((c) => c.method !== 'GET');
  }

  get sendCalls() {
    return this.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/send'));
  }

  private find(id: string) {
    const message = this.messages.find((m) => m.id === id);
    if (!message) throw new Error('Microsoft Graph API error: 404 Not Found - ErrorItemNotFound');
    return message;
  }

  private view(message: FakeMessage, asText: boolean) {
    const body = asText
      ? { contentType: 'text', content: toText(message.html) }
      : { contentType: 'html', content: message.html };
    return {
      id: message.id,
      conversationId: message.conversationId,
      internetMessageId: message.internetMessageId,
      subject: message.subject,
      from: { emailAddress: { address: message.from, name: message.fromName } },
      toRecipients: recipients(message.to),
      ccRecipients: recipients(message.cc),
      sentDateTime: message.sentDateTime,
      receivedDateTime: message.sentDateTime,
      isDraft: message.isDraft,
      body,
      ...(this.faults.noUniqueBody ? {} : { uniqueBody: body }),
    };
  }

  private page(items: unknown[], url: URL) {
    const size = this.faults.pageSize;
    if (!size) return { value: items };
    const skip = Number(url.searchParams.get('$skip') ?? 0);
    const next = new URL(url.href);
    next.searchParams.set('$skip', String(skip + size));
    return {
      value: items.slice(skip, skip + size),
      ...(skip + size < items.length ? { '@odata.nextLink': next.href } : {}),
    };
  }

  async request(path: string, options: GraphPortOptions = {}): Promise<any> {
    const method = options.method ?? 'GET';
    this.calls.push({ method, path });
    if (/\s/.test(path)) throw new Error(`unencoded path: ${path}`);

    const url = new URL(`https://graph.microsoft.com/v1.0${path}`);
    const route = decodeURIComponent(url.pathname.replace('/v1.0', ''));
    if (!route.startsWith(BASE)) throw new Error(`wrong mailbox: ${route}`);
    const rest = route.slice(BASE.length);
    const asText = Boolean(options.headers?.Prefer?.includes('text'));
    const filter = url.searchParams.get('$filter') ?? '';
    const conversation = filter.match(/^conversationId eq '(.*)'$/)?.[1];
    const since = filter.match(/^sentDateTime ge (\S+)$/)?.[1];
    const body = options.body as any;

    if (method === 'GET' && rest === '/messages') {
      const items = this.messages
        .filter((m) => m.conversationId === conversation)
        .map((m) => this.view(m, asText));
      return this.page(items, url);
    }
    if (method === 'GET' && rest === '/mailFolders/drafts/messages') {
      return this.page(
        this.messages.filter((m) => m.isDraft).map((m) => this.view(m, asText)),
        url
      );
    }
    if (method === 'GET' && rest === '/mailFolders/sentitems/messages') {
      const items = this.messages
        .filter((m) => m.folder === 'sentitems')
        .filter((m) => !conversation || m.conversationId === conversation)
        .filter((m) => !since || m.sentDateTime >= since)
        .map((m) => this.view(m, asText));
      return this.page(items, url);
    }

    if (method === 'POST' && rest === '/messages') {
      const id = `draft-${++this.counter}`;
      const draft = this.add({
        id,
        conversationId: `conv-${id}`,
        subject: body.subject,
        from: MAILBOX,
        to: addresses(body.toRecipients),
        cc: addresses(body.ccRecipients),
        html: body.body.content,
        isDraft: true,
        folder: 'drafts',
      });
      for (const attachment of body.attachments ?? []) this.attach(draft, attachment);
      return this.view(draft, false);
    }

    const match = rest.match(/^\/messages\/([^/]+)(?:\/(.*))?$/);
    if (!match) throw new Error(`unknown route: ${method} ${rest}`);
    const message = this.find(match[1]);
    const tail = match[2] ?? '';

    if (method === 'GET' && !tail) return this.view(message, asText);
    if (method === 'POST' && tail === 'createReply') {
      const id = `draft-${++this.counter}`;
      const draft = this.add({
        id,
        conversationId: message.conversationId,
        subject: `RE: ${message.subject}`,
        from: MAILBOX,
        // Pre-filled with whoever wrote the original; the caller's list has to replace it.
        to: [message.from, ...addresses(body?.message?.toRecipients)],
        cc: addresses(body?.message?.ccRecipients),
        html: `<html><body><hr><blockquote>${message.html}</blockquote></body></html>`,
        isDraft: true,
        folder: 'drafts',
        attachments: message.attachments.filter((a) => a.isInline).map((a) => ({ ...a })),
      });
      return this.view(draft, false);
    }
    if (method === 'PATCH' && !tail) {
      if (body.body) message.html = body.body.content;
      if (body.toRecipients && !this.faults.recipientsStick)
        message.to = addresses(body.toRecipients);
      if (body.ccRecipients) message.cc = addresses(body.ccRecipients);
      return this.view(message, false);
    }
    if (method === 'DELETE' && !tail) {
      this.messages = this.messages.filter((m) => m !== message);
      return { message: 'OK!' };
    }
    if (tail === 'attachments' && method === 'GET') {
      if (this.faults.sentReadsFail && !message.isDraft && message.folder === 'sentitems') {
        throw new Error('Microsoft Graph API error: 429 Too Many Requests');
      }
      return {
        value: message.attachments.map(({ id, name, isInline, contentType, contentBytes }) => ({
          id,
          name,
          isInline,
          contentType,
          size: contentBytes.length,
        })),
      };
    }
    if (tail === 'attachments' && method === 'POST') {
      if (this.faults.attachFails) throw new Error('Microsoft Graph API error: 503');
      if (!this.faults.attachVanishes) this.attach(message, body);
      return { message: 'OK!' };
    }
    const one = tail.match(/^attachments\/(.+)$/);
    if (one && method === 'GET') return message.attachments.find((a) => a.id === one[1]);

    if (method === 'POST' && tail === 'send') {
      const thrown = this.faults.sendThrows;
      const immutable = Boolean(options.headers?.Prefer?.includes('ImmutableId'));
      if (!thrown || thrown.delivered) this.deliver(message, immutable);
      if (thrown) throw new Error(thrown.error ?? 'fetch failed: socket hang up');
      return { message: 'OK!' };
    }
    throw new Error(`unknown route: ${method} ${rest}`);
  }

  private attach(message: FakeMessage, attachment: any) {
    message.attachments.push({ ...attachment, id: `att-${++this.counter}` });
  }

  private deliver(draft: FakeMessage, immutableIds: boolean) {
    if (!immutableIds || this.faults.newIdOnSend) draft.id = `moved-${++this.counter}`;
    draft.isDraft = false;
    draft.sentDateTime = this.now.toISOString();
    draft.folder = 'sentitems';
    if (this.faults.sentCopy === 'missing') draft.folder = 'archive';
    if (this.faults.sentCopy === 'no-signature') draft.html = '<p>text only</p>';
    if (this.faults.sentCopy === 'no-image') draft.attachments.pop();
  }
}
