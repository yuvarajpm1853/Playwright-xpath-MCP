import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Browser, Frame, Page } from 'playwright';
import { connectBrowser } from './connect.ts';

const projectStatus = {
  phase: '2B',
  status: 'ready',
  implemented: [
    'MCP stdio transport',
    'Existing Chrome and Edge browser connection',
    'Browser tab listing and selection',
    'Nested iframe hierarchy discovery',
  ],
  pending: ['Scoped DOM inspection', 'Locator validation'],
} as const;

const tabSchema = z.object({
  tabIndex: z.number(),
  title: z.string(),
  url: z.string(),
  selected: z.boolean(),
});

const frameSchema = z.object({
  frameId: z.string(),
  parentFrameId: z.string().nullable(),
  depth: z.number(),
  siblingIndex: z.number().nullable(),
  name: z.string(),
  url: z.string(),
  element: z.object({
    tag: z.string(),
    attributes: z.record(z.string(), z.string()),
    suggestedSelector: z.string().nullable(),
  }).nullable(),
});

type BrowserConnector = (args: string[]) => Promise<Browser>;

function publicUrl(value: string) {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    if (!['http:', 'https:', 'about:'].includes(url.protocol)) {
      return `${url.protocol}//[redacted]`;
    }
    return url.toString();
  } catch {
    throw new Error('The browser returned an invalid page URL.');
  }
}

function frameSelector(tag: string, attributes: Record<string, string>) {
  const key = ['data-testid', 'id', 'name', 'title'].find(attribute => attributes[attribute]);
  if (!key) return null;
  const value = Array.from(attributes[key] ?? '', character => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f || character === '"' || character === '\\'
      ? `\\${code.toString(16)} `
      : character;
  }).join('');
  return `${tag}[${key}="${value}"]`;
}

async function describeFrameElement(frame: Frame) {
  const element = await frame.frameElement();
  const { tag, attributes } = await element.evaluate((node: Element) => {
    const names = ['id', 'name', 'title', 'role', 'data-testid'];
    const attributes = Object.fromEntries(
      names.flatMap(name => {
        const value = node.getAttribute(name);
        return value === null ? [] : [[name, value]];
      }),
    );
    return { tag: node.tagName.toLowerCase(), attributes };
  });
  return { tag, attributes, suggestedSelector: frameSelector(tag, attributes) };
}

