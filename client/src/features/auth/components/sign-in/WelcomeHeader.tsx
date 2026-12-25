import React from 'react';
import { Link } from 'react-router-dom';
import { AUTH_ASSETS } from '../../constants/auth.assets';
import { SIGN_IN_COPY } from '../../constants/sign-in.constants';

/** Sign-in header: the left-panel logo (dark-text copy, same size) + heading. */
export const WelcomeHeader: React.FC = () => (
  <header className="mb-6 flex w-full flex-col items-center text-center">
    <Link to="/" className="mb-4 inline-flex justify-center" aria-label="Samtal home">
      <img
        src={AUTH_ASSETS.logoOnWhite}
        alt="Samtal"
        className="h-16 w-auto max-w-[20rem] object-contain xl:h-[4.5rem] xl:max-w-[22rem]"
      />
    </Link>
    <h1
      id="signin-heading"
      className="m-0 text-[1.25rem] font-bold leading-tight tracking-[-0.02em] text-[#0F172A] sm:text-[1.375rem]"
    >
      {SIGN_IN_COPY.title}
    </h1>
  </header>
);
