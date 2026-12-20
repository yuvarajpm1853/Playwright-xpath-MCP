import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Browser, Frame, Page } from 'playwright';
import { connectBrowser } from './connect.ts';
import { capture, resolveFramePath } from './capture.ts';
import { checkLocator, generateLocators, suggestLocatorRepair } from './locator-checks.ts';

const projectStatus = {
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
} as const;

const MAX_MCP_RESPONSE_BYTES = 64 * 1024;

const selectorInput = z.string().trim().min(1).max(4096);
const selectorType = z.enum(['css', 'xpath']);
const locatorStyle = z.enum(['xpath', 'playwright']).default('xpath')
  .describe('Use xpath by default, even for a Playwright POM. Choose playwright only if the user requests built-in locators.');
const locatorCheckSchema = z.object({
  selector: z.string(),
  selectorType,
  status: z.enum(['invalid', 'no_match', 'unique', 'multiple']),
  syntaxError: z.string().nullable(),
  matchCount: z.number(),
  visibleMatchCount: z.number().nullable(),
  enabledMatchCount: z.number().nullable(),
  inspectedMatchCount: z.number(),
  message: z.string().nullable(),
});

const tabSchema = z.object({
  tabIndex: z.number(),
  title: z.string(),
  url: z.string(),
  selected: z.boolean(),
});

