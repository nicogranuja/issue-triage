/**
 * The GitHub OAuth web flow's two protocol steps, with no HTTP framework in them: building the
 * authorize URL, and exchanging the returned code for the user's token.
 *
 * Each sign-in gets a fresh `state` (checked on the way back, against cross-site request forgery
 * and login CSRF) and a PKCE code verifier, sent to GitHub only as its S256 challenge, so a code
 * intercepted on the redirect is useless without the verifier this server keeps. Both are 32
 * random bytes, base64url. GitHub's OAuth apps accept PKCE with S256 only (`plain` is refused):
 * https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
 *
 * Then two API calls with the user's token, which is used for them and dropped: who the user is,
 * and what access they have to the review repository.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { LOG_MESSAGE } from '../logging.js';

export const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const EXCHANGE_TIMEOUT_MS = 10_000;

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  /** The callback URL registered on the OAuth app. */
  redirectUri: string;
}

export interface Authorization {
  /** Where to send the browser. */
  url: string;
  /** Keep server side (in the pre-login session) and compare on the callback. */
  state: string;
  /** Keep server side; sent only with the code exchange. */
  codeVerifier: string;
}

function token(): string {
  return randomBytes(32).toString('base64url');
}

export function codeChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}

/**
 * Starts a sign-in. By default it asks for no scopes, so the token can do as little as possible:
 * read public information, which includes the signed-in user's permissions on a public repository.
 * A private review repository needs `repo` (see the README's Authentication section).
 */
export function createAuthorization(
  client: Pick<OAuthClient, 'clientId' | 'redirectUri'>,
  scopes: readonly string[] = [],
): Authorization {
  const state = token();
  const codeVerifier = token();
  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    state,
    code_challenge: codeChallenge(codeVerifier),
    code_challenge_method: 'S256',
    allow_signup: 'false',
    ...(scopes.length > 0 && { scope: scopes.join(' ') }),
  }).toString();
  return { url: url.toString(), state, codeVerifier };
}

/** Whether the callback's `state` is the one this sign-in started with, in constant time. */
export function stateMatches(expected: string, received: unknown): boolean {
  if (typeof received !== 'string' || expected === '') {
    return false;
  }
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A failed exchange. The message names GitHub's error code only, never the code or a token. */
export class OAuthError extends Error {
  override name = 'OAuthError';
  [LOG_MESSAGE]: string;

  constructor(message: string) {
    super(message);
    this[LOG_MESSAGE] = message;
  }
}

/** Exchanges the callback's code (with the PKCE verifier) for the user's access token. */
export async function exchangeCode(
  client: OAuthClient,
  { code, codeVerifier }: { code: string; codeVerifier: string },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code,
        redirect_uri: client.redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    throw new OAuthError('The GitHub token exchange did not complete');
  }
  if (!response.ok) {
    throw new OAuthError(`The GitHub token exchange failed with HTTP ${response.status}`);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  // GitHub reports a bad or expired code with a 200 and an `error` field.
  if (typeof body?.error === 'string') {
    const known = /^[a-z_]{1,64}$/.test(body.error) ? body.error : 'unknown';
    throw new OAuthError(`GitHub refused the token exchange: ${known}`);
  }
  if (typeof body?.access_token !== 'string' || body.access_token === '') {
    throw new OAuthError('The GitHub token exchange returned no token');
  }
  return body.access_token;
}

export const GITHUB_API_URL = 'https://api.github.com';
const API_TIMEOUT_MS = 10_000;

export interface GitHubUser {
  id: number;
  login: string;
}

async function getJson(
  url: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  what: string,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${accessToken}`,
        'user-agent': 'issue-triage',
        'x-github-api-version': '2022-11-28',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch {
    throw new OAuthError(`The GitHub ${what} request did not complete`);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: response.status, body };
}

/** The signed-in user (`GET /user`). */
export async function fetchUser(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
  apiUrl = GITHUB_API_URL,
): Promise<GitHubUser> {
  const { status, body } = await getJson(`${apiUrl}/user`, accessToken, fetchImpl, 'user');
  if (status !== 200 || !Number.isSafeInteger(body?.id) || typeof body?.login !== 'string') {
    throw new OAuthError(`The GitHub user request failed with HTTP ${status}`);
  }
  return { id: body.id as number, login: body.login };
}

/**
 * Whether the signed-in user may review: they have triage access or more to the repository.
 *
 * Read from `GET /repos/{owner}/{repo}` with the user's own token, whose `permissions` are the
 * caller's access. That works with no scope on a public repository. The collaborators endpoint
 * (`GET /repos/{owner}/{repo}/collaborators/{username}`) would need the `repo` and `read:org`
 * scopes, and push access, even for a public one:
 * https://docs.github.com/en/rest/collaborators/collaborators
 *
 * A 404 means the user can't see the repository (a private one, or no `repo` scope): no access.
 */
export async function canReviewRepository(
  accessToken: string,
  repository: { owner: string; name: string },
  fetchImpl: typeof fetch = fetch,
  apiUrl = GITHUB_API_URL,
): Promise<boolean> {
  const path = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
  const { status, body } = await getJson(`${apiUrl}${path}`, accessToken, fetchImpl, 'repository');
  if (status === 404 || status === 403) {
    return false;
  }
  if (status !== 200) {
    throw new OAuthError(`The GitHub repository request failed with HTTP ${status}`);
  }
  const permissions = body?.permissions as Record<string, unknown> | undefined;
  return ['admin', 'maintain', 'push', 'triage'].some((level) => permissions?.[level] === true);
}
