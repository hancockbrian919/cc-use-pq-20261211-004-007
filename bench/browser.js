import { access } from 'node:fs/promises';
import { chromium } from 'playwright-core';

export async function launch() {
  const choices = [
    process.env.CHROME_BIN,
    chromium.executablePath(),
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  for (const executablePath of choices) {
    try {
      await access(executablePath);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EACCES') continue;
      throw error;
    }
    return chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  }
  throw new Error('需要本机或冻结镜像提供的 Chromium，启动流程不安装浏览器');
}

export async function handset(browser, origin) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    serviceWorkers: 'block'
  });
  const page = await context.newPage();
  const devtools = await context.newCDPSession(page);
  await devtools.send('Network.enable');
  await devtools.send('Network.setCacheDisabled', { cacheDisabled: true });
  await devtools.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 65,
    downloadThroughput: 180000,
    uploadThroughput: 90000
  });
  await devtools.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.addInitScript(() => {
    window.stationLayoutShifts = [];
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) window.stationLayoutShifts.push(entry.value);
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
  return { context, page };
}

export async function measurements(page, stage) {
  const result = await page.evaluate(() => {
    const resources = performance.getEntriesByType('resource').map(entry => ({
      path: new URL(entry.name).pathname,
      requestedAt: Math.round(entry.startTime),
      duration: Math.round(entry.duration),
      bytes: entry.decodedBodySize,
      wire: entry.transferSize
    }));
    const nav = performance.getEntriesByType('navigation')[0];
    const paints = performance.getEntriesByType('paint');
    return {
      resources,
      dom: Math.round(nav.domContentLoadedEventEnd),
      firstContent: Math.round(paints.find(entry => entry.name === 'first-contentful-paint')?.startTime ?? 0),
      cls: window.stationLayoutShifts.reduce((sum, value) => sum + value, 0)
    };
  });
  const scripts = result.resources.filter(resource => resource.path.endsWith('.js'));
  const api = result.resources.filter(resource => resource.path.startsWith('/api/'));
  return {
    stage,
    dom: result.dom,
    firstContent: result.firstContent,
    cls: result.cls,
    scripts: {
      requests: scripts.length,
      bytes: scripts.reduce((sum, resource) => sum + resource.bytes, 0),
      wire: scripts.reduce((sum, resource) => sum + resource.wire, 0)
    },
    api: {
      requests: api.length,
      bytes: api.reduce((sum, resource) => sum + resource.bytes, 0)
    },
    resources: result.resources
  };
}
