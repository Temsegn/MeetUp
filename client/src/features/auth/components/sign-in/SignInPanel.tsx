import React from 'react';
import { WelcomeHeader } from './WelcomeHeader';
import { AuthPanelLogo } from './AuthPanelLogo';
import { SignInForm } from './SignInForm';
import { SignUpPrompt } from './SignUpPrompt';
import type { SignInFormValues, FieldErrors } from '../../schemas/auth.schemas';

type Props = {
  values: SignInFormValues;
  fieldErrors: FieldErrors;
  error: string;
  infoMessage?: string;
  loading: boolean;
  showPassword: boolean;
  setField: <K extends keyof SignInFormValues>(key: K, value: SignInFormValues[K]) => void;
  setShowPassword: React.Dispatch<React.SetStateAction<boolean>>;
  onSubmit: (e: React.FormEvent) => void;
  needsVerification?: boolean;
  resendVerification?: () => void;
  resendLoading?: boolean;
  resendMessage?: string;
};

/** Right form: logo level with the left logo, form centered below. */
export const SignInPanel: React.FC<Props> = (props) => (
  <section
    className="flex min-h-0 min-w-0 flex-col overflow-y-auto overflow-x-hidden bg-white"
    aria-labelledby="signin-heading"
  >
    {/* my-auto centers when there is room and scrolls from the top when not
        (justify-center would push the top out of reach on short screens). */}
    <div className="flex min-h-full flex-col items-center px-6 py-8 sm:px-12 xl:py-10">
      {/* Same top padding + height as the left logo → the two logos line up. */}
      <AuthPanelLogo />
      <div className="my-auto flex w-full max-w-[24rem] flex-col items-center pt-6">
        <WelcomeHeader />
        <div className="w-full">
          <SignInForm {...props} />
          <SignUpPrompt />
        </div>
      </div>
    </div>
  </section>
);
