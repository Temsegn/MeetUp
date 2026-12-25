import React from 'react';
import { SIGN_IN_COPY } from '../../constants/sign-in.constants';

/** Sign-in heading (the logo sits at the top of the panel, level with the left one). */
export const WelcomeHeader: React.FC = () => (
  <header className="mb-6 w-full text-center">
    <h1
      id="signin-heading"
      className="m-0 text-[1.5rem] font-bold leading-tight tracking-[-0.03em] text-[#0F172A] sm:text-[1.75rem]"
    >
      {SIGN_IN_COPY.title}
    </h1>
    <p className="mt-1.5 text-[0.9375rem] text-[#64748B]">{SIGN_IN_COPY.subtitle}</p>
  </header>
);
