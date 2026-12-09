import { Request, Response, NextFunction } from 'express';
import { publicFrontendUrl } from '../../../config/env';
import { AuthDeps, authRepository } from '../auth.repository';
import { createGoogleAuthService, isGoogleOAuthConfigured } from '../services/google-auth.service';
import { getRequestContext } from '../auth.types';
import {
  OAUTH_STATE_COOKIE_NAME,
  clearOAuthStateCookie,
  readCookie,
  setOAuthStateCookie,
  setRefreshCookie,
} from '../security/cookie-config';
import { createOAuthState } from '../security/oauth-state';

export function createGoogleAuthController(deps: AuthDeps = authRepository) {
  const google = createGoogleAuthService(deps);

  return {
    /** GET /auth/google — redirect to Google consent. */
    start(req: Request, res: Response, next: NextFunction): void {
      try {
        if (!isGoogleOAuthConfigured()) {
          res.redirect(publicFrontendUrl('/auth?error=google_not_configured'));
          return;
        }
        const state = createOAuthState();
        setOAuthStateCookie(res, state);
        res.redirect(google.getAuthorizationUrl(state));
      } catch (err) {
        next(err);
      }
    },

    /** GET /auth/google/callback — exchange code, set session, redirect to app. */
    async callback(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const code = typeof req.query.code === 'string' ? req.query.code : '';
        const state = typeof req.query.state === 'string' ? req.query.state : '';
        const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
        const cookieState = readCookie(req, OAUTH_STATE_COOKIE_NAME);
        clearOAuthStateCookie(res);

        if (oauthError || !code || !state) {
          res.redirect(publicFrontendUrl('/auth?error=google_denied'));
          return;
        }

        const ctx = getRequestContext(req);
        const { session } = await google.handleCallback(code, state, cookieState, ctx);
        setRefreshCookie(res, session.refreshToken, session.expiresAt.getTime() - Date.now());

        // No token in the URL (it would land in proxy logs and history).
        // The SPA calls /auth/refresh with the HttpOnly cookie set above.
        const redirect = new URL(publicFrontendUrl('/auth/oauth/callback'));
        res.redirect(redirect.toString());
      } catch (err) {
        // Prefer redirect over JSON so the browser UX stays on the SPA.
        const message = err instanceof Error ? err.message : 'google_failed';
        const code =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'google_failed';
        const errorKey =
          code === 'ACCOUNT_SUSPENDED'
            ? 'account_suspended'
            : code === 'GOOGLE_EMAIL_UNVERIFIED'
              ? 'google_email_unverified'
              : 'google_failed';
        res.redirect(
          publicFrontendUrl(
            `/auth?error=${encodeURIComponent(errorKey)}&detail=${encodeURIComponent(message)}`
          )
        );
      }
    },
  };
}
