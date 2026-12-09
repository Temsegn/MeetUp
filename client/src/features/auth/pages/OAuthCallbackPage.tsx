import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { refreshSession } from '../../../services/auth/auth.service';
import { useAuth } from '../../../contexts/AuthContext';

/** Older builds stashed the token here — clear any leftover copy. */
const LEGACY_OAUTH_HANDOFF_KEY = 'samtal_oauth_access_token';

/**
 * Completes Google OAuth. The API sets the HttpOnly refresh cookie and
 * redirects here with NO token in the URL; we exchange the cookie for an
 * in-memory access token via /auth/refresh.
 */
export const OAuthCallbackPage: React.FC = () => {
  const { refreshUser } = useAuth();
  const navigate = useNavigate();
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        sessionStorage.removeItem(LEGACY_OAUTH_HANDOFF_KEY);
        if (window.location.hash || window.location.search) {
          window.history.replaceState(null, '', window.location.pathname);
        }
        const ok = await refreshSession();
        if (!ok) {
          if (!cancelled) setError('Google sign-in could not be completed. Please try again.');
          return;
        }

        await refreshUser();
        if (!cancelled) navigate('/app', { replace: true });
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Google sign-in failed.');
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [refreshUser, navigate]);

  if (error) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#f5f7fa] px-4 text-center">
        <p className="text-sm text-red-600">{error}</p>
        <button
          type="button"
          className="rounded-full bg-[#016BE6] px-5 py-2 text-sm font-semibold text-white"
          onClick={() => navigate('/sign-in', { replace: true })}
        >
          Back to sign in
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f5f7fa] text-sm text-[#64748b]">
      Completing Google sign-in…
    </div>
  );
};