export function createProjectMcpServer(
  connect: BrowserConnector = args => connectBrowser(args, message => console.error(message)),
) {
  let browser: Browser | undefined;
  let selectedPage: Page | undefined;

  function requireBrowser() {
    if (!browser || browser.isConnected() === false) {
      throw new Error('No browser is connected. Call connect_browser first.');
    }
    return browser;
  }

  function getPages() {
    return requireBrowser().contexts()
      .flatMap(context => context.pages())
      .filter(page => !/^(chrome|edge|devtools|chrome-extension):/.test(page.url()));
  }

  async function describeTab(page: Page, tabIndex: number) {
    return {
      tabIndex,
      title: await page.title(),
      url: publicUrl(page.url()),
      selected: page === selectedPage,
    };
  }

  function requireSelectedPage() {
    if (!selectedPage || selectedPage.isClosed()) {
      selectedPage = undefined;
      throw new Error('No browser tab is selected. Call list_browser_tabs, then select_browser_tab.');
    }
    return selectedPage;
  }

  async function discoverFrames(page: Page) {
    const frames: Array<z.infer<typeof frameSchema>> = [];

    async function visit(frame: Frame, frameId: string, parentFrameId: string | null, depth: number, siblingIndex: number | null): Promise<void> {
      if (frame.isDetached()) {
        throw new Error('The frame tree changed during discovery. Retry list_browser_frames.');
      }
      const element = parentFrameId === null ? null : await describeFrameElement(frame);
      frames.push({
        frameId,
        parentFrameId,
        depth,
        siblingIndex,
        name: frame.name() || (parentFrameId === null ? '(main frame)' : ''),
        url: publicUrl(frame.url()),
        element,
      });

      for (const [index, child] of frame.childFrames().entries()) {
        await visit(child, `${frameId}/${index + 1}`, frameId, depth + 1, index + 1);
      }
    }

    await visit(page.mainFrame(), 'main', null, 0, null);
    return frames;
  }

  const server = new McpServer(
    {
      name: 'project-z',
      version: '1.0.0',
    },
    {
      instructions: 'Project Z MCP Phase 2B. Connect only to a browser the user authorizes. List tabs, select the intended application tab, then inspect its iframe hierarchy. Scoped DOM inspection and locator validation are not implemented yet.',
    },
  );

  server.registerTool(
    'get_project_status',
    {
      title: 'Get Project Z status',
      description: 'Check the Project Z MCP connection and implemented capabilities. This tool does not connect to or inspect a browser.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        phase: z.literal('2B'),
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

  server.registerTool(
    'connect_browser',
    {
      title: 'Connect Project Z to a browser',
      description: 'Connect to a user-authorized Chrome or Edge session via the Playwright extension or local remote debugging. This does not launch a new browser.',
      inputSchema: z.object({
        mode: z.enum(['extension', 'debug']),
        browser: z.enum(['chrome', 'edge', 'port']),
        profile: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
      }),
      outputSchema: z.object({
        connected: z.literal(true),
        selectedTab: z.null(),
        tabs: z.array(tabSchema),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ mode, browser: target, profile, port }) => {
      if (browser) throw new Error('A browser is already connected. Call disconnect_browser before connecting again.');

      let args: string[];
      if (mode === 'extension' && (target === 'chrome' || target === 'edge') && port === undefined) {
        args = ['extension', target, ...(profile ? [profile] : [])];
      } else if (mode === 'debug' && target === 'port' && port !== undefined && profile === undefined) {
        args = ['debug', String(port)];
      } else if (mode === 'debug' && (target === 'chrome' || target === 'edge') && port === undefined && profile === undefined) {
        args = ['debug', target];
      } else {
        throw new Error('Use extension with chrome/edge and an optional profile, or debug with chrome/edge or a local port.');
      }

      const connection = await connect(args);
      browser = connection;
      connection.on('disconnected', () => {
        if (browser === connection) {
          browser = undefined;
          selectedPage = undefined;
        }
      });

      try {
        if (connection.contexts().length === 0) {
          throw new Error('The connected browser did not provide a browser context.');
        }
        const tabs = await Promise.all(getPages().map((page, index) => describeTab(page, index + 1)));
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ connected: true, selectedTab: null, tabs }, null, 2) }],
          structuredContent: { connected: true as const, selectedTab: null, tabs },
        };
      } catch (error) {
        browser = undefined;
        await connection.close();
        throw error;
      }
    },
  );

  server.registerTool(
    'list_browser_tabs',
    {
      title: 'List browser tabs',
      description: 'List available application tabs in the connected browser. Tab indices are 1-based and should be refreshed before selection.',
      inputSchema: z.object({}),
      outputSchema: z.object({ tabs: z.array(tabSchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const tabs = await Promise.all(getPages().map((page, index) => describeTab(page, index + 1)));
      const result = { tabs };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
    },
  );

  server.registerTool(
    'select_browser_tab',
    {
      title: 'Select a browser tab',
      description: 'Select an application tab by its current 1-based index from list_browser_tabs. Selection is required before iframe discovery.',
      inputSchema: z.object({ tabIndex: z.number().int().min(1) }),
      outputSchema: tabSchema.omit({ selected: true }).extend({ selected: z.literal(true) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ tabIndex }) => {
      const page = getPages()[tabIndex - 1];
      if (!page) throw new Error(`Browser tab ${tabIndex} is not available. Refresh with list_browser_tabs and choose an existing index.`);
      selectedPage = page;
      const result = { ...(await describeTab(page, tabIndex)), selected: true as const };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
    },
  );

  server.registerTool(
    'list_browser_frames',
    {
      title: 'Discover the browser frame hierarchy',
      description: 'List the selected tab’s main frame and nested iframes, with parent IDs, sibling indices, sanitized URLs and stable frame-element attributes.',
      inputSchema: z.object({}),
      outputSchema: z.object({ tabIndex: z.number(), frames: z.array(frameSchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const page = requireSelectedPage();
      const tabIndex = getPages().indexOf(page) + 1;
      if (tabIndex < 1) throw new Error('The selected browser tab is no longer available. Refresh the tab list and select it again.');
      const result = { tabIndex, frames: await discoverFrames(page) };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
    },
  );

  server.registerTool(
    'disconnect_browser',
    {
      title: 'Disconnect Project Z from the browser',
      description: 'End Project Z’s connection to the browser without closing the browser or its tabs.',
      inputSchema: z.object({}),
      outputSchema: z.object({ connected: z.literal(false) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => {
      const connection = requireBrowser();
      selectedPage = undefined;
      browser = undefined;
      await connection.close();
      const result = { connected: false as const };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
    },
  );

  return server;
}
