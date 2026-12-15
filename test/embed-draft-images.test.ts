import { describe, expect, it } from 'vitest';
import {
  EmbedError,
  embedDraftImages,
  fetchPublicImage,
  type EmbedDeps,
} from '../src/lib/embed-draft-images.js';

const PREFIX = 'https://raw.githubusercontent.com/acme/mail-assets/main/img/';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('pixels of the logo'),
]);
const GIF = Buffer.from('GIF89a and the other picture');

interface FakeAttachment {
  id: string;
  name: string;
  isInline: boolean;
  contentId?: string;
  contentBytes?: string;
  contentType?: string;
}

/** A mailbox with one message, as Graph shows it to the tool. */
function fakeMailbox(content: string, over: Record<string, unknown> = {}) {
  const message = { isDraft: true, body: { contentType: 'html', content }, ...over };
  const attachments: FakeAttachment[] = [];
  const calls: Array<{ method: string; path: string }> = [];
  const fail: { post?: number; patch?: boolean; list?: boolean } = {};
  let posted = 0;
  let running = 0;
  let overlapped = false;
  let nextId = 1;

  const request: EmbedDeps['request'] = async (path, options = {}) => {
    const method = options.method ?? 'GET';
    calls.push({ method, path });
    running++;
    if (running > 1) overlapped = true;
    await new Promise((r) => setTimeout(r, 1));
    running--;
    if (method === 'GET' && path.includes('/attachments')) {
      if (fail.list) throw new Error('list refused');
      return { value: attachments.map((a) => ({ ...a, contentBytes: undefined })) };
    }
    if (method === 'GET') return JSON.parse(JSON.stringify(message));
    if (method === 'POST') {
      posted++;
      if (fail.post === posted) throw new Error('mailbox is full');
      const saved = { ...(JSON.parse(options.body!) as FakeAttachment), id: `att=${nextId++}` };
      attachments.push(saved);
      return saved;
    }
    if (method === 'DELETE') {
      const id = decodeURIComponent(path.split('/attachments/')[1]);
      const at = attachments.findIndex((a) => a.id === id);
      if (at >= 0) attachments.splice(at, 1);
      return { message: 'OK!' };
    }
    if (method === 'PATCH') {
      if (fail.patch) throw new Error('412 change key');
      Object.assign(message, JSON.parse(options.body!));
      // As Exchange does (seen live): a new body drops the inline attachments it does not show.
      for (let i = attachments.length - 1; i >= 0; i--) {
        const { isInline, contentId } = attachments[i];
        if (isInline && !message.body.content.includes(`cid:${contentId}`))
          attachments.splice(i, 1);
      }
      return JSON.parse(JSON.stringify(message));
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return {
    message,
    attachments,
    calls,
    fail,
    request,
    wasParallel: () => overlapped,
    writes: () => calls.filter((c) => c.method !== 'GET'),
  };
}

const images: Record<string, Buffer> = { 'logo.png': PNG, 'badge.gif': GIF };
const fetchImage: EmbedDeps['fetchImage'] = async (url) => {
  const bytes = images[url.slice(PREFIX.length)];
  if (!bytes) throw new Error('HTTP 404');
  return bytes;
};
const run = (box: ReturnType<typeof fakeMailbox>, over: Partial<EmbedDeps> = {}, input = {}) =>
  embedDraftImages(
    { userId: 'shared@acme.test', messageId: 'AAMk/1=', urlPrefix: PREFIX, ...input },
    { request: box.request, fetchImage, ...over }
  );

describe('embed-draft-images', () => {
  it('attaches each image once and points the body at it', async () => {
    const box = fakeMailbox(
      `<p>Hello</p><img alt="Logo" src="${PREFIX}logo.png" width="130"><img src='${PREFIX}badge.gif'>` +
        `<blockquote><img src="${PREFIX}logo.png"></blockquote>`
    );
    const result = await run(box);

    expect(result.status).toBe('EMBEDDED');
    expect(result.images.map((i) => [i.name, i.bytes])).toEqual([
      ['logo.png', PNG.length],
      ['badge.gif', GIF.length],
    ]);
    const html = box.message.body.content;
    expect(html).not.toContain(PREFIX);
    expect(html).toContain('<p>Hello</p><img alt="Logo" src="cid:');
    expect(html).toContain('width="130"');
    expect(box.attachments).toHaveLength(2);
    expect(box.attachments.every((a) => a.isInline)).toBe(true);
    expect(box.attachments.map((a) => a.contentType)).toEqual(['image/png', 'image/gif']);
    expect(Buffer.from(box.attachments[0].contentBytes!, 'base64').equals(PNG)).toBe(true);
    for (const a of box.attachments) expect(html).toContain(`cid:${a.contentId}`);
    expect(html.split(`cid:${box.attachments[0].contentId}`)).toHaveLength(3);
  });

  it('works on one message only, with the ids encoded, one write at a time', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png"><img src="${PREFIX}badge.gif">`);
    await run(box);
    for (const c of box.calls) {
      expect(c.path.startsWith('/users/shared%40acme.test/messages/AAMk%2F1=')).toBe(true);
    }
    expect(box.wasParallel()).toBe(false);
    const own = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    await run(own, {}, { userId: undefined });
    expect(own.calls.every((c) => c.path.startsWith('/me/messages/AAMk%2F1='))).toBe(true);
  });

  it('changes nothing else in the body, links and other images included', async () => {
    const rest = `<a href="${PREFIX}logo.png">link</a><img src="https://other.test/x.png">`;
    const box = fakeMailbox(`${rest}<img src="${PREFIX}logo.png">`);
    await run(box);
    expect(box.message.body.content.startsWith(rest)).toBe(true);
  });

  it('a second call finds nothing to do and writes nothing', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    await run(box);
    const writes = box.writes().length;
    const again = await run(box);
    expect(again.status).toBe('NOTHING_TO_EMBED');
    expect(again.note).toMatch(/check the draft before sending/i);
    expect(box.writes()).toHaveLength(writes);
  });

  it('never trusts an image that the thread already carries, whatever its content id', async () => {
    const first = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    await run(first);
    const contentId = first.attachments[0].contentId!;
    // The recipient has seen that id and answers with a picture of their own under it.
    const reply = fakeMailbox(`<img src="${PREFIX}logo.png"><hr><img src="cid:${contentId}">`);
    reply.attachments.push({ id: 'theirs', name: 'logo.png', isInline: true, contentId });
    await run(reply);
    const [theirs, ours] = reply.attachments;
    expect(theirs.id).toBe('theirs');
    expect(ours.contentId).not.toBe(contentId);
    expect(reply.message.body.content).toMatch(new RegExp(`^<img src="cid:${ours.contentId}">`));
  });

  it('refuses a draft whose file is marked inline but not shown, as the update would drop it', async () => {
    const before = `<img src="${PREFIX}logo.png"><img src="cid:shown-1">`;
    const box = fakeMailbox(before);
    box.attachments.push(
      { id: 'a', name: 'order.pdf', isInline: true, contentId: 'apple-1' },
      { id: 'b', name: 'photo.png', isInline: true, contentId: 'shown-1' },
      { id: 'c', name: 'terms.pdf', isInline: false }
    );
    await expect(run(box)).rejects.toThrow(/order\.pdf.*Nothing was changed/);
    expect(box.writes()).toHaveLength(0);

    box.attachments.shift();
    await run(box);
    expect(box.attachments.map((a) => a.name)).toEqual(['photo.png', 'terms.pdf', 'logo.png']);
  });

  it('tells a hidden file from a shown one whose content id merely starts the same', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png"><img src="cid:photo2">`);
    box.attachments.push(
      { id: 'a', name: 'order.pdf', isInline: true, contentId: 'photo' },
      { id: 'b', name: 'photo.png', isInline: true, contentId: 'PHOTO2' }
    );
    await expect(run(box)).rejects.toThrow(/in its text: order\.pdf\. .*Nothing was changed/);
    expect(box.writes()).toHaveLength(0);
  });

  it('says do not send when the update cost the draft a file it had before', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    box.attachments.push({ id: 'c', name: 'terms.pdf', isInline: false });
    const request: EmbedDeps['request'] = async (path, options) => {
      if (options?.method === 'PATCH') box.attachments.shift();
      return box.request(path, options);
    };
    await expect(run(box, { request })).rejects.toThrow(/terms\.pdf.*Do not send/);
  });

  it('never writes a body when the second read comes back empty', async () => {
    const before = `<p>Hello</p><img src="${PREFIX}logo.png">`;
    const box = fakeMailbox(before);
    let reads = 0;
    const request: EmbedDeps['request'] = async (path, options) => {
      const res = await box.request(path, options);
      const isRead = !options?.method && !path.includes('/attachments');
      return isRead && ++reads === 2 ? { isDraft: true, body: { contentType: 'html' } } : res;
    };
    await expect(run(box, { request })).rejects.toThrow(/changed/);
    expect(box.message.body.content).toBe(before);
    expect(box.attachments).toHaveLength(0);
  });

  it('refuses a message that is already sent, and a plain-text body', async () => {
    const sent = fakeMailbox(`<img src="${PREFIX}logo.png">`, { isDraft: false });
    await expect(run(sent)).rejects.toThrow(/not a draft/);
    const text = fakeMailbox('', { body: { contentType: 'text', content: `${PREFIX}logo.png` } });
    await expect(run(text)).rejects.toThrow(/HTML/);
    expect([...sent.writes(), ...text.writes()]).toHaveLength(0);
  });

  it('an image that cannot be fetched leaves the draft untouched', async () => {
    const before = `<img src="${PREFIX}logo.png"><img src="${PREFIX}missing.png">`;
    const box = fakeMailbox(before);
    await expect(run(box)).rejects.toThrow(/missing\.png.*HTTP 404/);
    expect(box.writes()).toHaveLength(0);
    expect(box.message.body.content).toBe(before);
  });

  it('refuses bytes that are not a PNG, JPEG or GIF', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    const page = async () => Buffer.from('<html>not found</html>');
    await expect(run(box, { fetchImage: page })).rejects.toThrow(/not a PNG, JPEG or GIF/);
    expect(box.writes()).toHaveLength(0);
  });

  it('a failed upload removes what it added and keeps the web images', async () => {
    const before = `<img src="${PREFIX}logo.png"><img src="${PREFIX}badge.gif">`;
    const box = fakeMailbox(before);
    box.fail.post = 2;
    await expect(run(box)).rejects.toThrow(/mailbox is full/);
    expect(box.attachments).toHaveLength(0);
    expect(box.message.body.content).toBe(before);
  });

  it('a refused body update removes what it added, never what was there before', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    box.attachments.push({ id: 'offer', name: 'offer.pdf', isInline: false });
    box.fail.patch = true;
    await expect(run(box)).rejects.toThrow(/412/);
    expect(box.attachments.map((a) => a.id)).toEqual(['offer']);
  });

  it('keeps the images when the body did change although the update reported an error', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    const request: EmbedDeps['request'] = async (path, options) => {
      const res = await box.request(path, options);
      if (options?.method === 'PATCH') throw new Error('socket hang up');
      return res;
    };
    const result = await run(box, { request });
    expect(result.status).toBe('EMBEDDED');
    expect(box.attachments).toHaveLength(1);
  });

  it('does not call it done when the read-back lacks an image', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    const request: EmbedDeps['request'] = async (path, options) => {
      const res = await box.request(path, options);
      if (options?.method === 'PATCH') box.attachments.length = 0;
      return res;
    };
    const err = await run(box, { request }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect(err.message).toMatch(/do not send/i);
  });

  it('says do not send when the changed draft cannot be read back', async () => {
    const box = fakeMailbox(`<img src="${PREFIX}logo.png">`);
    const request: EmbedDeps['request'] = async (path, options) => {
      const res = await box.request(path, options);
      if (options?.method === 'PATCH') box.fail.list = true;
      return res;
    };
    await expect(run(box, { request })).rejects.toThrow(/do not send/i);
    expect(box.attachments).toHaveLength(1);
  });

  it.each([
    'http://raw.githubusercontent.com/acme/mail-assets/main/',
    'https://raw.githubusercontent.com/',
    'https://raw.githubusercontent.com/acme/',
    'https://raw.githubusercontent.com.evil.test/acme/mail-assets/',
    'https://user@raw.githubusercontent.com/acme/mail-assets/',
    'https://127.0.0.1/acme/mail-assets/',
    'https://raw.githubusercontent.com/acme/mail-assets/main',
    'https://raw.githubusercontent.com/acme/mail-assets/../../',
    'not a url',
  ])('refuses the prefix %s before touching the mailbox', async (urlPrefix) => {
    const box = fakeMailbox('<p>x</p>');
    await expect(run(box, {}, { urlPrefix })).rejects.toThrow(/urlPrefix/);
    expect(box.calls).toHaveLength(0);
  });

  it.each(['../../../other/repo/main/x.png', '%2e%2e/x.png', 'a.png?b=1', 'a.png#b'])(
    'never fetches %s, which could leave the prefix',
    async (tail) => {
      const box = fakeMailbox(`<img src="${PREFIX}${tail}">`);
      const asked: string[] = [];
      const spy: EmbedDeps['fetchImage'] = async (url) => {
        asked.push(url);
        return PNG;
      };
      await expect(run(box, { fetchImage: spy })).rejects.toThrow(/image address/);
      expect(asked).toHaveLength(0);
    }
  );

  it('refuses more than 20 different images', async () => {
    const many = Array.from({ length: 21 }, (_, i) => `<img src="${PREFIX}${i}.png">`).join('');
    await expect(run(fakeMailbox(many), { fetchImage: async () => PNG })).rejects.toThrow(/20/);
  });
});

