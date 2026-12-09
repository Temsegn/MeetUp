import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  authService,
  setAccessToken,
  refreshSession,
  getAccessToken,
  subscribeSessionExpired,
  getSessionEndReason,
  User,
} from '../services/auth/auth.service';
import { workspaceService, WorkspaceMembership } from '../services/workspace/workspace.service';

/**
 * Auth state for the app.
 *
 * The access token is held in memory only (see auth.service) and restored on
 * boot by exchanging the HttpOnly refresh cookie for a fresh access token.
 * Nothing sensitive is written to localStorage — the old localStorage-based
 * flow has been removed.
 */

interface AuthContextType {
  user: User | null;
  /** In-memory access token — used for the Socket.IO handshake. */
  token: string | null;
  initializing: boolean;
  workspaces: WorkspaceMembership[];
  activeWorkspace: WorkspaceMembership | null;
  signIn: (email: string, password: string, rememberMe: boolean) => Promise<void>;
  signUp: (
    name: string,
    email: string,
    password: string,
    rememberMe: boolean,
    extras?: { company?: string; teamSize?: string },
  ) => Promise<void>;
  signOut: () => Promise<void>;
  signOutAll: () => Promise<void>;
  /** Re-fetch the current user (e.g. after email verification). */
  refreshUser: () => Promise<void>;
  /** Re-fetch workspace memberships (e.g. after renaming a workspace). */
  refreshWorkspaces: () => Promise<void>;
  /** Replace in-memory user after profile/settings saves. */
  setUser: (user: User) => void;
  resendVerification: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | null>(null);

const SESSION_EXPIRED_MESSAGE = 'Session expired. Please sign in again.';

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const navigate = useNavigate();
  const [user, setUser] = useState<User | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [workspaces, setWorkspaces] = useState<WorkspaceMembership[]>([]);
  const userRef = useRef<User | null>(null);
  userRef.current = user;

  // Boot: restore the session from the refresh cookie.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // getCurrentUser() auto-refreshes the access token on 401.
        const u = await authService.getCurrentUser();
        if (!cancelled) {
          setUser(u);
          workspaceService.listMine().then((ws) => { if (!cancelled) setWorkspaces(ws); }).catch(() => {});
        }
      } catch {
        if (!cancelled) setUser(null);
      } finally {
        if (!cancelled) setInitializing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Refresh failure while logged in → clear auth and leave protected routes.
  useEffect(() => {
    return subscribeSessionExpired(() => {
      if (!userRef.current) return;
      setUser(null);
      setWorkspaces([]);
      void authService.signOut().catch(() => {});
      const end = getSessionEndReason();
      navigate('/sign-in', {
        replace: true,
        state:
          end.reason === 'suspended'
            ? { error: end.message || 'Your account has been suspended. Contact support for help.' }
            : { message: SESSION_EXPIRED_MESSAGE },
      });
    });
  }, [navigate]);

  const signIn = useCallback(async (email: string, password: string, rememberMe: boolean) => {
    const u = await authService.signIn({ email, password, rememberMe });
    setUser(u);
    workspaceService.listMine().then(setWorkspaces).catch(() => {});
  }, []);

  const signUp = useCallback(
    async (
      name: string,
      email: string,
      password: string,
      rememberMe: boolean,
      extras?: { company?: string; teamSize?: string },
    ) => {
      await authService.signUp({
        name,
        email,
        password,
        rememberMe,
        company: extras?.company,
        teamSize: extras?.teamSize,
      });
      // Not signed in yet — the account must verify its email first.
    },
    [],
  );

  const signOut = useCallback(async () => {
    await authService.signOut();
    setUser(null);
    setWorkspaces([]);
  }, []);

  const signOutAll = useCallback(async () => {
    await authService.signOutAll();
    setUser(null);
    setWorkspaces([]);
  }, []);

  const refreshUser = useCallback(async () => {
    try {
      const u = await authService.getCurrentUser();
      setUser(u);
    } catch {
      setUser(null);
    }
  }, []);

  const refreshWorkspaces = useCallback(async () => {
    try {
      const ws = await workspaceService.listMine();
      setWorkspaces(ws);
    } catch {
      /* keep current list */
    }
  }, []);

  const setUserSafe = useCallback((u: User) => {
    setUser(u);
  }, []);

  const resendVerification = useCallback(async () => {
    await authService.resendVerification();
    await refreshUser();
  }, [refreshUser]);

  return (
    <AuthContext.Provider
      value={{
        user,
        token: getAccessToken(),
        initializing,
        workspaces,
        activeWorkspace: workspaces[0] ?? null,
        signIn,
        signUp,
        signOut,
        signOutAll,
        refreshUser,
        refreshWorkspaces,
        setUser: setUserSafe,
        resendVerification,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};

export { setAccessToken, refreshSession };
