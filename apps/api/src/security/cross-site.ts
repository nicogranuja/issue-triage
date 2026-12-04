/**
 * Cross-site request refusal, defense in depth against CSRF.
 *
 * The main defenses are elsewhere: every route that changes data takes only JSON (a cross-site
 * form can send only form encodings or text/plain, and a cross-site `fetch` with JSON or DELETE
 * needs a CORS preflight this API never grants), and the session cookie is SameSite=Lax. This
 * adds a check of what the browser says about the request's origin, on every method that can
 * change something:
 *
 * - `Sec-Fetch-Site`, when present, must be `same-origin`.
 * - Otherwise `Origin`, when present, must name the same host as `Host` (already checked
 *   against the allowlist). `Origin: null` is refused.
 * - With neither, the caller isn't a browser that could be tricked (curl, scripts), so it
 *   passes on to authentication like any other request.
 *
 * The webhook is exempt: GitHub's server calls it, and it authenticates by signature.
 */
import type { FastifyInstance } from 'fastify';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const EXEMPT_ROUTES = new Set(['/webhooks/github']);

/** Whether `origin` names the host in `host` (`Host` may spell out the default port). */
function sameHost(origin: string, host: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin === 'null' || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return false;
  }
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  const names = url.port === '' ? [url.host, `${url.host}:${defaultPort}`] : [url.host];
  return names.includes(host.toLowerCase());
}

export function registerCrossSiteCheck(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) {
      return;
    }
    if (request.routeOptions.url !== undefined && EXEMPT_ROUTES.has(request.routeOptions.url)) {
      return;
    }
    const site = request.headers['sec-fetch-site'];
    const origin = request.headers.origin;
    const host = request.headers.host;
    const refused =
      site !== undefined
        ? site !== 'same-origin'
        : origin !== undefined && (host === undefined || !sameHost(origin, host));
    if (refused) {
      return reply.code(403).send({ error: 'Cross-site request refused' });
    }
  });
}
