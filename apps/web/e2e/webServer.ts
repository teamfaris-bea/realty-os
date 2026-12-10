// The web front end of an e2e stack (e2e/*/stack.ts), on a port that is taken once and never given back.
//
// A stack needs its web origin before its API starts (the API checks request origins against it), and Vite needs the
// API's port for its /api proxy, so the web port is known several seconds before Vite can serve. Picking a free port,
// releasing it and letting Vite bind it later leaves that port open to any other process in between (another
// worker's API listening on port 0): "Port 33005 is already in use". Vite's own listen() cannot close the gap either:
// it probes the port on the wildcard addresses and binds afterwards, and for port 0 it picks a port, releases it and
// binds it again (vite 8 httpServerStart).
//
// So the helper binds the port itself: holdWebPort() listens on port 0 (the kernel assigns the port and the socket
// stays bound until close()), and serve() runs Vite in middleware mode on that same server once the API is up. The
// port is never unbound, so nothing can take it.
import { createServer as createHttpServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Connect, type ServerOptions, type ViteDevServer, createServer } from 'vite';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** What a stack may set on its Vite server; the port, the host and the server itself belong to the helper. */
export type WebServerOptions = Omit<ServerOptions, 'port' | 'strictPort' | 'host' | 'middlewareMode' | 'ws' | 'hmr'>;

export interface WebServer {
  /** the bound port: `http://localhost:<port>` is the stack's web origin */
  port: number;
  /** start Vite (apps/web's vite.config.ts) on the held port; call once, when the API's port is known */
  serve(server: WebServerOptions): Promise<void>;
  /** stop Vite and release the port */
  close(): Promise<void>;
}

/** Bind a free port on `host` and keep it. Until serve() every request is answered 503. */
export async function holdWebPort(host: 'localhost' | '127.0.0.1' = 'localhost'): Promise<WebServer> {
  let app: Connect.Server | null = null;
  let vite: ViteDevServer | null = null;
  const http = createHttpServer((req, res) => {
    if (app) app(req, res);
    else res.writeHead(503).end();
  });
  await new Promise<void>((ok, fail) => {
    http.once('error', fail);
    http.listen(0, host, () => {
      http.off('error', fail);
      ok();
    });
  });
  const address = http.address();
  if (!address || typeof address !== 'object') throw new Error('the web server has no port');
  const port = address.port;

  const close = async (): Promise<void> => {
    await vite?.close();
    await new Promise<void>((ok) => {
      http.close(() => ok());
      // Vite does not own this server in middleware mode: end the browser's kept-alive and HMR connections here
      http.closeAllConnections();
    });
  };

  return {
    port,
    async serve(server) {
      if (vite) throw new Error('the web server is already serving');
      try {
        vite = await createServer({
          root: webRoot,
          configFile: resolve(webRoot, 'vite.config.ts'),
          logLevel: 'error',
          // middlewareMode.server: the /api proxy's upgrade handling; ws.server: HMR on this port (not on 24678)
          server: { ...server, port, host, middlewareMode: { server: http }, ws: { server: http } },
        });
        app = vite.middlewares;
      } catch (e) {
        await close();
        throw e;
      }
    },
    close,
  };
}
