import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium, type BrowserContext } from 'playwright';
import { capture, saveCapture } from './capture.ts';
import { connectBrowser } from './connect.ts';

const directory = resolve('captures');
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const lines = terminal[Symbol.asyncIterator]();

async function ask(prompt: string) {
  terminal.setPrompt(prompt);
  process.stdout.write(prompt);
  const line = await lines.next();
  return line.done ? undefined : line.value.trim();
}

async function captureLoop(context: BrowserContext) {
  console.log('Examples: #profile   or   #app >> iframe[name="editor"] >> .profile-dialog');
  console.log('Each successful capture replaces modal.html and modal.json. Type :quit to exit.');
  while (true) {
    const scope = await ask('Scope > ');
    if (scope === undefined || scope === ':quit') break;
    try {
      const pages = context.pages().filter(tab => !/^(chrome|edge|devtools|chrome-extension):/.test(tab.url()));
      if (!pages.length) throw new Error('No application tabs available. Open or share the app tab first.');
      let page = pages[0];
      if (pages.length > 1) {
        for (const [index, tab] of pages.entries()) {
          console.log(`${index + 1}. ${await tab.title()}`);
        }
        const choice = await ask('Tab number > ');
        if (choice === undefined || choice === ':quit') break;
        page = pages[Number(choice) - 1];
      }
      if (!page) throw new Error('Select an open browser tab by number.');
      const result = await capture(page, scope);
      await saveCapture(directory, result);
      const count = result.metadata.elements.length;
      console.log(`Captured 1 container with ${count} ${count === 1 ? 'control' : 'controls'} in ${directory}`);
      console.log('Review modal.json and modal.html for sensitive content before sharing.');
    } catch (error) {
      console.error('Capture failed:', error instanceof Error ? error.message : error);
    }
  }
}

async function main() {
  const [flag, ...args] = process.argv.slice(2);
  if (flag !== undefined && flag !== '--connect') {
    throw new Error('Use npm start to launch Chromium or npm run connect to attach.');
  }
  const attach = flag === '--connect';
  if (attach && !args.length) {
    console.log('Share selected tabs: extension edge | extension chrome');
    console.log('Local remote debugging: debug edge | debug chrome | debug <port>');
    const choice = await ask('Connect > ');
    if (choice === undefined || choice === ':quit') return;
    args.push(...choice.split(/\s+/));
  }

  const browser = attach ? await connectBrowser(args) : await chromium.launch({ headless: false });
  try {
    browser.on('disconnected', () => terminal.close());
    const context = attach ? browser.contexts()[0] : await browser.newContext({ viewport: null });
    if (!context) throw new Error('The connected browser did not provide a browser context.');
    if (attach) {
      console.log('Connected. Open your modal and enter its CSS scope. :quit leaves your browser open.');
    } else {
      context.on('page', page => page.on('close', () => {
        if (!context.pages().length) terminal.close();
      }));
      await context.newPage();
      console.log('Open your app in Chromium, sign in and open the modal. Then enter a CSS scope here.');
    }
    await captureLoop(context);
  } finally {
    // Playwright disconnects an attached browser, but closes one we launched.
    await browser.close();
  }
}

try {
  await main();
} catch (error) {
  console.error('Browser session failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  terminal.close();
}