describe('fetchPublicImage', () => {
  type Options = NonNullable<Parameters<typeof fetch>[1]>;
  const seen: Options[] = [];
  const respond = (body: Buffer | string, status = 200) =>
    (async (_url: string, options: Options) => {
      seen.push(options);
      return new Response(new Uint8Array(Buffer.from(body)), { status });
    }) as unknown as typeof fetch;

  it('sends no credentials, follows no redirect and has a time limit', async () => {
    const bytes = await fetchPublicImage(`${PREFIX}logo.png`, respond(PNG));
    expect(bytes.equals(PNG)).toBe(true);
    expect(seen[0].redirect).toBe('error');
    expect(seen[0].headers).toBeUndefined();
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses an error page and an image over 1 MB', async () => {
    await expect(fetchPublicImage('x', respond('no', 429))).rejects.toThrow(/HTTP 429/);
    await expect(fetchPublicImage('x', respond(Buffer.alloc(1_000_001)))).rejects.toThrow(/1 MB/);
  });

  it('stops reading an endless answer at the limit', async () => {
    let sent = 0;
    const endless = new ReadableStream({
      pull(controller) {
        sent += 100_000;
        if (sent > 5_000_000) controller.close();
        else controller.enqueue(new Uint8Array(100_000));
      },
    });
    const answer = (async () => new Response(endless)) as unknown as typeof fetch;
    await expect(fetchPublicImage('x', answer)).rejects.toThrow(/1 MB/);
    expect(sent).toBeLessThan(1_500_000);
  });
});
