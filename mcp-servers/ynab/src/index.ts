#!/usr/bin/env node

/**
 * YNAB MCP Server
 *
 * Tools that read a YNAB budget, and two that write to it. The writers are listed and run only
 * when the environment turns writes on; the server is read-only by default (DECISIONS #148).
 *
 * This file is a thin bootstrap: the tool list, the schemas, the write rule and the CallTool
 * dispatch live in tools.ts (testable without a stdio transport).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { YnabClient } from './ynab-client.js';
import { handleToolCall, listTools, writeModeFromEnv } from './tools.js';

/**
 * Create and run the YNAB MCP server
 */
async function main(): Promise<void> {
  const config: { accessTokenRef?: string } = {};
  if (process.env.YNAB_TOKEN_REF) {
    config.accessTokenRef = process.env.YNAB_TOKEN_REF;
  }
  const client = new YnabClient(config);
  // Writes are off unless YNAB_MCP_ALLOW_WRITES=1, and YNAB_MCP_READ_ONLY=1 keeps them off
  // (decided in tools.ts). Read once: a change needs a restart.
  const writeMode = writeModeFromEnv(process.env);

  const server = new Server(
    {
      name: 'israeli-bank-sync-ynab',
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
    return { tools: listTools({ writeMode }) };
  });

  // Handle tool execution
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    return handleToolCall(client, name, args, { writeMode });
  });

  // Connect to stdio transport
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
