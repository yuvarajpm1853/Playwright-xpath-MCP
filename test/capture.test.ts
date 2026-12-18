import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, afterEach, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { capture, saveCapture } from '../src/capture.ts';

let browser: Browser;
let page: Page;

before(async () => { browser = await chromium.launch(); });
beforeEach(async () => { page = await browser.newPage(); });
afterEach(async () => { await page.close(); });
after(async () => { await browser.close(); });

const queryModal = '[role="dialog"]:has(h2:text-is("Create Query"))';

test('keeps modal attributes, captions, live checked state and SVG accessibility in the main document', async () => {
  await page.setContent(`
    <div role="dialog" aria-describedby="hint" aria-modal="true" data-state="open" tabindex="-1">
      <h2>Create Query</h2>
      <div>Measures</div><span class="" id="hint">Choose one</span>
      <input id="all" type="checkbox" checked>
      <input id="price" type="checkbox" aria-label="Price" aria-controls="results">
      <button tabindex="0" aria-expanded="false" data-state="closed" style="color:red">
        <svg aria-hidden="true" viewBox="0 0 24 24" stroke="currentColor" fill="url(#paint)">
          <path d="M18 6 6 18" fill="#242424" style="opacity:0.5" onclick="unexpected()"></path>
          <g transform="translate(1 1)">
            <path d="M6 6 12 12" fill-rule="evenodd" stroke="url(#paint)"></path>
          </g>
          <foreignObject><button>Unexpected</button></foreignObject>
        </svg>Close
      </button>
    </div>`);
  await page.locator('#all').uncheck();
  await page.locator('#price').check();

  const { html, metadata } = await capture(page, queryModal);
  assert.deepEqual(metadata.framePath, []);
  assert.match(html, /aria-describedby="hint"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /data-state="open"/);
  assert.match(html, /tabindex="-1"/);
  assert.match(html, /<div>Measures<\/div>/);
  assert.match(html, /<span[^>]*class=""[^>]*>Choose one<\/span>/);
  assert.match(html, /<svg[^>]*viewBox="0 0 24 24"[^>]*aria-hidden="true">/);
  assert.match(html, /<path[^>]*fill="#242424"[^>]*d="M18 6 6 18"><\/path>/);
  assert.match(html, /<g transform="translate\(1 1\)"><path[^>]*fill-rule="evenodd"[^>]*d="M6 6 12 12"><\/path><\/g>/);
  assert.doesNotMatch(html, /style=|onclick=|url\(|foreignObject|Unexpected/);
  assert.equal(metadata.elements.length, 3);
  const [all, price, close] = metadata.elements;
  assert.equal(all?.attributes.checked, undefined);
  assert.equal(price?.attributes.checked, '');
  assert.equal(price?.attributes['aria-controls'], 'results');
  assert.equal(close?.attributes['aria-expanded'], 'false');
  assert.equal(close?.attributes['data-state'], 'closed');
  assert.equal(close?.attributes.tabindex, '0');
  assert.equal(close?.text, 'Close');
});

test('selects the named sibling iframe even when both contain the same dialog heading', async () => {
  await page.setContent(`
    <iframe name="other" srcdoc="<div role='dialog'><h2>Create Query</h2><button>Wrong</button></div>"></iframe>
    <iframe name="planning" srcdoc="<div role='dialog'><h2>Create Query</h2><button>Create</button></div>"></iframe>`);
  const { html, metadata } = await capture(page, `iframe[name="planning"] >> ${queryModal}`);
  assert.deepEqual(metadata.framePath, ['iframe[name="planning"]']);
  assert.deepEqual(metadata.elements.map(el => el.text), ['Create']);
  assert.doesNotMatch(html, /Wrong/);
});

test('follows the explicit frame chain and selects only the visible modal', async () => {
  await page.route('https://editor.example.test/', route => route.fulfill({
    contentType: 'text/html',
    body: `
      <button>Outside</button>
      <div class="profile" style="display:none"><button>Hidden copy</button></div>
      <div role="dialog" class="profile">
        <label for="name">First name</label><input id="name" required>
        <span id="cityLabel">City</span><input aria-labelledby="cityLabel">
        <button data-testid="save"><span>Save</span></button>
        <div role="button" aria-disabled="true">Cancel</div>
      </div>`,
  }));
  await page.setContent(`
    <div class="profile">Wrong document</div>
    <iframe id="app" srcdoc="<iframe name='editor' src='https://editor.example.test/'></iframe>"></iframe>`);

  const { html, metadata } = await capture(page, '#app >> iframe[name="editor"] >> .profile');
  assert.deepEqual(metadata.framePath, ['#app', 'iframe[name="editor"]']);
  assert.equal(metadata.modalSelector, '.profile');
  assert.match(html, /^<div class="profile" role="dialog">/);
  assert.doesNotMatch(html, /Outside|Hidden copy|Wrong document|iframe/);
  assert.deepEqual(metadata.elements.map(el => [el.tag, el.label ?? el.text, el.enabled]), [
    ['input', 'First name', true], ['input', 'City', true],
    ['button', 'Save', true], ['div', 'Cancel', false],
  ]);
  assert.equal(metadata.elements[2]?.attributes['data-testid'], 'save');
});

test('filters form data and active content from both files without changing live inputs', async t => {
  await page.setContent(`
    <div id="profile" data-record="private-record">
      <p>private-details</p>
      <label>Password<input type="password" value="private-password"></label>
      <input type="hidden" name="private-hidden">
      <textarea>private-notes</textarea>
      <select><option selected>private-option</option></select>
      <div contenteditable><b>private-edit</b></div>
      <div role="combobox">private-selection<span>private-caption</span><input placeholder="Search"></div>
      <div role="slider" aria-valuenow="private-number" aria-valuetext="private-description"></div>
      <a href="https://example.test/private-url">Help</a>
      <script type="application/json">private-data</script>
      <button onclick="private-handler()" disabled>Save</button>
    </div>`);
  await page.locator('input[type=password]').fill('private-typed');
  const dir = await mkdtemp(join(tmpdir(), 'modal-capture-'));
  const htmlPath = join(dir, 'modal.html');
  const jsonPath = join(dir, 'modal.json');
  t.after(async () => {
    await rm(htmlPath, { force: true });
    await rm(jsonPath, { force: true });
    await rmdir(dir);
  });
  await saveCapture(dir, await capture(page, '#profile'));
  const html = await readFile(htmlPath, 'utf8');
  const json = await readFile(jsonPath, 'utf8');
  assert.doesNotMatch(html + json, /private-|<script|onclick|value=|href=/);
  assert.match(html, /<input type="password">/);
  assert.match(html, /<input placeholder="Search">/);
  assert.match(html, /aria-valuetext="\[redacted\]"/);
  const { elements } = JSON.parse(json);
  assert.equal(elements[0].label, 'Password');
  assert.equal(elements.at(-1).enabled, false);
  assert.equal(await page.locator('input[type=password]').inputValue(), 'private-typed');

  await page.setContent('<div id="next"><button>Continue</button></div>');
  await saveCapture(dir, await capture(page, '#next'));
  assert.equal((await readFile(htmlPath, 'utf8')).trim(), '<div id="next"><button>Continue</button></div>');
  assert.equal(JSON.parse(await readFile(jsonPath, 'utf8')).modalSelector, '#next');
});

test('rejects ambiguous frames or modals and incomplete paths rather than broadening scope', async () => {
  await page.setContent(`
    <iframe></iframe><iframe></iframe>
    <div class="dialog">One</div><div class="dialog" id="second">Two</div>`);
  await assert.rejects(capture(page, 'iframe >> .dialog'), /2 visible frame matches/);
  await assert.rejects(capture(page, '.dialog'), /2 visible modal matches/);
  await assert.rejects(capture(page, '#second >> #form'), /not an iframe/);
  await assert.rejects(capture(page, '#app >> '), /Enter a CSS selector/);
  await assert.rejects(capture(page, 'body'), /not the whole document/);
});
