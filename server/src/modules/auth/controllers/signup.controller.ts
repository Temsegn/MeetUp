import { Request, Response } from 'express';
import { AuthDeps, authRepository } from '../auth.repository';
import { createSignupService } from '../services/signup.service';
import { toSafeUser, getRequestContext } from '../auth.types';
import { SignupInput } from '../auth.validation';

export function createSignupController(deps: AuthDeps = authRepository) {
  const signupService = createSignupService(deps);

  return {
    /** POST /auth/signup */
    async signup(req: Request, res: Response): Promise<void> {
      const body = res.locals.body as SignupInput;
      const ctx = getRequestContext(req);
      const { user } = await signupService.signup({ ...body, ctx });

      // No tokens/cookie: the account must verify its email before signing in.
      res.status(201).json({ user: toSafeUser(user), verificationRequired: true });
    },
  };
}
