import React from 'react';
import { SIGN_IN_COPY } from '../../constants/sign-in.constants';

/** Sign-in heading. No logo here: the brand is already on the left panel. */
export const WelcomeHeader: React.FC = () => (
  <header className="mb-6 w-full text-center">
    <h1
      id="signin-heading"
      className="m-0 text-[1.5rem] font-bold leading-tight tracking-[-0.03em] text-[#0F172A] sm:text-[1.75rem]"
    >
      {SIGN_IN_COPY.title}
    </h1>
  </header>
);
