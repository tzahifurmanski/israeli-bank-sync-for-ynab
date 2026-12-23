#!/usr/bin/env node

/**
 * Israeli Banks MCP Server
 *
 * Tools that list the supported Israeli bank and credit card providers and fetch one
 * provider's transactions. Every fetch is a real sign-in to the bank.
 *
 * Credentials are fetched from 1Password at runtime (never stored).
 *
 * This file is a thin bootstrap: the tool list, the schemas and the CallTool dispatch
 * live in tools.ts (testable without a stdio transport).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readConfiguredLogins, savedTokensRef } from './accounts-logins.js';
import { ScraperClient } from './scraper-client.js';
import { TOOLS, handleToolCall } from './tools.js';
import { pinOneZeroClientPemPath, repoRootOfServerModule } from './onezero-client-pem.js';

/**
 * Create and run the Israeli Banks MCP server
 */
async function main(): Promise<void> {
  // OneZero's client certificate file: <repo>/config/onezero-client.pem unless
  // YNAB_SYNC_ONEZERO_CLIENT_PEM names another (DECISIONS #119). Read only by a OneZero fetch.
  const root = repoRootOfServerModule(import.meta.url);
  pinOneZeroClientPemPath(root);

  const client = new ScraperClient({
    vault: process.env.ISRAELI_BANKS_VAULT ?? 'Finance',
    logins: (): ReturnType<typeof readConfiguredLogins> => readConfiguredLogins(root),
    oneZeroTokenRef: savedTokensRef(process.env),
    showBrowser: process.env.ISRAELI_BANKS_SHOW_BROWSER === 'true',
    timeout: 120000,
  });

  const server = new Server(
    {
      name: 'israeli-bank-sync-banks',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Handle tool listing
  server.setRequestHandler(ListToolsRequestSchema, () => {
    return { tools: TOOLS };
  });

  // Handle tool execution
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    return handleToolCall(client, name, args);
  });

  // Connect to stdio transport
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
