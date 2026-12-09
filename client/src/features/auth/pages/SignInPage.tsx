import React from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { AuthShell, AuthMain } from '../components/AuthShell';
import { SignInPanel } from '../components/sign-in/SignInPanel';
import { ProductShowcase } from '../components/sign-in/ProductShowcase';
import { useSignIn } from '../hooks/useSignIn';

/**
 * Sign In — full-bleed, no marketing nav.
 * Large: blue promo left + form right. Mobile: form only.
 */
export const SignInPage: React.FC = () => {
  const [params] = useSearchParams();
  const location = useLocation();
  const oauthError = params.get('error');
  const stateError =
    location.state && typeof location.state === 'object' && 'error' in location.state
      ? String((location.state as { error?: string }).error ?? '')
      : '';
  const stateMessage =
    location.state && typeof location.state === 'object' && 'message' in location.state
      ? String((location.state as { message?: string }).message ?? '')
      : '';
  const {
    values,
    setField,
    fieldErrors,
    error,
    loading,
    showPassword,
    setShowPassword,
    submit,
    needsVerification,
    resendVerification,
    resendLoading,
    resendMessage,
  } = useSignIn();

  const oauthMessage =
    oauthError === 'google_not_configured'
      ? 'Google sign-in is not configured on the server yet.'
      : oauthError === 'google_denied' || oauthError === 'google_failed'
        ? 'Google sign-in was cancelled or failed. Try again.'
        : oauthError === 'google_email_unverified'
          ? 'Your Google account email is not verified. Verify it with Google, or sign in with your password.'
          : oauthError === 'account_suspended'
            ? 'Your account has been suspended. Contact support for help.'
            : '';

  return (
    <AuthShell>
      <AuthMain>
        <ProductShowcase />
        <SignInPanel
          values={values}
          fieldErrors={fieldErrors}
          error={error || stateError || oauthMessage}
          infoMessage={stateMessage}
          loading={loading}
          showPassword={showPassword}
          setField={setField}
          setShowPassword={setShowPassword}
          onSubmit={submit}
          needsVerification={needsVerification}
          resendVerification={resendVerification}
          resendLoading={resendLoading}
          resendMessage={resendMessage}
        />
      </AuthMain>
    </AuthShell>
  );
};
