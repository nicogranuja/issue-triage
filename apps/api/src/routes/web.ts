/**
 * Serves the review UI's static build (`apps/web/dist`) from the API, when `WEB_DIST_DIR` is set
 * (the container image sets it). The UI calls `/api` and `/auth` on its own origin, so serving it
 * here keeps one origin for the session cookie, the `Host` check, and the cross-site check.
 *
 * The files are listed once at startup and each one gets its own route, so a request can only
 * ever reach a file that was in the build: there is no path to resolve, and nothing to escape.
 * Everything else falls through to the API's routes and its 404.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { FastifyPluginAsync } from 'fastify';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** Vite puts a content hash in every file name under `assets/`, so those never change. */
const IMMUTABLE = 'public, max-age=31536000, immutable';

export interface WebRouteOptions {
  /** The web app's build output, with `index.html` at the top. */
  distDir: string;
}

interface StaticFile {
  body: Buffer;
  contentType: string;
  cacheControl: string;
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)));
}

export const webRoutes: FastifyPluginAsync<WebRouteOptions> = async (app, { distDir }) => {
  const files = new Map<string, StaticFile>();
  for (const relative of await listFiles(distDir)) {
    const contentType = CONTENT_TYPES[path.extname(relative).toLowerCase()];
    if (!contentType) {
      continue;
    }
    const urlPath = `/${relative.split(path.sep).join('/')}`;
    files.set(urlPath, {
      body: await readFile(path.join(distDir, relative)),
      contentType,
      cacheControl: urlPath.startsWith('/assets/') ? IMMUTABLE : 'no-cache',
    });
  }
  const index = files.get('/index.html');
  if (!index) {
    throw new Error('WEB_DIST_DIR has no index.html: build the web app first');
  }
  // The UI keeps its state in the query string, so `/` is its only page.
  files.set('/', index);

  for (const [urlPath, file] of files) {
    app.get(urlPath, async (_request, reply) => {
      void reply
        .header('content-type', file.contentType)
        .header('cache-control', file.cacheControl)
        .header('x-content-type-options', 'nosniff');
      if (file.contentType.startsWith('text/html')) {
        // Nothing frames the review UI (clickjacking).
        void reply.header('content-security-policy', "frame-ancestors 'none'");
      }
      return reply.send(file.body);
    });
  }
};
