import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { connectBrowser } from '../src/connect.ts';

test('captures a selected existing tab and disconnects without closing or replacing tabs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'project-z-connect-'));
  const profile = join(dir, 'profile');
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const owner = await chromium.launchPersistentContext(profile, {
    headless: true,
    args: ['--remote-debugging-port=0'],
  });
  try {
    const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
    assert.ok(port);
    await owner.newPage();
    const tabs = owner.pages();
    for (const [i, tab] of tabs.entries()) {
      await tab.setContent(`<title>Tab ${i}</title>
        <h1 tabindex="0">Workspace ${i}</h1>
        <iframe srcdoc="<div id='dialog'><button>From ${i}</button></div>"></iframe>`);
    }
    const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const run = promisify(execFile)(process.execPath, [cli, '--connect'], { cwd: dir, timeout: 20_000 });
    run.child.stdin?.end(`debug ${port}\nh1\n2\niframe >> #dialog\n2\n:quit\n`);
    const { stdout, stderr } = await run;
    assert.equal(stderr, '');
    assert.match(stdout, /Captured 1 container with 0 controls/);
    assert.match(stdout, /Captured 1 container with 1 control in/);
    assert.doesNotMatch(stdout, /sensitive content before sharing/);
    const selected = stdout.match(/2\. Tab (\d+)/);
    assert.ok(selected, stdout);
    const metadata = JSON.parse(await readFile(join(dir, 'captures', 'modal.json'), 'utf8'));
    assert.equal(metadata.elements[0].text, `From ${selected[1]}`);
    assert.equal(owner.pages().length, 2);
    for (const [i, tab] of tabs.entries()) assert.equal(await tab.title(), `Tab ${i}`);
  } finally {
    await owner.close();
  }
});

test('routes Chrome and Edge connections without opening real user profiles', async t => {
  const connect = t.mock.method(chromium, 'connectOverCDP', async () => {});
  await connectBrowser(['extension', 'edge', 'Profile 1']);
  await connectBrowser(['extension', 'chrome']);
  await connectBrowser(['debug', 'edge']);
  await connectBrowser(['debug', 'chrome']);
  assert.deepEqual(connect.mock.calls.map(call => call.arguments[0]), [
    'extension://msedge/Profile%201', 'extension://chrome',
    'remote-debugging://msedge', 'remote-debugging://chrome',
  ]);
});

test('rejects remote addresses, invalid ports and profile paths before connecting', async t => {
  const connect = t.mock.method(chromium, 'connectOverCDP', async () => {});
  await assert.rejects(connectBrowser(['debug', 'http://example.test:9222']), /local debugging port/);
  await assert.rejects(connectBrowser(['debug', '65536']), /local debugging port/);
  await assert.rejects(connectBrowser(['extension', 'chrome', '..\\Other']), /profile directory/);
  assert.equal(connect.mock.callCount(), 0);
});
