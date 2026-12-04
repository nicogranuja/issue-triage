import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from '../src/App.tsx';
import { AuthGate } from '../src/components/AuthGate.tsx';
import { ToastProvider } from '../src/components/Toasts.tsx';
import { FakeApi, suggestion } from './fake-api.ts';

/** The fake review API behind a GitHub session that can be ended mid-test. */
function signedInApi(mode: 'github' | 'dev' = 'github') {
  const api = new FakeApi([suggestion(1), suggestion(2)]);
  const state = { signedIn: true };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
      'http://localhost',
    );
    if (url.pathname === '/auth/session') {
      return state.signedIn
        ? json(200, { mode, login: mode === 'dev' ? 'local' : 'alice', canReview: true })
        : json(401, { error: 'Not signed in' });
    }
    if (!state.signedIn) {
      return json(401, { error: 'Sign in with GitHub to review' });
    }
    return api.fetch(input, init);
  }) as typeof globalThis.fetch;
  return { api, state, fetch };
}

function renderGate(fetch: typeof globalThis.fetch) {
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AuthGate>{(account) => <App account={account} />}</AuthGate>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), client };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a session that ends mid-review', () => {
  it('shows a signed-out screen with a sign-in link, not an API error', async () => {
    const { state, fetch } = signedInApi();
    const { user } = renderGate(fetch);
    await screen.findByRole('heading', { level: 2, name: 'Issue number 1' });
    expect(screen.getByText('alice')).toBeInTheDocument();

    // The session expires; the next review answers 401.
    state.signedIn = false;
    await user.keyboard('a');

    expect(await screen.findByText(/You’ve been signed out/)).toHaveAttribute('role', 'alert');
    expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute(
      'href',
      '/auth/login',
    );
    expect(screen.queryByText('Sign in with GitHub to review')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Suggestions to review' })).not.toBeInTheDocument();
  });

  it('shows it when a background refresh answers 401, too', async () => {
    const { state, fetch } = signedInApi();
    const { client } = renderGate(fetch);
    await screen.findByRole('heading', { level: 2, name: 'Issue number 1' });

    state.signedIn = false;
    // What the queue's 30-second poll does.
    await client.refetchQueries({ queryKey: ['queue'] });

    expect(await screen.findByText(/You’ve been signed out/)).toHaveAttribute('role', 'alert');
  });

  it('leaves dev mode alone: a 401 there is not a sign-in to renew', async () => {
    const { state, fetch } = signedInApi('dev');
    const { client } = renderGate(fetch);
    await screen.findByRole('heading', { level: 2, name: 'Issue number 1' });

    state.signedIn = false;
    await client.refetchQueries({ queryKey: ['queue'] });

    expect(screen.queryByText(/You’ve been signed out/)).not.toBeInTheDocument();
  });
});
