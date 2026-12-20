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
    assert.deepEqual(tools.map(tool => tool.name), [
      'get_project_status',
      'connect_browser',
      'list_browser_tabs',
      'select_browser_tab',
      'list_browser_frames',
      'inspect_scoped_dom',
      'validate_locator',
      'generate_locators',
      'suggest_locator_repair',
      'disconnect_browser',
    ]);
    assert.match(tools[0]?.description ?? '', /does not connect to or inspect a browser/);

    const result = await client.callTool({ name: 'get_project_status', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, {
      phase: '4',
      status: 'ready',
      implemented: [
        'MCP stdio transport',
        'Existing Chrome and Edge browser connection',
        'Browser tab listing and selection',
        'Nested iframe hierarchy discovery',
        'Scoped, sanitized DOM inspection',
        'XPath and CSS locator validation',
        'Playwright, CSS and XPath locator candidate generation',
        'Candidate uniqueness checks and heuristic dynamic-attribute warnings',
        'XPath-first POM recommendations and opt-in Playwright built-in locators',
        'Scoped locator diagnosis and read-only repair suggestions',
      ],
      pending: [],
    });

    const unselected = await client.callTool({
      name: 'suggest_locator_repair',
      arguments: { scope: '#dialog', selector: '#old', selectorType: 'css' },
    });
    assert.equal(unselected.isError, true);
    assert.match(unselected.content[0]?.type === 'text' ? unselected.content[0].text : '', /No browser tab is selected/);
  } finally {
    await client.close();
  }
});
