import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errors, type FrameLocator, type Page } from 'playwright';
import { extractModal } from './extract.ts';

export async function resolveScope(page: Page, scope: string) {
  const framePath = scope.split('>>').map(part => part.trim());
  const modalSelector = framePath.pop();
  if (!modalSelector || framePath.includes('')) {
    throw new Error('Enter a CSS selector for each frame and the modal, e.g. #app >> #profile.');
  }

  const context = await resolveFramePath(page, framePath);
  const root = await resolveVisible(context, modalSelector, 'modal');
  return { context, root, framePath, modalSelector };
}

export async function capture(page: Page, scope: string) {
  const { root, framePath, modalSelector } = await resolveScope(page, scope);
  const { html, elements } = await root.evaluate(extractModal, false);
  return { html, metadata: { framePath, modalSelector, elements } };
}

export async function resolveFramePath(page: Page, framePath: string[]): Promise<Page | FrameLocator> {
  if (framePath.includes('')) {
    throw new Error('Enter a CSS selector for each frame; frame paths cannot contain empty selectors.');
  }

  let context: Page | FrameLocator = page;
  for (const selector of framePath) {
    const frame = await resolveVisible(context, selector, 'frame');
    if (!await frame.evaluate(el => el.matches('iframe, frame'))) {
      throw new Error(`"${selector}" is not an iframe or frame.`);
    }
    context = frame.contentFrame();
  }
  return context;
}

async function resolveVisible(context: Page | FrameLocator, selector: string, kind: string) {
  const matches = context.locator(`css=${selector}`).filter({ visible: true });
  try {
    await matches.first().waitFor({ state: 'visible', timeout: 5000 });
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
    throw new Error(`No visible ${kind} matched "${selector}" within 5 seconds. Check the tab and frame path.`);
  }
  const count = await matches.count();
  if (count !== 1) {
    throw new Error(`Found ${count} visible ${kind} matches for "${selector}". Use a more specific selector.`);
  }
  return matches;
}

export async function saveCapture(directory: string, result: Awaited<ReturnType<typeof capture>>) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'modal.html'), `${result.html}\n`);
  await writeFile(join(directory, 'modal.json'), `${JSON.stringify(result.metadata, null, 2)}\n`);
}
