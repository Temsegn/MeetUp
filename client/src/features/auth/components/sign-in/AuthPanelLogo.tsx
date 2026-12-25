import React from 'react';
import { Link } from 'react-router-dom';
import { AUTH_ASSETS } from '../../constants/auth.assets';

/**
 * Logo at the top of the white auth panels. Same artwork, height and top
 * offset as the blue panel's logo, so the two sit level side by side.
 */
export const AuthPanelLogo: React.FC = () => (
  <Link to="/" className="inline-flex shrink-0 justify-center" aria-label="Samtal home">
    <img
      src={AUTH_ASSETS.logoOnWhite}
      alt="Samtal"
      className="h-16 w-auto max-w-[20rem] object-contain xl:h-[4.5rem] xl:max-w-[22rem]"
    />
  </Link>
);
