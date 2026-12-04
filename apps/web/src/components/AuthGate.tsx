import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';

import { api, ApiError } from '../api/client.ts';
import styles from './AuthGate.module.css';

/**
 * Shows the sign-in screen until someone is signed in, then the app, with the signed-in login and
 * a sign-out button for its top bar. In dev mode (no GitHub sign-in configured) the reviewer is
 * `local` and there is nothing to sign out of.
 *
 * If any API call answers 401 mid-session (the session expired, or was ended elsewhere), the app
 * gives way to a "signed out" screen with a sign-in link, instead of showing an API error.
 */
export function AuthGate({ children }: { children: (account: ReactNode) => ReactNode }) {
  const client = useQueryClient();
  const session = useQuery({ queryKey: ['session'], queryFn: api.session, retry: false });
  const logout = useMutation({
    mutationFn: api.logout,
    onSettled: () => {
      client.clear();
      void session.refetch();
    },
  });
  const [expired, setExpired] = useState(false);
  const signedInWithGitHub = session.data?.mode === 'github';

  useEffect(() => {
    if (!signedInWithGitHub) {
      return;
    }
    const onError = (error: unknown) => {
      if (error instanceof ApiError && error.status === 401) {
        setExpired(true);
      }
    };
    const unsubscribeQueries = client.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') {
        onError(event.action.error);
      }
    });
    const unsubscribeMutations = client.getMutationCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') {
        onError(event.action.error);
      }
    });
    return () => {
      unsubscribeQueries();
      unsubscribeMutations();
    };
  }, [client, signedInWithGitHub]);

  if (session.isPending) {
    return null;
  }
  if (expired) {
    return (
      <main className={styles.screen}>
        <h1>Issue Triage</h1>
        <p role="alert">
          You’ve been signed out: your session expired or was ended. Sign in again to keep
          reviewing.
        </p>
        <a className={styles.signIn} href="/auth/login">
          Sign in with GitHub
        </a>
      </main>
    );
  }
  if (session.isError) {
    const signedOut = session.error instanceof ApiError && session.error.status === 401;
    return (
      <main className={styles.screen}>
        <h1>Issue Triage</h1>
        {signedOut ? (
          <>
            <p>Sign in with GitHub to review triage suggestions.</p>
            <a className={styles.signIn} href="/auth/login">
              Sign in with GitHub
            </a>
          </>
        ) : (
          <p role="alert">{session.error.message}</p>
        )}
      </main>
    );
  }

  const { mode, login, canReview } = session.data;
  const signOut =
    mode === 'github' ? (
      <button
        type="button"
        className={styles.signOut}
        disabled={logout.isPending}
        onClick={() => {
          logout.mutate();
        }}
      >
        Sign out
      </button>
    ) : null;

  if (!canReview) {
    return (
      <main className={styles.screen}>
        <h1>Issue Triage</h1>
        <p>
          Signed in as <strong>{login}</strong>, who doesn’t have triage access to the review
          repository.
        </p>
        {signOut}
      </main>
    );
  }

  return children(
    <span className={styles.account}>
      <span title={mode === 'dev' ? 'Dev mode: no GitHub sign-in configured' : undefined}>
        {mode === 'dev' ? 'local (dev mode)' : login}
      </span>
      {signOut}
    </span>,
  );
}
