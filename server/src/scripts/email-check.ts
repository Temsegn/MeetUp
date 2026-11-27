/**
 * Email delivery diagnostic.
 *
 *   docker compose exec server node dist/scripts/email-check.js you@example.com
 *
 * 1. Logs in to the SMTP server (no mail sent) and explains any failure.
 * 2. Sends a calendar-invite-shaped test email to the given address.
 * 3. Checks SPF / DMARC DNS records of the sender domain (inbox placement).
 */
import { promises as dns } from 'dns';
import { env } from '../config/env';
import { emailService, verifySmtp, smtpFailureHint } from '../modules/auth/services/email.service';

async function txt(name: string): Promise<string[]> {
  try {
    return (await dns.resolveTxt(name)).map((r) => r.join(''));
  } catch {
    return [];
  }
}

async function main() {
  const to = process.argv[2];
  console.log(`SMTP_HOST=${env.SMTP_HOST ?? '(unset)'} SMTP_PORT=${env.SMTP_PORT ?? 587} SMTP_SECURE=${env.SMTP_SECURE} SMTP_USER=${env.SMTP_USER ?? '(unset)'}`);
  console.log(`EMAIL_FROM=${env.EMAIL_FROM}\n`);

  const login = await verifySmtp();
  if (!login.ok) {
    console.log(`✗ SMTP login failed: ${login.error}\n  → ${login.hint}`);
    process.exit(1);
  }
  console.log('✓ SMTP login OK');

  if (to) {
    try {
      const r = await emailService.send({
        to,
        subject: 'Samtal email test',
        text: 'If you can read this, Samtal can deliver email to this mailbox. Check Spam/Junk if it is not in the inbox.',
        html: '<p>If you can read this, Samtal can deliver email to this mailbox.</p><p>Check <b>Spam/Junk</b> if it is not in the inbox.</p>',
      });
      console.log(`✓ Test email accepted by the SMTP server (messageId ${r.messageId ?? '?'}) → check ${to} (and Spam)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`✗ Send failed: ${msg}\n  → ${smtpFailureHint(msg)}`);
      process.exit(1);
    }
  } else {
    console.log('  (pass an address to also send a test email)');
  }

  const domain = (String(env.EMAIL_FROM).match(/@([^>\s]+)/)?.[1] ?? '').toLowerCase();
  if (domain && !['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com'].includes(domain)) {
    const spf = (await txt(domain)).filter((t) => t.startsWith('v=spf1'));
    const dmarc = (await txt(`_dmarc.${domain}`)).filter((t) => t.startsWith('v=DMARC1'));
    console.log(`\nSender domain ${domain}:`);
    console.log(spf.length ? `✓ SPF: ${spf[0]}` : '✗ No SPF record — Gmail/Outlook will likely junk or reject mail');
    console.log(dmarc.length ? `✓ DMARC: ${dmarc[0]}` : '✗ No DMARC record — add one (e.g. v=DMARC1; p=none)');
    console.log('  DKIM: make sure your mail provider signs mail for this domain.');
  }
  process.exit(0);
}

void main();
