import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type AuthManager from '../src/auth.js';
import GraphClient from '../src/graph-client.js';
import {
  buildDiscoverySearchIndex,
  registerGraphTools,
  scoreDiscoveryQuery,
  UTILITY_TOOLS,
} from '../src/graph-tools.js';
import logger from '../src/logger.js';
import { describeUtilityToolSchema } from '../src/lib/tool-schema.js';
import { FakeMailbox } from './helpers/fake-mailbox.js';
import { CUSTOMER, makePack, removePacks } from './helpers/fake-pack.js';

vi.mock('../src/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/generated/client.js', () => ({ api: { endpoints: [] } }));

const tool = UTILITY_TOOLS.find((t) => t.name === 'send-customer-mail')!;

const packDir = makePack();
afterAll(removePacks);
afterEach(() => vi.unstubAllEnvs());

let box: FakeMailbox;
let requests: Array<{ path: string; options: any }>;
let graphClient: GraphClient;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('MS365_MCP_CUSTOMER_MAIL_DIR', packDir);
  box = new FakeMailbox();
  box.add({
    id: 'c1',
    from: CUSTOMER,
    html: '<p>Hej,</p><p>Vad händer med vår beställning? Vi vill gärna veta när den kommer.</p>',
  });
  requests = [];
  graphClient = {
    // The shape of GraphClient.makeRequest: a JSON string body, an optional account token.
    makeRequest: vi.fn(async (path: string, options: any) => {
      requests.push({ path, options });
      return box.request(path, {
        ...options,
        body: options.body === undefined ? undefined : JSON.parse(options.body),
      });
    }),
  } as unknown as GraphClient;
});

const input = {
  thread: 'c1',
  to: [CUSTOMER],
  language: 'sv',
  kind: 'answer',
  parts: { answer: 'Paketet har hämtats av transportören.' },
  new_fact: true,
  new_fact_note: 'Paketet är hämtat',
};

const call = async (params: Record<string, unknown>, authManager?: AuthManager) => {
  const response = await tool.execute(params, {
    graphClient,
    authManager,
    multiAccount: Boolean(authManager),
    accountNames: [],
  });
  const item = response.content[0] as { text: string };
  return { isError: response.isError, body: JSON.parse(item.text) };
};

describe('send-customer-mail registration', () => {
  const names = (readOnly: boolean) => {
    const tool = vi.fn();
    const registerTool = vi.fn();
    registerGraphTools({ tool, registerTool } as unknown as McpServer, graphClient, readOnly);
    return [...tool.mock.calls, ...registerTool.mock.calls].map((c) => c[0]);
  };

  it('is a write tool, absent from a read-only server', () => {
    expect(tool.readOnlyHint).toBe(false);
    expect(names(false)).toContain('send-customer-mail');
    expect(names(true)).not.toContain('send-customer-mail');
  });

  it('is found in discovery mode and describes its parameters', () => {
    const index = buildDiscoverySearchIndex(new Map(), UTILITY_TOOLS);
    expect(scoreDiscoveryQuery('send customer mail', index)[0].id).toBe('send-customer-mail');
    const schema = describeUtilityToolSchema(tool, {
      graphClient,
      multiAccount: false,
      accountNames: [],
    });
    const required = schema.parameters.filter((p) => p.required).map((p) => p.name);
    expect(required.sort()).toEqual(['kind', 'language', 'new_fact', 'parts', 'to']);
    expect(schema.parameters.map((p) => p.name)).toContain('dryrun');
  });
});

