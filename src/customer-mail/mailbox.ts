/** The Graph requests the customer-mail tool makes against one shared mailbox, and nothing else. */
import type { InlineImage, Signature } from './data.js';

export interface GraphPortOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
}

export interface GraphPort {
  /** Resolves with the parsed Graph response and throws on anything but success. */
  request(path: string, options?: GraphPortOptions): Promise<any>;
}

interface Recipient {
  emailAddress: { address: string; name?: string };
}

export interface GraphMessage {
  id: string;
  conversationId: string;
  internetMessageId?: string;
  subject?: string;
  from?: Recipient;
  toRecipients?: Recipient[];
  ccRecipients?: Recipient[];
  sentDateTime?: string;
  receivedDateTime?: string;
  isDraft?: boolean;
  body?: { contentType?: string; content?: string };
  uniqueBody?: { contentType?: string; content?: string };
}

const FIELDS =
  'id,conversationId,internetMessageId,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,isDraft,body,uniqueBody';
const AS_TEXT = { Prefer: 'outlook.body-content-type="text"' };
/** Ids that stay the same when a draft moves to Sent Items. */
const STABLE_IDS = 'IdType="ImmutableId"';
const MAX_PAGES = 20;

const segment = (id: string) => encodeURIComponent(id).replace(/%3D/g, '=');
const asRecipients = (addresses: string[]) =>
  addresses.map((address) => ({ emailAddress: { address } }));
const attachmentName = (image: InlineImage) => `${image.cid}.png`;

const asAttachment = (image: InlineImage) => ({
  '@odata.type': '#microsoft.graph.fileAttachment',
  name: attachmentName(image),
  contentType: image.contentType,
  contentId: image.cid,
  isInline: true,
  contentBytes: image.bytes.toString('base64'),
});

export class Mailbox {
  private readonly base: string;

  constructor(
    private readonly graph: GraphPort,
    readonly address: string
  ) {
    this.base = `/users/${address}`;
  }

  private ask(path: string, options: GraphPortOptions = {}): Promise<any> {
    const Prefer = [options.headers?.Prefer, STABLE_IDS].filter(Boolean).join(', ');
    return this.graph.request(path, { ...options, headers: { ...options.headers, Prefer } });
  }

  private message(id: string) {
    return `${this.base}/messages/${segment(id)}`;
  }

  read(id: string, format: 'text' | 'html'): Promise<GraphMessage> {
    return this.ask(
      `${this.message(id)}?$select=${FIELDS}`,
      format === 'text' ? { headers: AS_TEXT } : {}
    );
  }

  private async list(path: string): Promise<GraphMessage[]> {
    const items: GraphMessage[] = [];
    let next: string | undefined = path;
    for (let page = 0; next; page++) {
      // A history cut short would hide earlier mails from the rules, so it counts as unreadable.
      if (page === MAX_PAGES) throw new Error('The mail history is too long to read in full.');
      const answer: any = await this.ask(next, { headers: AS_TEXT });
      items.push(...(answer.value ?? []));
      const link: string | undefined = answer['@odata.nextLink'];
      if (link) {
        const url: URL = new URL(link);
        next = url.pathname.replace(/^\/v1\.0/, '') + url.search;
      } else {
        next = undefined;
      }
    }
    return items;
  }

  conversation(conversationId: string): Promise<GraphMessage[]> {
    const filter = `conversationId eq '${conversationId.replace(/'/g, "''")}'`;
    return this.list(
      `${this.base}/messages?$filter=${encodeURIComponent(filter)}&$select=${FIELDS}&$top=50`
    );
  }

  sentSince(since: Date): Promise<GraphMessage[]> {
    const filter = `sentDateTime ge ${since.toISOString()}`;
    return this.list(
      `${this.base}/mailFolders/sentitems/messages?$filter=${encodeURIComponent(filter)}&$select=${FIELDS}&$top=100`
    );
  }

  drafts(): Promise<GraphMessage[]> {
    return this.list(`${this.base}/mailFolders/drafts/messages?$select=${FIELDS}&$top=100`);
  }

  sentInConversation(conversationId: string): Promise<GraphMessage[]> {
    const filter = `conversationId eq '${conversationId.replace(/'/g, "''")}'`;
    return this.list(
      `${this.base}/mailFolders/sentitems/messages?$filter=${encodeURIComponent(filter)}&$select=${FIELDS}&$top=50`
    );
  }

  createReply(id: string): Promise<GraphMessage> {
    return this.ask(`${this.message(id)}/createReply`, { method: 'POST', body: {} });
  }

  createDraft(draft: {
    subject: string;
    html: string;
    to: string[];
    cc: string[];
    images: InlineImage[];
  }): Promise<GraphMessage> {
    return this.ask(`${this.base}/messages`, {
      method: 'POST',
      body: {
        subject: draft.subject,
        body: { contentType: 'HTML', content: draft.html },
        toRecipients: asRecipients(draft.to),
        ccRecipients: asRecipients(draft.cc),
        attachments: draft.images.map(asAttachment),
      },
    });
  }

  /** Writes our text and exactly these recipients onto a draft, replacing what Graph filled in. */
  fillDraft(id: string, html: string, to: string[], cc: string[]): Promise<unknown> {
    return this.ask(this.message(id), {
      method: 'PATCH',
      body: {
        body: { contentType: 'HTML', content: html },
        toRecipients: asRecipients(to),
        ccRecipients: asRecipients(cc),
      },
    });
  }

  addImage(id: string, image: InlineImage): Promise<unknown> {
    return this.ask(`${this.message(id)}/attachments`, {
      method: 'POST',
      body: asAttachment(image),
    });
  }

  /** The signature images that are not attached inline, under their cid, on this message. */
  async missingImages(id: string, signature: Signature): Promise<InlineImage[]> {
    const listed: any = await this.ask(
      `${this.message(id)}/attachments?$select=id,name,isInline,contentType,size`
    );
    const missing: InlineImage[] = [];
    for (const image of signature.images) {
      let found = false;
      for (const candidate of listed.value ?? []) {
        if (candidate.name !== attachmentName(image) || !candidate.isInline) continue;
        const full: any = await this.ask(
          `${this.message(id)}/attachments/${segment(candidate.id)}`
        );
        if (full?.contentId === image.cid && full.contentBytes) found = true;
        if (found) break;
      }
      if (!found) missing.push(image);
    }
    return missing;
  }

  send(id: string): Promise<unknown> {
    return this.ask(`${this.message(id)}/send`, { method: 'POST' });
  }

  remove(id: string): Promise<unknown> {
    return this.ask(this.message(id), { method: 'DELETE' });
  }
}
