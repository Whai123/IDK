import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

const apiOrigin = `http://127.0.0.1:${process.env.STARTUP_PORT || '4174'}`;

/**
 * The address the development server listens on. It defaults to loopback: the API trusts requests that reach it through this
 * server's proxy, so anyone who can reach the development server can control the workspace and start provider jobs.
 * Set STARTUP_DEV_HOST (for example 0.0.0.0 inside a container whose port is forwarded) only on a network you trust.
 */
export function devServerHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.STARTUP_DEV_HOST?.trim() || '127.0.0.1';
}

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
function exposureWarning(host: string): Plugin {
  return {
    name: 'startup-workspace-exposure-warning',
    configureServer(server) {
      if (loopbackHosts.has(host)) return;
      server.config.logger.warn(`\nSTARTUP_DEV_HOST=${host}: the development server is reachable beyond this computer. Anyone who can reach it can change the workspace and start provider jobs. Use it only on a network you trust.\n`);
    },
  };
}

const host = devServerHost();

export default defineConfig({
  plugins: [exposureWarning(host)],
  server: {
    host,
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: apiOrigin,
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (proxyReq, req) => {
            const origin = req.headers.origin;
            if (!origin) return;
            try {
              if (new URL(origin).host === req.headers.host) proxyReq.setHeader('origin', apiOrigin);
            } catch {
              // The API rejects malformed and cross-origin requests.
            }
          });
        },
      },
    },
  },
});
