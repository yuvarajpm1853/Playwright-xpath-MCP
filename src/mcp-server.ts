import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Browser, Frame, Locator, Page } from 'playwright';
import { connectBrowser } from './connect.ts';
import { capture, resolveFramePath } from './capture.ts';
import { CONTROL_SELECTOR } from './extract.ts';
import { generateLocatorCandidates } from './locator-generator.ts';

const projectStatus = {
  phase: '3',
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
  ],
  pending: [],
} as const;

const MAX_MCP_RESPONSE_BYTES = 64 * 1024;
const MAX_LOCATOR_STATUS_MATCHES = 100;
const MAX_LOCATOR_GENERATION_CONTROLS = 25;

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
});

type BrowserConnector = (args: string[]) => Promise<Browser>;

function ensureResponseFits(result: object, toolName: string) {
  const bytes = Buffer.byteLength(JSON.stringify(result));
  if (bytes > MAX_MCP_RESPONSE_BYTES) {
    throw new Error(
      `${toolName} result is ${bytes} bytes, above the ${MAX_MCP_RESPONSE_BYTES}-byte limit. Nothing was truncated; narrow the scope and retry.`,
    );
  }
}

function isSelectorSyntaxError(error: unknown): error is Error {
  return error instanceof Error &&
    /Unexpected token .* while parsing css selector|not a valid XPath expression|invalid XPath expression|failed to parse (?:css|xpath)/i.test(error.message);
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
      instructions: 'Project Z MCP Phase 3. Connect only to a browser the user authorizes. List tabs, select the intended application tab, discover frames, inspect an explicitly scoped DOM, generate and uniqueness-check locator candidates, and validate user-supplied XPath or CSS locators. All inspection is read-only; never edit automation files or react automatically to test failures.',
    },
  );

  server.registerTool(
    'get_project_status',
    {
      title: 'Get Project Z status',
      description: 'Check the Project Z MCP connection and implemented capabilities. This tool does not connect to or inspect a browser.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        phase: z.literal('3'),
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
    'inspect_scoped_dom',
    {
      title: 'Inspect a scoped DOM element',
      description: 'Capture filtered HTML and structured control metadata from one visible, uniquely matched element on the selected tab. Use explicit iframe selectors in the scope; this is read-only and writes no files.',
      inputSchema: z.object({ scope: z.string().trim().min(1).max(4096) }),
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
        tabIndex: getPages().indexOf(page) + 1,
        scope,
        framePath: captured.metadata.framePath,
        selector: captured.metadata.modalSelector,
        html: captured.html,
        elements: captured.metadata.elements,
      };
      if (result.tabIndex < 1) {
        throw new Error('The selected browser tab is no longer available. Refresh the tab list and select it again.');
      }
      ensureResponseFits(result, 'inspect_scoped_dom');
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    'validate_locator',
    {
      title: 'Validate an XPath or CSS locator',
      description: 'Check a literal XPath or CSS locator in the selected tab and optional explicit iframe path. If given a property name, resolve its value in the automation suite first; this tool does not read or edit suite files. It never clicks or changes the page.',
      inputSchema: z.object({
        selector: z.string().trim().min(1).max(4096),
        selectorType: z.enum(['css', 'xpath']),
        framePath: z.array(z.string().trim().min(1)).default([]),
      }),
      outputSchema: z.object({
        selector: z.string(),
        selectorType: z.enum(['css', 'xpath']),
        framePath: z.array(z.string()),
        status: z.enum(['invalid', 'no_match', 'unique', 'multiple']),
        syntaxError: z.string().nullable(),
        matchCount: z.number(),
        visibleMatchCount: z.number().nullable(),
        enabledMatchCount: z.number().nullable(),
        inspectedMatchCount: z.number(),
        message: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ selector, selectorType, framePath }) => {
      const page = requireSelectedPage();
      const context = await resolveFramePath(page, framePath);
      const locator = context.locator(`${selectorType}=${selector}`);
      let matchCount: number;
      try {
        matchCount = await locator.count();
      } catch (error) {
        if (!isSelectorSyntaxError(error)) throw error;
        const result = {
          selector,
          selectorType,
          framePath,
          status: 'invalid' as const,
          syntaxError: error.message,
          matchCount: 0,
          visibleMatchCount: 0,
          enabledMatchCount: 0,
          inspectedMatchCount: 0,
          message: null,
        };
        ensureResponseFits(result, 'validate_locator');
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        };
      }

      const status = matchCount === 0 ? 'no_match' : matchCount === 1 ? 'unique' : 'multiple';
      let visibleMatchCount: number | null = 0;
      let enabledMatchCount: number | null = 0;
      let inspectedMatchCount = 0;
      let message: string | null = null;
      if (matchCount > MAX_LOCATOR_STATUS_MATCHES) {
        visibleMatchCount = null;
        enabledMatchCount = null;
        message = `Matched ${matchCount} elements. Visibility and enabled state were not inspected because the ${MAX_LOCATOR_STATUS_MATCHES}-match inspection limit was exceeded; narrow the selector and retry.`;
      } else {
        inspectedMatchCount = matchCount;
        for (let index = 0; index < matchCount; index += 1) {
          const match = locator.nth(index);
          if (await match.isVisible()) visibleMatchCount += 1;
          if (await match.isEnabled()) enabledMatchCount += 1;
        }
        if (status === 'no_match') {
          message = 'No element matched. Inspect the intended container with inspect_scoped_dom before choosing a replacement.';
        } else if (status === 'multiple') {
          message = 'The locator is ambiguous. Inspect the intended container and narrow the selector; no match was selected automatically.';
        }
      }

      const result = {
        selector,
        selectorType,
        framePath,
        status,
        syntaxError: null,
        matchCount,
        visibleMatchCount,
        enabledMatchCount,
        inspectedMatchCount,
        message,
      };
      ensureResponseFits(result, 'validate_locator');
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    'generate_locators',
    {
      title: 'Generate locator candidates',
      description: 'Generate Playwright, CSS and XPath locator candidates for visible controls inside one explicit scope, then verify each candidate is unique and points to its intended control. Dynamic-attribute detection is heuristic only. This is read-only and writes no files.',
      inputSchema: z.object({ scope: z.string().trim().min(1).max(4096) }),
      outputSchema: z.object({
        tabIndex: z.number(),
        scope: z.string(),
        framePath: z.array(z.string()),
        targetCount: z.number(),
        dynamicAttributeDetection: z.literal('heuristic'),
        targets: z.array(generatedTargetSchema),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ scope }) => {
      const page = requireSelectedPage();
      const captured = await capture(page, scope);
      if (captured.metadata.elements.length > MAX_LOCATOR_GENERATION_CONTROLS) {
        throw new Error(
          `The scope contains ${captured.metadata.elements.length} controls, above the ${MAX_LOCATOR_GENERATION_CONTROLS}-control generation limit. Narrow the scope and retry.`,
        );
      }

      const context = await resolveFramePath(page, captured.metadata.framePath);
      const root = context.locator(`css=${captured.metadata.modalSelector}`).filter({ visible: true });
      const rootIsControl = await root.evaluate((element, selector) => element.matches(selector), CONTROL_SELECTOR);
      const controlLocators: Locator[] = rootIsControl ? [root] : [];
      controlLocators.push(...await root.locator(CONTROL_SELECTOR).filter({ visible: true }).all());
      if (controlLocators.length !== captured.metadata.elements.length) {
        throw new Error('The scoped DOM changed during locator generation. Inspect it again and retry.');
      }

      const targets = [];
      for (const [index, control] of captured.metadata.elements.entries()) {
        const targetLocator = controlLocators[index];
        if (!targetLocator) {
          throw new Error('The scoped DOM changed during locator generation. Inspect it again and retry.');
        }
        const targetHandle = await targetLocator.elementHandle();
        if (!targetHandle) {
          throw new Error('A scoped control disappeared during locator generation. Inspect it again and retry.');
        }

        try {
          const generated = generateLocatorCandidates(control);
          const candidates = [];
          for (const candidate of generated.candidates) {
            let locator: Locator;
            if (candidate.strategy === 'role' && candidate.role && candidate.name) {
              locator = root.getByRole(candidate.role, {
                name: candidate.name,
                exact: true,
              });
            } else if (candidate.strategy === 'label' && candidate.name) {
              locator = root.getByLabel(candidate.name, { exact: true });
            } else if (candidate.strategy === 'text' && candidate.name) {
              locator = root.getByText(candidate.name, { exact: true });
            } else if ((candidate.type === 'css' || candidate.type === 'xpath') && candidate.selector) {
              locator = root.locator(`${candidate.type}=${candidate.selector}`);
            } else {
              throw new Error(`Unsupported generated locator strategy: ${candidate.strategy}.`);
            }

            const matchCount = await locator.count();
            let status: z.infer<typeof generatedCandidateSchema>['status'];
            let matchesTarget: boolean | null = null;
            let visible: boolean | null = null;
            let enabled: boolean | null = null;
            if (matchCount === 0) {
              status = 'no_match';
            } else if (matchCount > 1) {
              status = 'multiple';
            } else {
              matchesTarget = await locator.evaluateAll(
                (matches, target) => matches.length === 1 && matches[0] === target,
                targetHandle,
              );
              status = matchesTarget ? 'unique' : 'matches_other_element';
              visible = await locator.isVisible();
              enabled = await locator.isEnabled();
            }
            candidates.push({
              type: candidate.type,
              expression: candidate.expression,
              selector: candidate.selector,
              sourceAttribute: candidate.sourceAttribute,
              stability: candidate.stability,
              riskReasons: candidate.riskReasons,
              status,
              matchCount,
              matchesTarget,
              visible,
              enabled,
            });
          }

          targets.push({
            index: index + 1,
            tag: control.tag,
            role: generated.role,
            name: control.label ?? control.text ?? null,
            enabled: control.enabled,
            attributes: control.attributes,
            attributeRisks: generated.attributeRisks,
            candidates,
          });
        } finally {
          await targetHandle.dispose();
        }
      }

      const tabIndex = getPages().indexOf(page) + 1;
      if (tabIndex < 1) {
        throw new Error('The selected browser tab is no longer available. Refresh the tab list and select it again.');
      }
      const result = {
        tabIndex,
        scope,
        framePath: captured.metadata.framePath,
        targetCount: targets.length,
        dynamicAttributeDetection: 'heuristic' as const,
        targets,
      };
      ensureResponseFits(result, 'generate_locators');
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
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
