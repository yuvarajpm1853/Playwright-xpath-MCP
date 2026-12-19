import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const projectStatus = {
  phase: '2A',
  status: 'ready',
  implemented: ['MCP stdio transport', 'Copilot tool discovery and invocation'],
  pending: ['Browser connection', 'Tab selection', 'Scoped DOM inspection', 'Locator validation'],
} as const;

export function createProjectMcpServer() {
  const server = new McpServer(
    {
      name: 'project-z',
      version: '1.0.0',
    },
    {
      instructions: 'Project Z MCP Phase 2A. get_project_status verifies that this local server is connected. Browser inspection and locator tools are not implemented yet.',
    },
  );

  server.registerTool(
    'get_project_status',
    {
      title: 'Get Project Z status',
      description: 'Check the Project Z MCP connection and see which phases and capabilities are implemented. This tool does not open or inspect a browser.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        phase: z.literal('2A'),
        status: z.literal('ready'),
        implemented: z.array(z.string()),
        pending: z.array(z.string()),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => ({
      content: [{ type: 'text', text: JSON.stringify(projectStatus, null, 2) }],
      structuredContent: projectStatus,
    }),
  );

  return server;
}
