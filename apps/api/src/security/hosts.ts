/**
 * The `Host` header check: a defense against DNS rebinding.
 *
 * A page on `evil.example` can make its own name resolve to 127.0.0.1 (or to an internal
 * address) and then call this API from the browser as a same-origin request. The browser still
 * sends `Host: evil.example`, so refusing every `Host` that isn't one of this app's names stops
 * it. The header is read raw: `X-Forwarded-Host` and the like are never consulted, and a missing
 * header is refused.
 *
 * `/healthz` and `/readyz` are exempt: load balancers and orchestrators probe them by IP address,
 * and they say only up or down.
 */
import type { FastifyInstance } from 'fastify';

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

/** Paths answered whatever the `Host`. Matched against the route, not the raw URL. */
const HOST_EXEMPT_ROUTES = new Set(['/healthz', '/readyz']);

/** `host:port`, plus the bare host when the port is the protocol's default (both are valid). */
function withPort(hostname: string, port: number, defaultPort: number): string[] {
  return port === defaultPort ? [hostname, `${hostname}:${port}`] : [`${hostname}:${port}`];
}

/**
 * The `Host` values to accept.
 *
 * - Dev mode: this machine's loopback names with the API's port.
 * - GitHub sign-in: the host of the callback URL, which is the app's public origin.
 * - Either way, any `ALLOWED_HOSTS` entries (for example a dev server that proxies to the API
 *   and forwards its own `Host`).
 */
export function allowedHosts({
  port,
  callbackUrl,
  extra,
}: {
  port: number;
  callbackUrl?: string;
  extra: string[];
}): string[] {
  const hosts: string[] = [];
  if (callbackUrl) {
    const url = new URL(callbackUrl);
    const defaultPort = url.protocol === 'https:' ? 443 : 80;
    hosts.push(...withPort(url.hostname, url.port ? Number(url.port) : defaultPort, defaultPort));
  } else {
    for (const hostname of LOOPBACK_HOSTNAMES) {
      hosts.push(...withPort(hostname, port, 80));
    }
  }
  hosts.push(...extra);
  return [...new Set(hosts.map((host) => host.toLowerCase()))];
}

/** Refuses requests whose `Host` isn't allowed, with 421 and no detail. Register it first. */
export function registerHostCheck(app: FastifyInstance, hosts: readonly string[]): void {
  const allowed = new Set(hosts.map((host) => host.toLowerCase()));
  app.addHook('onRequest', async (request, reply) => {
    if (
      request.routeOptions.url !== undefined &&
      HOST_EXEMPT_ROUTES.has(request.routeOptions.url)
    ) {
      return;
    }
    const host = request.headers.host;
    if (typeof host !== 'string' || !allowed.has(host.toLowerCase())) {
      return reply.code(421).send({ error: 'Misdirected Request' });
    }
  });
}
