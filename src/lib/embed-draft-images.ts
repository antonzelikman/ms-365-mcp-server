import { createHash } from 'crypto';

/**
 * Turns web images in an unsent draft into inline (cid) attachments, so that mail clients which
 * block remote content still show them. Only images under the caller's urlPrefix are touched.
 *
 * The order matters: fetch everything, attach, then change the body. Until the body is changed the
 * draft still points at the web images, so a failure leaves a mail that looks the way it did.
 */

/** Public file hosts an image may come from. No credentials are ever sent to them. */
const IMAGE_HOSTS = ['raw.githubusercontent.com'];
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 1_000_000;
const FETCH_TIMEOUT_MS = 10_000;
/** Letters, digits, dot, slash, underscore and hyphen: nothing that can be encoded or escape. */
const PLAIN_PATH = /^[\w./-]+$/;

export class EmbedError extends Error {}

interface RequestOptions {
  method?: string;
  body?: string;
}

export interface EmbedDeps {
  /** A Graph call: path relative to the version root, parsed JSON back, throws on an HTTP error. */
  request: (path: string, options?: RequestOptions) => Promise<unknown>;
  fetchImage: (url: string) => Promise<Buffer>;
}

export interface EmbedInput {
  /** Mailbox (id or address). Left out: the signed-in user's own. */
  userId?: string;
  messageId: string;
  urlPrefix: string;
}

export interface EmbedResult {
  status: 'EMBEDDED' | 'NOTHING_TO_EMBED';
  images: Array<{ contentId: string; name: string; bytes: number; reused: boolean }>;
}

interface Message {
  isDraft?: boolean;
  body?: { contentType?: string; content?: string };
}

interface Attachment {
  id: string;
  isInline?: boolean;
  contentId?: string | null;
}

interface Picture {
  url: string;
  name: string;
  contentId: string;
  contentType: string;
  bytes: Buffer;
}

export async function fetchPublicImage(
  url: string,
  fetchFn: typeof fetch = fetch
): Promise<Buffer> {
  const response = await fetchFn(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) {
    throw new Error('larger than 1 MB');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('larger than 1 MB');
  return bytes;
}

export async function embedDraftImages(input: EmbedInput, deps: EmbedDeps): Promise<EmbedResult> {
  const { urlPrefix } = input;
  checkPrefix(urlPrefix);
  const owner = input.userId ? `/users/${segment(input.userId)}` : '/me';
  const messagePath = `${owner}/messages/${segment(input.messageId)}`;
  const readDraft = () => readHtmlDraft(messagePath, deps);

  const urls = remoteImages(await readDraft(), urlPrefix);
  if (urls.length === 0) return { status: 'NOTHING_TO_EMBED', images: [] };
  if (urls.length > MAX_IMAGES) {
    throw new EmbedError(
      `The draft has ${urls.length} images under urlPrefix; the limit is ${MAX_IMAGES}. Nothing was changed.`
    );
  }
  const pictures = await Promise.all(urls.map((url) => load(url, urlPrefix, deps)));

  const present = new Set(
    (await listAttachments(messagePath, deps)).filter((a) => a.isInline).map((a) => a.contentId)
  );
  const added: string[] = [];
  const images: EmbedResult['images'] = [];
  try {
    // One at a time: Exchange refuses parallel changes to the same message.
    for (const picture of pictures) {
      const reused = present.has(picture.contentId);
      if (!reused) {
        added.push(await attach(messagePath, picture, deps));
        present.add(picture.contentId);
      }
      const { contentId, name, bytes } = picture;
      images.push({ contentId, name, bytes: bytes.length, reused });
    }
    // Read again, so that an edit made during the uploads is not overwritten.
    const content = pointAt(await readDraft(), urlPrefix, pictures);
    await deps.request(messagePath, {
      method: 'PATCH',
      body: JSON.stringify({ body: { contentType: 'html', content } }),
    });
  } catch (error) {
    // A call can fail after the mailbox has made the change, so look before removing anything.
    const html = await readDraft().catch(() => undefined);
    if (html === undefined) {
      throw new EmbedError(
        `${reason(error)}. The draft could not be read back: do not send it before its images are checked.`
      );
    }
    if (remoteImages(html, urlPrefix).length > 0) {
      for (const id of added) {
        await deps
          .request(`${messagePath}/attachments/${segment(id)}`, { method: 'DELETE' })
          .catch(() => undefined);
      }
      throw new EmbedError(`${reason(error)}. The draft still shows its web images.`);
    }
  }

  await verify(messagePath, urlPrefix, pictures, deps);
  return { status: 'EMBEDDED', images };
}

async function verify(
  messagePath: string,
  urlPrefix: string,
  pictures: Picture[],
  deps: EmbedDeps
): Promise<void> {
  let missing: string[];
  try {
    const html = await readHtmlDraft(messagePath, deps);
    const inline = new Set(
      (await listAttachments(messagePath, deps)).filter((a) => a.isInline).map((a) => a.contentId)
    );
    missing = [
      ...remoteImages(html, urlPrefix),
      ...pictures
        .filter((p) => !inline.has(p.contentId) || !html.includes(`cid:${p.contentId}`))
        .map((p) => p.name),
    ];
  } catch (error) {
    throw new EmbedError(
      `The images were added but could not be read back (${reason(error)}). Do not send the draft before its images are checked.`
    );
  }
  if (missing.length > 0) {
    throw new EmbedError(
      `The read-back lacks ${missing.join(', ')}. Do not send the draft: it would show broken images.`
    );
  }
}

async function readHtmlDraft(messagePath: string, deps: EmbedDeps): Promise<string> {
  const message = (await deps.request(`${messagePath}?$select=isDraft,body`)) as Message;
  if (message.isDraft !== true) {
    throw new EmbedError('The message is not a draft. Nothing was changed.');
  }
  if (message.body?.contentType?.toLowerCase() !== 'html') {
    throw new EmbedError('The draft has no HTML body. Nothing was changed.');
  }
  return message.body.content ?? '';
}

async function listAttachments(messagePath: string, deps: EmbedDeps): Promise<Attachment[]> {
  const found: Attachment[] = [];
  let path: string | undefined =
    `${messagePath}/attachments?$select=id,isInline,microsoft.graph.fileAttachment/contentId`;
  while (path) {
    const page = (await deps.request(path)) as {
      value?: Attachment[];
      '@odata.nextLink'?: string;
    };
    if (!Array.isArray(page.value)) throw new Error('The attachment list could not be read');
    found.push(...page.value);
    path = page['@odata.nextLink']?.replace(/^https:\/\/[^/]+\/[^/]+/, '');
  }
  return found;
}

async function attach(messagePath: string, picture: Picture, deps: EmbedDeps): Promise<string> {
  const saved = (await deps.request(`${messagePath}/attachments`, {
    method: 'POST',
    body: JSON.stringify({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: picture.name,
      contentType: picture.contentType,
      contentId: picture.contentId,
      isInline: true,
      contentBytes: picture.bytes.toString('base64'),
    }),
  })) as Attachment;
  return saved.id;
}

async function load(url: string, urlPrefix: string, deps: EmbedDeps): Promise<Picture> {
  const rest = url.slice(urlPrefix.length);
  if (!PLAIN_PATH.test(rest) || rest.includes('..')) {
    throw new EmbedError(`The image address ${url} is not a plain file path. Nothing was changed.`);
  }
  let bytes: Buffer;
  try {
    bytes = await deps.fetchImage(url);
  } catch (error) {
    throw new EmbedError(`${url} could not be fetched (${reason(error)}). Nothing was changed.`);
  }
  const contentType = imageType(bytes);
  if (!contentType) {
    throw new EmbedError(`${url} is not a PNG, JPEG or GIF. Nothing was changed.`);
  }
  const name = rest.split('/').pop()!;
  // Named after the content: the same image gets the same id in every draft, also in a reply that
  // already carries it from the quoted mail.
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const contentId = `${name.replace(/\.\w+$/, '').replace(/[^\w-]/g, '-')}-${hash}`;
  return { url, name, contentId, contentType, bytes };
}

function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  return undefined;
}

