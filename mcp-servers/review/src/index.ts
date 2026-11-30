#!/usr/bin/env node

/**
 * Review MCP Server (DECISIONS #131)
 *
 * Lets an AI agent read the running app's waiting review sessions and PROPOSE a payee, a
 * category and/or a memo on rows still pending review. It talks only to the app's own routes on
 * loopback (`YNAB_SYNC_APP_URL`, default http://127.0.0.1:3141) and never approves, skips,
 * imports or closes anything: a person approves every row in the app.
 *
 * This file is a thin bootstrap: tool schemas and CallTool dispatch live in tools.ts (testable
 * without a stdio transport). Nothing is requested from the app until a tool is called.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { APP_URL_ENV, resolveAppUrl } from './app-url.js';
import { ReviewAppClient } from './app-client.js';
import { TOOLS, handleToolCall } from './tools.js';

async function main(): Promise<void> {
  // A non-loopback or malformed override stops the server here, naming the variable only.
  const client = new ReviewAppClient(resolveAppUrl(process.env[APP_URL_ENV]));

  const server = new Server(
    {
      name: 'israeli-bank-sync-review',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, () => {
    return { tools: TOOLS };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    return handleToolCall(client, name, args);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
