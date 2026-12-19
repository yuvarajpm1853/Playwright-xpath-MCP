import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type BrowserContext } from 'playwright';
import { createProjectMcpServer } from '../src/mcp-server.ts';

test('connects, selects a tab, discovers nested frames, and disconnects without closing user tabs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'project-z-mcp-browser-'));
  const profile = join(directory, 'profile');

  const owner: BrowserContext = await chromium.launchPersistentContext(profile, {
    headless: true,
    args: ['--remote-debugging-port=0'],
  });
  let server: ReturnType<typeof createProjectMcpServer> | undefined;
  let client: Client | undefined;
  let browserConnected = false;
  t.after(async () => {
    if (browserConnected && client) await client.callTool({ name: 'disconnect_browser', arguments: {} });
    if (client) await client.close();
    if (server) await server.close();
    await owner.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
  assert.ok(port);

  const first = owner.pages()[0];
  assert.ok(first);
  await first.setContent('<title>First tab</title>');

  const second = await owner.newPage();
  await second.route('https://app.example.test/**', route => route.fulfill({
    contentType: 'text/html',
    body: `
      <title>Target application</title>
      <iframe name="outer" title="Outer frame" data-testid="outer-frame"></iframe>
      <iframe name="sibling" title="Sibling frame"></iframe>`,
  }));
  await second.goto('https://app.example.test/workspace?token=secret#fragment');
  await second.locator('iframe[name="outer"]').evaluate(frame => {
    (frame as HTMLIFrameElement).srcdoc =
      '<iframe id="inner" name="inner" title="Inner frame"></iframe>';
  });
  await second.frameLocator('iframe[name="outer"]').locator('iframe#inner').waitFor();
  await second.frameLocator('iframe[name="outer"]').locator('iframe#inner').evaluate(frame => {
    (frame as HTMLIFrameElement).srcdoc = `
      <div id="dialog" role="dialog" aria-label="Query dialog">
        <button id="save">Nested control</button><button>Other</button>
        <button id="hidden" style="display:none">Hidden</button>
        <button id="disabled" disabled>Disabled</button>
        <input value="private-value">
        <script>private-script</script>
        <svg><path d="M1 1"></path></svg>
      </div>`;
  });
  await second.frameLocator('iframe[name="outer"]').frameLocator('iframe#inner').locator('#dialog').waitFor();

  server = createProjectMcpServer();
  client = new Client({ name: 'project-z-mcp-browser-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), [
    'get_project_status',
    'connect_browser',
    'list_browser_tabs',
    'select_browser_tab',
    'list_browser_frames',
    'inspect_scoped_dom',
    'validate_locator',
    'disconnect_browser',
  ]);

  const connectionResult = await client.callTool({
    name: 'connect_browser',
    arguments: { mode: 'debug', browser: 'port', port: Number(port) },
  });
  assert.equal(connectionResult.isError, undefined);
  browserConnected = true;
  const connection = connectionResult.structuredContent as { connected: boolean; selectedTab: number | null; tabs: Array<{ tabIndex: number; title: string; url: string }> };
  assert.equal(connection.connected, true);
  assert.equal(connection.selectedTab, null);
  assert.deepEqual(connection.tabs.map(tab => tab.title).sort(), ['First tab', 'Target application']);
  const targetTab = connection.tabs.find(tab => tab.title === 'Target application');
  assert.ok(targetTab);
  assert.equal(targetTab.url, 'https://app.example.test/workspace');

  const unselected = await client.callTool({ name: 'list_browser_frames', arguments: {} });
  assert.equal(unselected.isError, true);
  assert.match(unselected.content[0]?.type === 'text' ? unselected.content[0].text : '', /No browser tab is selected/);

  const selected = await client.callTool({ name: 'select_browser_tab', arguments: { tabIndex: targetTab.tabIndex } });
  assert.equal(selected.isError, undefined);
  assert.equal((selected.structuredContent as { title: string }).title, 'Target application');

  const discovered = await client.callTool({ name: 'list_browser_frames', arguments: {} });
  assert.equal(discovered.isError, undefined);
  const { frames } = discovered.structuredContent as { frames: Array<{
    frameId: string;
    parentFrameId: string | null;
    depth: number;
    siblingIndex: number | null;
    url: string;
    element: { attributes: Record<string, string>; suggestedSelector: string | null } | null;
  }> };
  assert.equal(frames.length, 4);
  assert.deepEqual(frames.map(frame => frame.depth), [0, 1, 2, 1]);
  assert.deepEqual(frames[1]?.element?.attributes, {
    name: 'outer',
    title: 'Outer frame',
    'data-testid': 'outer-frame',
  });
  assert.equal(frames[1]?.element?.suggestedSelector, 'iframe[data-testid="outer-frame"]');
  assert.equal(frames[2]?.parentFrameId, frames[1]?.frameId);
  assert.equal(frames[2]?.element?.attributes.id, 'inner');
  assert.ok(frames.every(frame => !/[?#]/.test(frame.url)));

  const scope = 'iframe[name="outer"] >> iframe#inner >> #dialog';
  const inspection = await client.callTool({
    name: 'inspect_scoped_dom',
    arguments: { scope },
  });
  assert.equal(inspection.isError, undefined);
  const captured = inspection.structuredContent as { scope: string; framePath: string[]; selector: string; html: string; elements: Array<{ tag: string; text?: string }> };
  assert.equal(captured.scope, scope);
  assert.deepEqual(captured.framePath, ['iframe[name="outer"]', 'iframe#inner']);
  assert.equal(captured.selector, '#dialog');
  assert.deepEqual(captured.elements.map(element => element.tag), ['button', 'button', 'button', 'input']);
  assert.match(captured.html, /<path d="M1 1"><\/path>/);
  assert.doesNotMatch(captured.html, /private-value|private-script|style=|<script/);

  const nestedFramePath = ['iframe[name="outer"]', 'iframe#inner'];
  const validXPath = await client.callTool({
    name: 'validate_locator',
    arguments: { selector: '//button[@id="save"]', selectorType: 'xpath', framePath: nestedFramePath },
  });
  assert.equal(validXPath.isError, undefined);
  assert.deepEqual(validXPath.structuredContent, {
    selector: '//button[@id="save"]',
    selectorType: 'xpath',
    framePath: nestedFramePath,
    status: 'unique',
    syntaxError: null,
    matchCount: 1,
    visibleMatchCount: 1,
    enabledMatchCount: 1,
    inspectedMatchCount: 1,
    message: null,
  });

  const noMatch = await client.callTool({
    name: 'validate_locator',
    arguments: { selector: '.stale', selectorType: 'css', framePath: nestedFramePath },
  });
  assert.equal((noMatch.structuredContent as { status: string }).status, 'no_match');

  const ambiguous = await client.callTool({
    name: 'validate_locator',
    arguments: { selector: '//button', selectorType: 'xpath', framePath: nestedFramePath },
  });
  assert.equal(ambiguous.isError, undefined);
  assert.deepEqual(
    (({ status, matchCount, visibleMatchCount, enabledMatchCount }) => ({ status, matchCount, visibleMatchCount, enabledMatchCount }))(ambiguous.structuredContent as {
      status: string;
      matchCount: number;
      visibleMatchCount: number | null;
      enabledMatchCount: number | null;
    }),
    { status: 'multiple', matchCount: 4, visibleMatchCount: 3, enabledMatchCount: 3 },
  );

  const hidden = await client.callTool({
    name: 'validate_locator',
    arguments: { selector: '#hidden', selectorType: 'css', framePath: nestedFramePath },
  });
  assert.deepEqual(
    (({ status, visibleMatchCount, enabledMatchCount }) => ({ status, visibleMatchCount, enabledMatchCount }))(hidden.structuredContent as {
      status: string;
      visibleMatchCount: number | null;
      enabledMatchCount: number | null;
    }),
    { status: 'unique', visibleMatchCount: 0, enabledMatchCount: 1 },
  );

  const disabled = await client.callTool({
    name: 'validate_locator',
    arguments: { selector: '#disabled', selectorType: 'css', framePath: nestedFramePath },
  });
  assert.deepEqual(
    (({ status, visibleMatchCount, enabledMatchCount }) => ({ status, visibleMatchCount, enabledMatchCount }))(disabled.structuredContent as {
      status: string;
      visibleMatchCount: number | null;
      enabledMatchCount: number | null;
    }),
    { status: 'unique', visibleMatchCount: 1, enabledMatchCount: 0 },
  );

  for (const [selector, selectorType] of [['button[', 'css'], ['//*[', 'xpath']] as const) {
    const invalid = await client.callTool({
      name: 'validate_locator',
      arguments: { selector, selectorType, framePath: nestedFramePath },
    });
    assert.equal(invalid.isError, undefined);
    assert.equal((invalid.structuredContent as { status: string }).status, 'invalid');
  }

  await second.setContent(`<div id="large">${'<button>Large result</button>'.repeat(2000)}</div>`);
  const oversized = await client.callTool({
    name: 'inspect_scoped_dom',
    arguments: { scope: '#large' },
  });
  assert.equal(oversized.isError, true);
  assert.match(oversized.content[0]?.type === 'text' ? oversized.content[0].text : '', /above the 65536-byte limit\. Nothing was truncated/);

  const disconnected = await client.callTool({ name: 'disconnect_browser', arguments: {} });
  assert.equal(disconnected.isError, undefined);
  browserConnected = false;
  assert.equal((disconnected.structuredContent as { connected: boolean }).connected, false);
  assert.equal(owner.pages().length, 2);
  assert.equal(second.isClosed(), false);
});

test('rejects invalid browser connection combinations without attempting to connect', async () => {
  const server = createProjectMcpServer(async () => {
    throw new Error('Unexpected browser connection');
  });
  const client = new Client({ name: 'project-z-mcp-browser-validation-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const invalid = await client.callTool({
      name: 'connect_browser',
      arguments: { mode: 'extension', browser: 'port', port: 9222 },
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0]?.type === 'text' ? invalid.content[0].text : '', /Use extension with chrome\/edge/);
  } finally {
    await client.close();
    await server.close();
  }
});
