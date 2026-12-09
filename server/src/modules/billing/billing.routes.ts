import { Router, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { AuthRequest } from '../auth/auth.types';
import { requireWorkspace } from '../workspace/workspace.middleware';
import { billingService } from './billing.service';
import { paymentRequestsService } from './payment-requests.service';
import type { PlanKey } from '../../database/models/Plan.model';

const router = Router();

/** Receipt uploads: 5 per hour per workspace. */
const submitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `ws:${(req as AuthRequest).workspaceId ?? 'unknown'}`,
  message: { error: 'Too many payment submissions. Try again later.', code: 'RATE_LIMITED' },
});

/** Send a stored receipt as a download that can never execute in our origin. */
export function sendProof(res: Response, proof: { data: Buffer; mime: string; name: string }): void {
  res.setHeader('Content-Type', proof.mime);
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(proof.name)}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(proof.data);
}

router.get('/plans', requireWorkspace('member'), async (_req: AuthRequest, res) => {
  const plans = await billingService.listPlans();
  res.json({ plans });
});

router.get('/plan', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const data = await billingService.getPlan(req.workspaceId!);
  res.json(data);
});

router.get('/usage', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const data = await billingService.getUsage(req.workspaceId!);
  res.json(data);
});

router.get('/usage/meetings', requireWorkspace('admin'), async (req: AuthRequest, res) => {
  const data = await billingService.getUsageByMeeting(req.workspaceId!);
  res.json({ meetings: data });
});

/** Downgrades only. Paid upgrades go through a verified payment request. */
router.patch('/plan', requireWorkspace('admin'), async (req: AuthRequest, res) => {
  const planKey = (req.body as { planKey?: PlanKey }).planKey ?? 'free';
  const data = await billingService.changePlan(req.workspaceId!, req.workspaceRole!, planKey);
  res.json(data);
});

/** Invoices generated from plan + usage. */
router.get('/invoices', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const data = await billingService.listInvoices(req.workspaceId!);
  res.json(data);
});

router.get('/invoices/:invoiceId', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const data = await billingService.getInvoice(req.workspaceId!, String(req.params.invoiceId));
  res.json(data);
});

// ── Manual payment (receipt upload → super_admin verification) ───────────────

router.get('/payment-requests', requireWorkspace('member'), async (req: AuthRequest, res) => {
  res.json(await paymentRequestsService.listForWorkspace(req.workspaceId!));
});

/** Body: { planKey } or { invoiceId }, plus file: { name, mimeType, dataBase64 }. */
router.post('/payment-requests', requireWorkspace('admin'), submitLimiter, async (req: AuthRequest, res) => {
  const body = (req.body ?? {}) as { planKey?: unknown; invoiceId?: unknown; file?: unknown };
  const request = await paymentRequestsService.submit(
    req.workspaceId!,
    req.user!,
    req.workspaceRole!,
    body,
  );
  res.status(201).json({ request });
});

router.post('/payment-requests/:id/cancel', requireWorkspace('admin'), async (req: AuthRequest, res) => {
  const request = await paymentRequestsService.cancel(
    req.workspaceId!,
    req.workspaceRole!,
    String(req.params.id),
  );
  res.json({ request });
});

router.get('/payment-requests/:id/proof', requireWorkspace('admin'), async (req: AuthRequest, res) => {
  const proof = await paymentRequestsService.loadProof(String(req.params.id), req.workspaceId!);
  sendProof(res, proof);
});

export const billingRouter = router;
