import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createProjectMcpServer } from './mcp-server.ts';

const server = createProjectMcpServer();

try {
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error('Project Z MCP server failed:', error);
  process.exitCode = 1;
}