describe('send-customer-mail execution', () => {
  it('previews by default and is not an error', async () => {
    const { isError, body } = await call(input);
    expect(isError).toBe(false);
    expect(body.verdict).toBe('DRYRUN_OK');
    expect(box.writes).toEqual([]);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('returns a stopped mail as a result to act on, not as a tool error', async () => {
    const { isError, body } = await call({ ...input, parts: { answer: '' } });
    expect(isError).toBe(false);
    expect(body.verdict).toBe('ESCALATE');
    expect(body.alert.message).toContain('Nothing went to the customer.');
  });

  it('refuses loudly when the server has no company data', async () => {
    vi.stubEnv('MS365_MCP_CUSTOMER_MAIL_DIR', '');
    const { isError, body } = await call({ ...input, dryrun: false });
    expect(isError).toBe(true);
    expect(body.verdict).toBe('ESCALATE');
    expect(body.findings[0].code).toBe('MISSING_COMPANY_DATA');
    expect(requests).toEqual([]);
  });

  it('marks bad input as a tool error', async () => {
    const { isError, body } = await call({ ...input, dryrun: 'false' });
    expect(isError).toBe(true);
    expect(body.verdict).toBe('FAILED');
  });

  it('sends through the Graph client and logs one line', async () => {
    const { isError, body } = await call({ ...input, dryrun: false });
    expect(isError).toBe(false);
    expect(body.verdict).toBe('SENT');
    const send = requests.find((r) => r.path.endsWith('/send'))!;
    expect(send.options.method).toBe('POST');
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.info).mock.calls[0][0]).toContain('customer-mail SENT');
  });

  it('uses the chosen account’s token on every request', async () => {
    const authManager = {
      isOAuthModeEnabled: () => false,
      getTokenForAccount: vi.fn(async () => 'token-for-account'),
    } as unknown as AuthManager;
    const { body } = await call({ ...input, account: 'signed-in@client.test' }, authManager);
    expect(body.verdict).toBe('DRYRUN_OK');
    expect(authManager.getTokenForAccount).toHaveBeenCalledWith('signed-in@client.test');
    expect(requests.every((r) => r.options.accessToken === 'token-for-account')).toBe(true);
  });

  it('reports an account problem without touching the mailbox', async () => {
    const authManager = {
      isOAuthModeEnabled: () => false,
      getTokenForAccount: vi.fn(async () => {
        throw new Error('Multiple accounts configured');
      }),
    } as unknown as AuthManager;
    const { isError, body } = await call({ ...input, dryrun: false }, authManager);
    expect(isError).toBe(true);
    expect(body.error).toContain('Multiple accounts');
    expect(requests).toEqual([]);
  });
});

describe('through a real MCP server and Graph client', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function connect() {
    // The real client, with only the network replaced by the stand-in mailbox.
    vi.stubGlobal('fetch', async (url: string, init: Record<string, unknown>) => {
      const answer = await box.request(url.replace('https://graph.microsoft.com/v1.0', ''), {
        method: init.method as 'GET',
        headers: init.headers as Record<string, string>,
        body: init.body ? JSON.parse(init.body as string) : undefined,
      });
      return new Response(JSON.stringify(answer), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const authManager = { getToken: async () => 'token' } as unknown as AuthManager;
    const real = new GraphClient(authManager, { cloudType: 'global' } as never);
    const server = new McpServer({ name: 'test', version: '1.0.0' });
    registerGraphTools(server, real, false);
    const client = new Client({ name: 'test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  const ask = async (client: Client, args: Record<string, unknown>) => {
    const response = await client.callTool({ name: 'send-customer-mail', arguments: args });
    return { response, text: (response.content as Array<{ text: string }>)[0].text };
  };

  it('refuses a misspelt field instead of silently dropping it', async () => {
    const client = await connect();
    const { response, text } = await ask(client, {
      ...input,
      CC: ['x@client.test'],
      dryrun: false,
    });
    expect(response.isError).toBe(true);
    expect(text).toContain('CC');
    expect(box.writes).toEqual([]);
  });

  it('logs nothing on a dry run and exactly one line on a send', async () => {
    const client = await connect();
    vi.mocked(logger.info).mockClear();
    expect((await ask(client, input)).text).toContain('DRYRUN_OK');
    expect(logger.info).not.toHaveBeenCalled();
    expect((await ask(client, { ...input, dryrun: false })).text).toContain('"verdict": "SENT"');
    expect(vi.mocked(logger.info).mock.calls).toHaveLength(1);
  });
});
