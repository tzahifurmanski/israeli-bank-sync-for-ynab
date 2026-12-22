/**
 * Israeli Banks MCP Server — tool definitions and CallTool dispatch.
 *
 * Extracted from index.ts so this logic is testable without connecting a
 * stdio transport (index.ts's `main()` connects to stdio at module load and
 * cannot be exercised in a unit test). See index.ts for the thin bootstrap
 * that wires this module to the MCP `Server`.
 */

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { israelDayEndMs, israelDayStartMs } from './israel-day.js';
import { assertSafeOpName } from './op-name.js';
import { ScraperClient } from './scraper-client.js';
import type { ProviderType } from './types.js';

/** Tool definitions */
export const TOOLS: Tool[] = [
  {
    name: 'israeli_banks_list_providers',
    annotations: {
      title: 'List the scraper library’s providers',
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      'List every Israeli bank and credit card provider the israeli-bank-scrapers library knows, with the credential fields each needs. This server can fetch from any of them; the standalone app syncs only some of them (its README lists which).',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'israeli_banks_fetch_transactions',
    annotations: {
      title: 'Fetch bank transactions (real sign-in)',
      // Not read-only: the sign-in itself acts on the account (DECISIONS #148). Not destructive:
      // no transaction or setting at the bank changes.
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    description:
      'Fetch transactions from an Israeli bank or credit card provider. Returns, per account, the accountNumber, the balance (absent when the provider gives none, as with Isracard and Amex) and the transactions, each with its description, status (completed or pending) and chargedAmount in currency units (negative = money out). For most providers a transaction date is an ISO instant at local midnight on this machine, so its UTC date can read one day early; OneZero and Behatsdaa give the date in their own form. Reads the credentials from 1Password on every call, which can bring up a 1Password prompt. The browser is hidden for every provider unless the server runs with ISRAELI_BANKS_SHOW_BROWSER=true, which is needed to type an SMS code or to pass the Cloudflare check Isracard and Amex can show. Not read-only: each call is a real sign-in, which can send an SMS code, lock the account after a rejected sign-in, or trigger an IP-level bot block (Isracard/Amex block automation for days). It changes no transaction or setting at the bank. Do not call it in a loop.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          description:
            'The provider to fetch from. Use israeli_banks_list_providers to see available options.',
          enum: [
            'hapoalim',
            'leumi',
            'discount',
            'mercantile',
            'mizrahi',
            'otsarHahayal',
            'beinleumi',
            'union',
            'visaCal',
            'max',
            'isracard',
            'amex',
            'oneZero',
            'massad',
            'yahav',
            'behatsdaa',
            'beyahadBishvilha',
          ],
        },
        startDate: {
          type: 'string',
          description: 'Start date for transactions, as an Israel calendar date (YYYY-MM-DD)',
        },
        endDate: {
          type: 'string',
          description:
            'Optional: End date as an Israel calendar date (YYYY-MM-DD), INCLUSIVE (end of that Israel day). Defaults to now.',
        },
        itemName: {
          type: 'string',
          description:
            'Optional: Custom 1Password item name for credentials. Use this when you have multiple accounts for the same provider (e.g., "Isracard-Sam" instead of default "Isracard").',
        },
      },
      required: ['provider', 'startDate'],
    },
  },
];

/** Input types for tools */
interface FetchTransactionsInput {
  provider: ProviderType;
  startDate: string;
  endDate?: string;
  itemName?: string;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Reject any shape but STRICT `YYYY-MM-DD` (free-text dates, ISO datetimes, `2024-1-5`) and any
 * impossible date (`2024-02-30`), which `new Date()` would otherwise accept — shared by
 * `parseDate`/`parseEndDate` so the two never validate differently.
 */
function assertValidYmd(dateStr: string): void {
  if (!YMD.test(dateStr)) {
    throw new Error(`Invalid date format: ${dateStr}. Expected YYYY-MM-DD.`);
  }
  const probe = new Date(`${dateStr}T00:00:00.000Z`);
  if (isNaN(probe.getTime()) || probe.toISOString().slice(0, 10) !== dateStr) {
    throw new Error(`Invalid date format: ${dateStr}. Expected YYYY-MM-DD.`);
  }
}

/**
 * Parse a STRICT `YYYY-MM-DD` string as the START of that Israel calendar day (validated by
 * `assertValidYmd`).
 * Israel wall-clock (not UTC midnight) because the scrapers stamp rows with the host's local
 * midnight and filter on those instants — a UTC bound dropped the range's first day.
 */
export function parseDate(dateStr: string): Date {
  assertValidYmd(dateStr);
  return new Date(israelDayStartMs(dateStr));
}

/**
 * Same validation as `parseDate`, returning the LAST millisecond of that Israel day — the
 * scraper filters `txnDate <= endDate`, so a start-of-day bound would drop the whole last day.
 */
export function parseEndDate(dateStr: string): Date {
  assertValidYmd(dateStr);
  return new Date(israelDayEndMs(dateStr));
}

/**
 * Minimal interface `handleToolCall` needs from a scraper client instance —
 * lets a hand-rolled stub satisfy it in tests without constructing a real
 * `ScraperClient`.
 */
export type FetchTransactionsClient = Pick<ScraperClient, 'fetchTransactions'>;

/**
 * Handle a single CallTool request for this server's tools.
 *
 * @param client - Scraper client used to fetch transactions (only `fetchTransactions` is needed)
 * @param name - The tool name from the CallTool request
 * @param args - The tool arguments from the CallTool request
 */
export async function handleToolCall(
  client: FetchTransactionsClient,
  name: string,
  args: unknown
): Promise<CallToolResult> {
  try {
    switch (name) {
      case 'israeli_banks_list_providers': {
        const providers = ScraperClient.getSupportedProviders();
        const providerInfo = providers.map((provider) => ({
          provider,
          credentialFields: ScraperClient.getCredentialFields(provider),
        }));
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(providerInfo, null, 2),
            },
          ],
        };
      }

      case 'israeli_banks_fetch_transactions': {
        const input = args as FetchTransactionsInput;

        if (!input.provider) {
          throw new Error('provider is required');
        }
        if (!input.startDate) {
          throw new Error('startDate is required');
        }
        if (input.itemName !== undefined) {
          if (typeof input.itemName !== 'string') {
            throw new Error('itemName must be a string');
          }
          assertSafeOpName('item', input.itemName);
        }

        const startDate = parseDate(input.startDate);
        const endDate = input.endDate ? parseEndDate(input.endDate) : undefined;

        const result = await client.fetchTransactions(
          input.provider,
          startDate,
          endDate,
          input.itemName
        );

        if (!result.success) {
          return {
            content: [
              {
                type: 'text',
                text: `Error fetching transactions: ${result.errorMessage} (${result.errorType})`,
              },
            ],
            isError: true,
          };
        }

        // Format the result for readability
        const summary = {
          success: true,
          accountCount: result.accounts.length,
          accounts: result.accounts.map((account) => ({
            accountNumber: account.accountNumber,
            balance: account.balance,
            transactionCount: account.txns.length,
            transactions: account.txns,
          })),
        };

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(summary, null, 2),
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [
        {
          type: 'text',
          text: `Error: ${message}`,
        },
      ],
      isError: true,
    };
  }
}
