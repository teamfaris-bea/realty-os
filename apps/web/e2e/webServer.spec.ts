// e2e/webServer.ts: a stack's web port is bound once and stays bound while its API starts (no browser needed).
import { createServer } from 'node:net';
import { expect, test } from 'playwright/test';
import { holdWebPort } from './webServer.js';

/** What another process gets when it asks for this port: 'bound', or the refusal's code. */
const bind = (port: number, host: string) =>
  new Promise<string>((ok) => {
    const s = createServer();
    s.once('error', (e: NodeJS.ErrnoException) => ok(e.code ?? String(e)));
    s.listen(port, host, () => s.close(() => ok('bound')));
  });

test('a stack’s web port is held from holdWebPort() on: nothing else can bind it before or after Vite serves on it', async () => {
  const web = await holdWebPort();
  try {
    // the gap the stacks used to leave open: the port is known, the API is starting, Vite is not up yet
    expect(await bind(web.port, 'localhost')).toBe('EADDRINUSE');
    expect((await fetch(`http://localhost:${web.port}/`)).status).toBe(503);

    await web.serve({ proxy: {} });
    expect(await bind(web.port, 'localhost')).toBe('EADDRINUSE');
    const page = await fetch(`http://localhost:${web.port}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    // HMR is on this port too (in middleware mode Vite would otherwise open its own on 24678, one per machine)
    expect(await page.text()).toContain('/@vite/client');
    await expect(web.serve({ proxy: {} })).rejects.toThrow('already serving');
  } finally {
    await web.close();
  }
});
