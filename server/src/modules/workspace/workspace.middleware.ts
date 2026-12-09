import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import { authenticate } from '../auth/middleware/authenticate.middleware';
import { AuthRequest } from '../auth/auth.types';
import { workspaceRepository } from './workspace.repository';
import { ensureWorkspaceForUser } from './org.bootstrap';
import type { WorkspaceRole } from './workspace.types';
import { hasMinRole, normalizeWorkspaceRole } from './workspace.types';

export function requireWorkspace(minRole: WorkspaceRole = 'member') {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    void authenticate(req, res, () => {
      void (async () => {
        try {
          if (!req.user) return;
          const header = req.header('x-workspace-id')?.trim();
          if (header && !Types.ObjectId.isValid(header)) {
            res.status(400).json({ error: 'Invalid workspace id.', code: 'INVALID_WORKSPACE_ID' });
            return;
          }
          let workspaceId = header || undefined;
          if (!workspaceId) {
            const memberships = await workspaceRepository.listForUser(req.user.id);
            workspaceId = memberships[0]?.workspaceId;
          }

          if (!workspaceId) {
            const created = await ensureWorkspaceForUser(req.user);
            workspaceId = created.workspaceId;
          }

          const member = await workspaceRepository.findMember(workspaceId, req.user.id);
          if (!member) {
            res.status(403).json({ error: 'Not a member of this workspace.', code: 'NOT_WORKSPACE_MEMBER' });
            return;
          }
          // Legacy owner rows must count as admin or the meetings list hides the workspace.
          const role = normalizeWorkspaceRole(member.role);
          if (!hasMinRole(role, minRole)) {
            res.status(403).json({ error: 'Insufficient role.', code: 'FORBIDDEN' });
            return;
          }

          req.workspaceId = workspaceId;
          req.workspaceRole = role;
        } catch (err) {
          // A DB failure must become a 500, not a hung request.
          next(err);
          return;
        }
        next();
      })();
    });
  };
}