const controlSchema = z.object({
  tag: z.string(),
  attributes: z.record(z.string(), z.string()),
  label: z.string().optional(),
  text: z.string().optional(),
  enabled: z.boolean(),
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

const generatedCandidateSchema = z.object({
  type: z.enum(['playwright', 'css', 'xpath']),
  expression: z.string(),
  selector: z.string().nullable(),
  sourceAttribute: z.string().nullable(),
  stability: z.enum(['preferred', 'review']),
  riskReasons: z.array(z.string()),
  status: z.enum(['invalid', 'no_match', 'unique', 'multiple', 'matches_other_element']),
  matchCount: z.number(),
  matchesTarget: z.boolean().nullable(),
  visible: z.boolean().nullable(),
  enabled: z.boolean().nullable(),
});

const generatedTargetSchema = z.object({
  index: z.number(),
  tag: z.string(),
  role: z.string().nullable(),
  name: z.string().nullable(),
  enabled: z.boolean(),
  attributes: z.record(z.string(), z.string()),
  attributeRisks: z.array(z.object({
    attribute: z.string(),
    value: z.string(),
    reasons: z.array(z.string()),
  })),
  candidates: z.array(generatedCandidateSchema),
  recommendedExpression: z.string().nullable(),
  message: z.string().nullable(),
});

type BrowserConnector = (args: string[]) => Promise<Browser>;

function inspectionResult<T extends Record<string, unknown>>(result: T, toolName: string) {
  const bytes = Buffer.byteLength(JSON.stringify(result));
  if (bytes > MAX_MCP_RESPONSE_BYTES) {
    throw new Error(
      `${toolName} result is ${bytes} bytes, above the ${MAX_MCP_RESPONSE_BYTES}-byte limit. Nothing was truncated; narrow the scope and retry.`,
    );
  }
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
  };
}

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

  function selectedTabIndex(page: Page) {
    const tabIndex = getPages().indexOf(page) + 1;
    if (page !== selectedPage || tabIndex < 1) {
      throw new Error('The selected browser tab is no longer available. Refresh the tab list and select it again.');
    }
    return tabIndex;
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
      instructions: [
        'Project Z MCP Phase 4. Connect only to an authorized browser. List tabs, select the user-chosen tab and confirm the frame path and screen before inspecting an explicit scope.',
        'For POMs and repairs, use XPath unless the user explicitly requests Playwright built-ins. Never switch styles without asking.',
        'When drafting a POM, add a short comment above each relevant locator or reusable method explaining the screen and intended action. Document parameterized controls once. Do not copy selectors, generated IDs or application data into comments.',
        'For a repair, resolve the property in the workspace. Compare its comment, name and usage with the live controls from generate_locators. Treat comments as context, not proof. If intent is unclear or conflicting, ask the user rather than guessing.',
        'Inspection is read-only. Present the original locator, diagnosis and verified suggestion for review. Never click, change assertions, edit suite files or monitor failures automatically.',
      ].join(' '),
    },
  );

  server.registerTool(
    'get_project_status',
    {
      title: 'Get Project Z status',
      description: 'Check the Project Z MCP connection and implemented capabilities. This tool does not connect to or inspect a browser.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        phase: z.literal(projectStatus.phase),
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
      const tabIndex = selectedTabIndex(page);
      const result = { tabIndex, frames: await discoverFrames(page) };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
    },
  );

  server.registerTool(
    'inspect_scoped_dom',
    {
      title: 'Inspect a scoped DOM element',
      description: 'Capture filtered HTML and structured control metadata from one visible, uniquely matched element on the selected tab. Use explicit iframe selectors in the scope; this is read-only and writes no files.',
      inputSchema: z.object({ scope: selectorInput }),
      outputSchema: z.object({
        tabIndex: z.number(),
        scope: z.string(),
        framePath: z.array(z.string()),
        selector: z.string(),
        html: z.string(),
        elements: z.array(controlSchema),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ scope }) => {
      const page = requireSelectedPage();
      const captured = await capture(page, scope);
      const result = {
        tabIndex: selectedTabIndex(page),
        scope,
        framePath: captured.metadata.framePath,
        selector: captured.metadata.modalSelector,
        html: captured.html,
        elements: captured.metadata.elements,
      };
      return inspectionResult(result, 'inspect_scoped_dom');
    },
  );

  server.registerTool(
    'validate_locator',
    {
      title: 'Validate an XPath or CSS locator',
      description: 'Check a literal XPath or CSS locator in the selected tab and optional explicit iframe path. If given a property name, resolve its value in the automation suite first; this tool does not read or edit suite files. It never clicks or changes the page.',
      inputSchema: z.object({
        selector: selectorInput,
        selectorType,
        framePath: z.array(z.string().trim().min(1)).default([]),
      }),
      outputSchema: locatorCheckSchema.extend({ framePath: z.array(z.string()) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ selector, selectorType, framePath }) => {
      const page = requireSelectedPage();
      const context = await resolveFramePath(page, framePath);
      const locator = context.locator(`${selectorType}=${selector}`);
      const result = { selector, selectorType, framePath, ...await checkLocator(locator) };
      return inspectionResult(result, 'validate_locator');
    },
  );

  server.registerTool(
    'generate_locators',
    {
      title: 'Generate locator candidates',
      description: 'Compare live locator candidates in one scoped container. For POMs use recommendedExpression (XPath by default, Playwright built-ins only on request). Add one short screen/action intent comment per locator or reusable method. If the recommendation is null, ask before switching styles. Read-only; writes no files.',
      inputSchema: z.object({ scope: selectorInput, locatorStyle }),
      outputSchema: z.object({
        tabIndex: z.number(),
        scope: z.string(),
        framePath: z.array(z.string()),
        locatorStyle,
        targetCount: z.number(),
        dynamicAttributeDetection: z.literal('heuristic'),
        targets: z.array(generatedTargetSchema),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ scope, locatorStyle }) => {
      const page = requireSelectedPage();
      const result = await generateLocators(page, scope, locatorStyle);
      return inspectionResult({ tabIndex: selectedTabIndex(page), ...result }, 'generate_locators');
    },
  );

  server.registerTool(
    'suggest_locator_repair',
    {
      title: 'Diagnose a locator and suggest a verified repair',
      description: 'Check the original literal selector in an explicit scope. Resolve properties in the workspace first. Compare POM intent comments, property name and usage with generate_locators; supply an independently confirmed target, not a guess from the old selector. If unclear or conflicting, omit target and ask the user. No clicks, suite edits or saved fingerprints.',
      inputSchema: z.strictObject({
        scope: selectorInput.describe('CSS frame path and visible container, as for generate_locators.'),
        selector: selectorInput,
        selectorType,
        selectorScope: z.enum(['container', 'frame']).default('container')
          .describe('Where the original locator starts. Use frame for page/frame-level selectors. Replacements always start at the container.'),
        target: z.strictObject({
          role: selectorInput.optional(),
          name: selectorInput.optional(),
          testId: selectorInput.optional(),
        }).optional().describe('Exact current name or data-testid, optionally narrowed by role. All supplied fields must agree.'),
        locatorStyle,
      }),
      outputSchema: z.object({
        tabIndex: z.number(),
        scope: z.string(),
        framePath: z.array(z.string()),
        selectorScope: z.enum(['container', 'frame']),
        locatorStyle,
        original: locatorCheckSchema.extend({ matchesTarget: z.boolean().nullable() }),
        diagnosis: z.enum(['invalid', 'no_match', 'multiple', 'hidden', 'disabled', 'unique', 'matches_other_element']),
        targetMatchCount: z.number().nullable(),
        target: z.object({
          index: z.number(), role: z.string().nullable(), name: z.string().nullable(),
          testId: z.string().nullable(), enabled: z.boolean(),
        }).nullable(),
        outcome: z.enum(['suggested', 'no_change', 'needs_clarification', 'unavailable']),
        replacement: generatedCandidateSchema.nullable(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async request => {
      const page = requireSelectedPage();
      const result = await suggestLocatorRepair(page, request);
      return inspectionResult({ tabIndex: selectedTabIndex(page), ...result }, 'suggest_locator_repair');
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
