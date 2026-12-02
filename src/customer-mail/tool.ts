/** The `send-customer-mail` MCP tool: connects the connector's Graph client to send.ts. */
import { z } from 'zod';
import type { UtilityTool } from '../graph-tools.js';
import logger from '../logger.js';
import { getRequestTokens } from '../request-context.js';
import { DATA_DIR_ENV } from './data.js';
import { inputShape } from './input.js';
import type { GraphPort } from './mailbox.js';
import { sendCustomerMail, type CustomerMailResult } from './send.js';

const TOOL_FAILURES: CustomerMailResult['verdict'][] = ['FAILED', 'SENT_BROKEN', 'SEND_UNVERIFIED'];
// A server without its data or signature is broken, even though the answer reads as an escalation.
const BROKEN_SERVER = ['MISSING_COMPANY_DATA', 'MISSING_SIGNATURE_ASSETS'];

const reply = (body: object, isError: boolean) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(body, null, 2) }],
  isError,
});

export const customerMailTool: UtilityTool = {
  name: 'send-customer-mail',
  method: 'POST',
  path: 'tool:send-customer-mail',
  description:
    'Send a customer mail from the configured shared mailbox the safe way (use this, not the generic send tools, for customer mail). Give structured plain-text parts; the tool adds greeting, closing and the approved signature with inline images, checks the rules (no clock promises, no internal logistics trouble, one apology per thread, no repeat without news, answer first, the customer’s language) and verifies the sent copy. dryrun is true unless you pass the boolean false. Read verdict and next in the answer; ESCALATE means no mail may go and a person must decide.',
  readOnlyHint: false,
  openWorldHint: true,
  // A dropped "CC" or "dry_run" would change who gets the mail, or whether it goes.
  strictInput: true,
  buildSchema: (ctx) => ({
    ...inputShape,
    ...(ctx.multiAccount
      ? {
          account: z
            .string()
            .optional()
            .describe('Signed-in account with access to the shared mailbox (see list-accounts).'),
        }
      : {}),
  }),
  execute: async (params, { graphClient, authManager }) => {
    const { account, ...input } = params;
    let accessToken: string | undefined;
    try {
      if (authManager && !authManager.isOAuthModeEnabled() && !getRequestTokens()) {
        accessToken = await authManager.getTokenForAccount(account as string | undefined);
      }
    } catch (error) {
      return reply({ verdict: 'FAILED', sent: false, error: (error as Error).message }, true);
    }

    // makeRequest, unlike graphRequest, never writes request bodies to the log; quiet hides URLs.
    const graph: GraphPort = {
      request: (path, options = {}) =>
        graphClient.makeRequest(path, {
          method: options.method ?? 'GET',
          headers: options.headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          accessToken,
          // A real send leaves exactly one line in the log, a dry run none.
          quiet: true,
        }),
    };

    try {
      const result = await sendCustomerMail(input, {
        graph,
        now: () => new Date(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        log: { info: (line) => logger.info(line), error: (line) => logger.error(line) },
        dataDir: process.env[DATA_DIR_ENV],
      });
      const broken = result.findings.some((f) => BROKEN_SERVER.includes(f.code));
      return reply(result, broken || TOOL_FAILURES.includes(result.verdict));
    } catch (error) {
      // Not expected: Graph and data failures are handled inside.
      logger.error(`customer-mail crashed: ${(error as Error).message}`);
      return reply(
        {
          verdict: 'FAILED',
          error: (error as Error).message,
          next: 'Look in Sent Items of the shared mailbox before doing anything else, and report this.',
        },
        true
      );
    }
  },
};
