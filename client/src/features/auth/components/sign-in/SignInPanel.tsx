import React from 'react';
import { WelcomeHeader } from './WelcomeHeader';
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

/** Right form — all content centered in the column (no brand logo). */
export const SignInPanel: React.FC<Props> = (props) => (
  <section
    className="flex min-h-0 min-w-0 flex-col overflow-y-auto overflow-x-hidden bg-white"
    aria-labelledby="signin-heading"
  >
    {/* my-auto centers when there is room and scrolls from the top when not
        (justify-center would push the top out of reach on short screens). */}
    <div className="flex min-h-full flex-col items-center px-6 py-8 sm:px-12 sm:py-12">
      <div className="my-auto flex w-full max-w-[24rem] flex-col items-center">
        <WelcomeHeader />
        <div className="w-full">
          <SignInForm {...props} />
          <SignUpPrompt />
        </div>
      </div>
    </div>
  </section>
);
