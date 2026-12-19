import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import config from '../.mcp.json' with { type: 'json' };

test('launches the configured workspace server, discovers and invokes its status tool', async () => {
  const { command, args } = config.mcpServers['project-z'];
  const transport = new StdioClientTransport({
    command,
    args,
    cwd: fileURLToPath(new URL('..', import.meta.url)),
  });
  const client = new Client({ name: 'project-z-mcp-test', version: '1.0.0' });

  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, 'project-z');

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ['get_project_status']);
    assert.match(tools[0]?.description ?? '', /does not open or inspect a browser/);

    const result = await client.callTool({ name: 'get_project_status', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, {
      phase: '2A',
      status: 'ready',
      implemented: ['MCP stdio transport', 'Copilot tool discovery and invocation'],
      pending: ['Browser connection', 'Tab selection', 'Scoped DOM inspection', 'Locator validation'],
    });
  } finally {
    await client.close();
  }
});
