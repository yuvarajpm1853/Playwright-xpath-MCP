import { chromium, type Browser } from 'playwright';

export async function connectBrowser(
  [mode, target, ...rest]: string[],
  log: (message: string) => void = console.log,
): Promise<Browser> {
  const channel = target === 'edge' ? 'msedge' : target === 'chrome' ? 'chrome' : undefined;
  if (mode === 'extension' && channel) {
    const profile = rest.join(' ');
    if (profile && !/^(Default|Profile \d+)$/.test(profile)) {
      throw new Error('Use the profile directory name, e.g. Default or Profile 1.');
    }
    const suffix = profile ? `/${encodeURIComponent(profile)}` : '';
    log('Approve Project Z in the Playwright Extension and choose the tab to share.');
    return chromium.connectOverCDP(`extension://${channel}${suffix}`, {
      noDefaults: true,
      timeout: 120_000,
      headers: {
        'x-playwright-extension-client-name': 'Project Z',
        'x-playwright-extension-tab-group': 'false',
        'x-playwright-extension-close-tabs-on-disconnect': 'false',
      },
    });
  }

  if (mode === 'debug' && !rest.length && target) {
    if (channel) {
      log(`Enable remote debugging in ${target}://inspect/#remote-debugging and approve the connection.`);
      return chromium.connectOverCDP(`remote-debugging://${channel}`, {
        noDefaults: true,
        timeout: 120_000,
      });
    }
    if (!/^[1-9]\d{0,4}$/.test(target) || Number(target) > 65535) {
      throw new Error('Use chrome, edge, or a local debugging port between 1 and 65535.');
    }
    return chromium.connectOverCDP(`http://127.0.0.1:${target}`, { noDefaults: true });
  }

  throw new Error('Use "extension chrome", "extension edge", "debug chrome", "debug edge" or "debug <port>".');
}