/** Calls `change` with the address of every img tag under the prefix and puts its answer there. */
function mapImages(html: string, urlPrefix: string, change: (url: string) => string): string {
  return html.replace(
    /(<img\b[^>]*?\ssrc\s*=\s*)("[^"]*"|'[^']*')/gi,
    (tag, before: string, quoted: string) => {
      const url = quoted.slice(1, -1).trim();
      return url.startsWith(urlPrefix) ? `${before}"${change(url)}"` : tag;
    }
  );
}

function remoteImages(html: string, urlPrefix: string): string[] {
  const urls = new Set<string>();
  mapImages(html, urlPrefix, (url) => {
    urls.add(url);
    return url;
  });
  return [...urls];
}

function pointAt(html: string, urlPrefix: string, pictures: Picture[]): string {
  const ids = new Map(pictures.map((p) => [p.url, p.contentId]));
  return mapImages(html, urlPrefix, (url) => (ids.has(url) ? `cid:${ids.get(url)}` : url));
}

function checkPrefix(urlPrefix: string): void {
  let url: URL | undefined;
  try {
    url = new URL(urlPrefix);
  } catch {
    // Reported below.
  }
  const ok =
    url &&
    url.href === urlPrefix &&
    url.protocol === 'https:' &&
    IMAGE_HOSTS.includes(url.host) &&
    !url.username &&
    PLAIN_PATH.test(url.pathname) &&
    /^\/[^/]+\/[^/]+\/(.*\/)?$/.test(url.pathname);
  if (!ok) {
    throw new EmbedError(
      `urlPrefix must be an https folder address in one repository on ${IMAGE_HOSTS.join(' or ')}, ending with "/". Nothing was changed.`
    );
  }
}

/** Graph ids are base64 and keep their "=" in a path. */
function segment(value: string): string {
  return encodeURIComponent(value).replace(/%3D/g, '=');
}

function reason(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/\.\s*(Nothing was changed\.)?$/, '')
    : String(error);
}
