/**
 * YNAB MCP Server — tool definitions and CallTool dispatch.
 *
 * Extracted from index.ts so this logic is testable without connecting a
 * stdio transport (index.ts's `main()` connects to stdio at module load and
 * cannot be exercised in a unit test). See index.ts for the thin bootstrap
 * that wires this module to the MCP `Server`.
 */

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { YnabClient } from './ynab-client.js';
import type { SaveTransaction } from './types.js';

/** Tool definitions */
export const TOOLS: Tool[] = [
  {
    name: 'ynab_get_budgets',
    annotations: {
      title: 'Get YNAB budgets',
      readOnlyHint: true,
      openWorldHint: true,
    },
    description: 'Get all budgets for the authenticated YNAB user',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'ynab_get_accounts',
    annotations: {
      title: 'Get YNAB accounts',
      readOnlyHint: true,
      openWorldHint: true,
    },
    description: 'Get all accounts for a YNAB budget',
    inputSchema: {
      type: 'object',
      properties: {
        budgetId: {
          type: 'string',
          description: 'The budget ID. Use "last-used" for the last accessed budget.',
        },
      },
      required: ['budgetId'],
    },
  },
  {
    name: 'ynab_get_categories',
    annotations: {
      title: 'Get YNAB categories',
      readOnlyHint: true,
      openWorldHint: true,
    },
    description: 'Get all categories for a YNAB budget',
    inputSchema: {
      type: 'object',
      properties: {
        budgetId: {
          type: 'string',
          description: 'The budget ID. Use "last-used" for the last accessed budget.',
        },
      },
      required: ['budgetId'],
    },
  },
  {
    name: 'ynab_get_transactions',
    annotations: {
      title: 'Get YNAB transactions',
      readOnlyHint: true,
      openWorldHint: true,
    },
    description: 'Get transactions from a YNAB budget. Can filter by account and/or date.',
    inputSchema: {
      type: 'object',
      properties: {
        budgetId: {
          type: 'string',
          description: 'The budget ID. Use "last-used" for the last accessed budget.',
        },
        accountId: {
          type: 'string',
          description: 'Optional: Filter transactions by account ID',
        },
        sinceDate: {
          type: 'string',
          description: 'Optional: Only return transactions on or after this date (YYYY-MM-DD)',
        },
      },
      required: ['budgetId'],
    },
  },
  {
    name: 'ynab_create_transactions',
    annotations: {
      title: 'Create YNAB transactions',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      'Create one or more transactions in a YNAB budget. Amounts should be in milliunits (1000 = 1 currency unit). Use import_id for idempotency. Writes to the real budget; in the app, rows are reviewed and approved by a person first - this tool has no such step.',
    inputSchema: {
      type: 'object',
      properties: {
        budgetId: {
          type: 'string',
          description: 'The budget ID. Use "last-used" for the last accessed budget.',
        },
        transactions: {
          type: 'array',
          description: 'Array of transactions to create',
          items: {
            type: 'object',
            properties: {
              account_id: {
                type: 'string',
                description: 'The account ID for this transaction',
              },
              date: {
                type: 'string',
                description: 'Transaction date in YYYY-MM-DD format',
              },
              amount: {
                type: 'number',
                description:
                  'Amount in milliunits (negative for outflow, positive for inflow). Example: -50000 = -50.00',
              },
              payee_id: {
                type: 'string',
                description:
                  'Optional: Payee ID. Use transfer_payee_id of target account to create transfers between accounts.',
              },
              payee_name: {
                type: 'string',
                description: 'Optional: Payee name (will create new payee if not found)',
              },
              category_id: {
                type: 'string',
                description: 'Optional: Category ID for this transaction',
              },
              memo: {
                type: 'string',
                description: 'Optional: Memo/note for this transaction',
              },
              cleared: {
                type: 'string',
                enum: ['cleared', 'uncleared', 'reconciled'],
                description: 'Optional: Cleared status. Defaults to "uncleared"',
              },
              approved: {
                type: 'boolean',
                description: 'Optional: Whether the transaction is approved. Defaults to false',
              },
              import_id: {
                type: 'string',
                description:
                  'Optional: Import ID for idempotency. Format: "YNAB:{amount}:{date}:{occurrence}"',
              },
            },
            required: ['account_id', 'date', 'amount'],
          },
        },
      },
      required: ['budgetId', 'transactions'],
    },
  },
  {
    name: 'ynab_get_payees',
    annotations: {
      title: 'Get YNAB payees',
      readOnlyHint: true,
      openWorldHint: true,
    },
    description: 'Get all payees for a YNAB budget',
    inputSchema: {
      type: 'object',
      properties: {
        budgetId: {
          type: 'string',
          description: 'The budget ID. Use "last-used" for the last accessed budget.',
        },
      },
      required: ['budgetId'],
    },
  },
  {
    name: 'ynab_update_transaction',
    annotations: {
      title: 'Update a YNAB transaction',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      'Update an existing transaction in a YNAB budget. Use this to update pending/scheduled transactions instead of creating duplicates. Writes to the real budget and overwrites the fields you send; in the app, rows are reviewed and approved by a person first - this tool has no such step.',
    inputSchema: {
      type: 'object',
      properties: {
        budgetId: {
          type: 'string',
          description: 'The budget ID. Use "last-used" for the last accessed budget.',
        },
        transactionId: {
          type: 'string',
          description: 'The ID of the transaction to update',
        },
        transaction: {
          type: 'object',
          description:
            'Fields to update on the transaction. import_id and account_id cannot be changed and are dropped.',
          properties: {
            date: {
              type: 'string',
              description: 'Optional: New transaction date (YYYY-MM-DD)',
            },
            amount: {
              type: 'number',
              description:
                'Optional: New amount in milliunits (negative for outflow, positive for inflow)',
            },
            payee_id: {
              type: 'string',
              description:
                'Optional: New payee ID. Use transfer_payee_id of target account to create transfers between accounts.',
            },
            payee_name: {
              type: 'string',
              description: 'Optional: New payee name',
            },
            category_id: {
              type: 'string',
              description: 'Optional: New category ID',
            },
            memo: {
              type: 'string',
              description: 'Optional: New memo',
            },
            cleared: {
              type: 'string',
              enum: ['cleared', 'uncleared', 'reconciled'],
              description: 'Optional: New cleared status',
            },
            approved: {
              type: 'boolean',
              description: 'Optional: Whether the transaction is approved',
            },
            flag_color: {
              type: ['string', 'null'],
              enum: ['red', 'orange', 'yellow', 'green', 'blue', 'purple', null],
              description: 'Optional: New flag color',
            },
            subtransactions: {
              type: 'array',
              description:
                'Optional: Split lines for this transaction. Sub-amounts must sum exactly to the transaction amount.',
              items: {
                type: 'object',
                properties: {
                  amount: {
                    type: 'number',
                    description: 'Amount in milliunits for this split line',
                  },
                  category_id: {
                    type: 'string',
                    description: 'Optional: Category ID for this split line',
                  },
                  payee_id: {
                    type: 'string',
                    description: 'Optional: Payee ID for this split line',
                  },
                  payee_name: {
                    type: 'string',
                    description: 'Optional: Payee name for this split line',
                  },
                  memo: {
                    type: 'string',
                    description: 'Optional: Memo for this split line',
                  },
                },
                required: ['amount'],
              },
            },
          },
        },
      },
      required: ['budgetId', 'transactionId', 'transaction'],
    },
  },
  {
    name: 'ynab_get_payee_transactions',
    annotations: {
      title: 'Get the transactions of a YNAB payee',
      readOnlyHint: true,
      openWorldHint: true,
    },
    description:
      'Get all transactions for a specific payee. Useful for finding the historical category used for a payee.',
    inputSchema: {
      type: 'object',
      properties: {
        budgetId: {
          type: 'string',
          description: 'The budget ID. Use "last-used" for the last accessed budget.',
        },
        payeeId: {
          type: 'string',
          description: 'The payee ID to get transactions for',
        },
        sinceDate: {
          type: 'string',
          description: 'Optional: Only return transactions on or after this date (YYYY-MM-DD)',
        },
      },
      required: ['budgetId', 'payeeId'],
    },
  },
];

/** Input types for tools */
interface GetAccountsInput {
  budgetId: string;
}

interface GetCategoriesInput {
  budgetId: string;
}

interface GetTransactionsInput {
  budgetId: string;
  accountId?: string;
  sinceDate?: string;
}

interface CreateTransactionsInput {
  budgetId: string;
  transactions: SaveTransaction[];
}

interface UpdateTransactionInput {
  budgetId: string;
  transactionId: string;
  /** Not `Partial<SaveTransaction>` — arbitrary keys (e.g. `import_id`, `account_id`)
   *  can arrive here since the MCP SDK only validates the envelope, not this shape.
   *  `pickUpdatableFields` is what actually restricts what reaches the client. */
  transaction: Record<string, unknown>;
}

/**
 * Fields YNAB allows changing on an EXISTING transaction. Deliberately excludes
 * `import_id` (YNAB ignores/ rejects changes to it) and `account_id` (immutable on
 * an existing transaction) — and drops any key the caller sends that isn't in this
 * list, since `handleToolCall` forwards `input.transaction` from an untyped MCP
 * call where only the envelope (not this object's shape) is SDK-validated.
 */
const UPDATABLE_TRANSACTION_KEYS = [
  'date',
  'amount',
  'payee_id',
  'payee_name',
  'category_id',
  'memo',
  'cleared',
  'approved',
  'flag_color',
  'subtransactions',
] as const;

function pickUpdatableFields(
  input: Record<string, unknown>
): Partial<Omit<SaveTransaction, 'account_id'>> {
  const out: Record<string, unknown> = {};
  for (const key of UPDATABLE_TRANSACTION_KEYS) {
    if (key in input) {
      out[key] = input[key];
    }
  }
  return out;
}

interface GetPayeesInput {
  budgetId: string;
}

interface GetPayeeTransactionsInput {
  budgetId: string;
  payeeId: string;
  sinceDate?: string;
}

/**
 * Minimal interface `handleToolCall` needs from a YNAB client instance — lets
 * a hand-rolled stub satisfy it in tests without constructing a real
 * `YnabClient` (which would otherwise pull `child_process` in for its
 * 1Password-backed access-token lookup).
 */
export type YnabToolClient = Pick<
  YnabClient,
  | 'getBudgets'
  | 'getAccounts'
  | 'getCategories'
  | 'getTransactions'
  | 'createTransactions'
  | 'updateTransaction'
  | 'getPayees'
  | 'getPayeeTransactions'
>;

/** Environment variable that turns the writing tools on. Exactly `1`; anything else leaves them off. */
export const ALLOW_WRITES_ENV = 'YNAB_MCP_ALLOW_WRITES';

/** Environment variable that keeps the server read-only even with writes allowed. Exactly `1`. */
export const READ_ONLY_ENV = 'YNAB_MCP_READ_ONLY';

/**
 * Whether the writing tools run, and if not, why (DECISIONS #148):
 * - `on`: `YNAB_MCP_ALLOW_WRITES` is exactly `1` and `YNAB_MCP_READ_ONLY` is not exactly `1`.
 * - `off`: the default. Writes were not allowed.
 * - `locked`: `YNAB_MCP_READ_ONLY` is exactly `1`, which wins over the opt-in.
 */
export type WriteMode = 'on' | 'off' | 'locked';

/** The write mode the environment asks for. Only the exact value `1` counts for either variable. */
export function writeModeFromEnv(env: Record<string, string | undefined>): WriteMode {
  if (env[READ_ONLY_ENV] === '1') return 'locked';
  return env[ALLOW_WRITES_ENV] === '1' ? 'on' : 'off';
}

/**
 * A tool writes to the budget unless it is annotated `readOnlyHint: true`. Failing closed: a new
 * tool with no annotation counts as a writer, so it is hidden and refused until writes are on or
 * it is marked read-only.
 */
export function isWritingTool(tool: Tool): boolean {
  return tool.annotations?.readOnlyHint !== true;
}

/** The tools `tools/list` offers: every tool when writes are on, otherwise only the readers. */
export function listTools(options: ToolCallOptions = {}): Tool[] {
  return options.writeMode === 'on' ? TOOLS : TOOLS.filter((tool) => !isWritingTool(tool));
}

export interface ToolCallOptions {
  /** The writing tools run (and `listTools` offers them) only when this is `on`. Default `off`. */
  writeMode?: WriteMode;
}

/** The text of a refused write: why writes are off, and what turns them on. */
function writeRefusal(name: string, mode: Exclude<WriteMode, 'on'>): string {
  if (mode === 'locked') {
    return `Error: ${name} is disabled: ${READ_ONLY_ENV}=1 keeps this server read-only, even with ${ALLOW_WRITES_ENV}=1. To allow writes, remove ${READ_ONLY_ENV}, set ${ALLOW_WRITES_ENV}=1 and restart the server.`;
  }
  return `Error: ${name} is disabled: this server is read-only unless ${ALLOW_WRITES_ENV}=1 is set in its environment. Set it and restart the server to allow writes; they reach the budget with no review step.`;
}

/**
 * Handle a single CallTool request for this server's tools.
 *
 * @param client - YNAB client used to fulfill the request
 * @param name - The tool name from the CallTool request
 * @param args - The tool arguments from the CallTool request
 * @param options - unless `writeMode` is `on`, only a tool listed in `TOOLS` and marked
 *   read-only reaches the dispatch below; any other name is answered before any client method runs
 */
export async function handleToolCall(
  client: YnabToolClient,
  name: string,
  args: unknown,
  options: ToolCallOptions = {}
): Promise<CallToolResult> {
  const writeMode = options.writeMode ?? 'off';
  if (writeMode !== 'on') {
    // An allow-list, not a deny-list: a dispatch branch with no TOOLS entry (or a renamed one)
    // must not run with writes off (DECISIONS #148).
    const tool = TOOLS.find((candidate) => candidate.name === name);
    if (tool === undefined || isWritingTool(tool)) {
      const text =
        tool === undefined ? `Error: Unknown tool: ${name}` : writeRefusal(name, writeMode);
      return { content: [{ type: 'text', text }], isError: true };
    }
  }
  try {
    switch (name) {
      case 'ynab_get_budgets': {
        const result = await client.getBudgets();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'ynab_get_accounts': {
        const input = args as GetAccountsInput;
        if (!input.budgetId) {
          throw new Error('budgetId is required');
        }
        const result = await client.getAccounts(input.budgetId);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'ynab_get_categories': {
        const input = args as GetCategoriesInput;
        if (!input.budgetId) {
          throw new Error('budgetId is required');
        }
        const result = await client.getCategories(input.budgetId);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'ynab_get_transactions': {
        const input = args as GetTransactionsInput;
        if (!input.budgetId) {
          throw new Error('budgetId is required');
        }
        const options: { accountId?: string; sinceDate?: string } = {};
        if (input.accountId !== undefined) {
          options.accountId = input.accountId;
        }
        if (input.sinceDate !== undefined) {
          options.sinceDate = input.sinceDate;
        }
        const result = await client.getTransactions(input.budgetId, options);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'ynab_create_transactions': {
        const input = args as CreateTransactionsInput;
        if (!input.budgetId) {
          throw new Error('budgetId is required');
        }
        if (!input.transactions || !Array.isArray(input.transactions)) {
          throw new Error('transactions array is required');
        }
        const result = await client.createTransactions(input.budgetId, input.transactions);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'ynab_update_transaction': {
        const input = args as UpdateTransactionInput;
        if (!input.budgetId) {
          throw new Error('budgetId is required');
        }
        if (!input.transactionId) {
          throw new Error('transactionId is required');
        }
        if (typeof input.transaction !== 'object' || input.transaction === null) {
          throw new Error('transaction object is required');
        }
        const result = await client.updateTransaction(
          input.budgetId,
          input.transactionId,
          pickUpdatableFields(input.transaction)
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'ynab_get_payees': {
        const input = args as GetPayeesInput;
        if (!input.budgetId) {
          throw new Error('budgetId is required');
        }
        const result = await client.getPayees(input.budgetId);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case 'ynab_get_payee_transactions': {
        const input = args as GetPayeeTransactionsInput;
        if (!input.budgetId) {
          throw new Error('budgetId is required');
        }
        if (!input.payeeId) {
          throw new Error('payeeId is required');
        }
        const options: { sinceDate?: string } = {};
        if (input.sinceDate !== undefined) {
          options.sinceDate = input.sinceDate;
        }
        const result = await client.getPayeeTransactions(input.budgetId, input.payeeId, options);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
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
