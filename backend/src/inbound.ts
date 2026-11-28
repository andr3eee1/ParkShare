import express, { Router } from 'express';
import { Resend } from 'resend';
import { DEFAULT_FROM_EMAIL } from './email';

/**
 * Incoming email via Resend Receiving.
 *
 * Resend receives mail sent to @park-share.ro (MX record) and calls
 *   POST /webhooks/resend   with an `email.received` event.
 * We verify the signature, fetch the message and forward it to SUPPORT_FORWARD_TO
 * (the team's own inbox) with Reply-To set to the original sender, so hitting
 * "Reply" answers the customer directly.
 *
 * Must be mounted BEFORE express.json(): the signature is checked on the raw body.
 */

const router = Router();

const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** "Jane Doe <jane@x.ro>" -> "jane@x.ro" */
const bareAddress = (value: string): string => (/<([^>]+)>/.exec(value)?.[1] || value).trim().toLowerCase();

const OWN_DOMAIN = (process.env.INBOUND_DOMAIN || 'park-share.ro').toLowerCase();

router.post('/resend', express.raw({ type: '*/*', limit: '1mb' }), async (req, res): Promise<any> => {
  // Reading received emails needs a "Full access" key; a "Sending access" key is refused.
  const apiKey = process.env.RESEND_API_KEY;
  const webhookSecret = process.env.RESEND_WEBHOOK_SECRET;
  const forwardTo = process.env.SUPPORT_FORWARD_TO?.trim();

  if (!apiKey || !webhookSecret || !forwardTo) {
    console.error('[Inbound] RESEND_API_KEY, RESEND_WEBHOOK_SECRET or SUPPORT_FORWARD_TO is not set.');
    return res.status(503).json({ error: 'Inbound email is not configured' });
  }

  const resend = new Resend(apiKey);
  const payload = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';

  let event: any;
  try {
    event = resend.webhooks.verify({
      payload,
      headers: {
        id: String(req.headers['svix-id'] || req.headers['webhook-id'] || ''),
        timestamp: String(req.headers['svix-timestamp'] || req.headers['webhook-timestamp'] || ''),
        signature: String(req.headers['svix-signature'] || req.headers['webhook-signature'] || ''),
      },
      webhookSecret,
    });
  } catch {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  // Acknowledge other event types so Resend does not retry them.
  if (event?.type !== 'email.received') return res.json({ ignored: event?.type ?? 'unknown' });

  const data = event.data;
  const sender = bareAddress(String(data.from || ''));

  // Never forward our own or the forward inbox's mail back to it (mail loops).
  if (sender === bareAddress(forwardTo) || sender.endsWith(`@${OWN_DOMAIN}`)) {
    return res.json({ ignored: 'own address' });
  }

  let stage: 'fetch' | 'send' = 'fetch';
  try {
    const { data: email, error } = await resend.emails.receiving.get(data.email_id);
    if (error || !email) {
      throw new Error(error ? `${error.name}: ${error.message}` : 'Received email not found');
    }
    stage = 'send';

    const replyTo = email.reply_to?.[0] || email.from;
    const recipients = (email.received_for?.length ? email.received_for : email.to).join(', ');
    const attachmentNames = (email.attachments || []).map((a) => a.filename || 'attachment');

    const banner = `
      <div style="font-family: sans-serif; font-size: 13px; color: #334155; background: #EAF9F1; border: 1px solid #D7F8E8; border-radius: 8px; padding: 10px 14px; margin-bottom: 16px;">
        <strong>De la:</strong> ${escapeHtml(email.from)}<br>
        <strong>Către:</strong> ${escapeHtml(recipients)}<br>
        ${attachmentNames.length ? `<strong>Atașamente:</strong> ${escapeHtml(attachmentNames.join(', '))} (vezi în Resend → Emails → Receiving)<br>` : ''}
        <span style="color: #62748E;">Apasă „Reply” pentru a-i răspunde direct clientului.</span>
      </div>`;

    const text =
      `De la: ${email.from}\nCătre: ${recipients}\n` +
      (attachmentNames.length ? `Atașamente: ${attachmentNames.join(', ')}\n` : '') +
      `\n${email.text || ''}`;

    const { error: sendError } = await resend.emails.send(
      {
        // Sent from our verified sending address (FROM_EMAIL), not from support@, so
        // a reply never loops back into the support inbox.
        from: `ParkShare Inbox <${bareAddress(DEFAULT_FROM_EMAIL)}>`,
        to: forwardTo,
        replyTo,
        subject: email.subject || '(fără subiect)',
        html: banner + (email.html || `<pre style="white-space: pre-wrap;">${escapeHtml(email.text || '')}</pre>`),
        text,
      },
      // Resend retries webhooks: forward each received email only once.
      { idempotencyKey: `inbound-forward-${data.email_id}` }
    );
    if (sendError) throw new Error(`${sendError.name}: ${sendError.message}`);

    console.log(`[Inbound] Forwarded email ${data.email_id} from ${sender}`);
    res.json({ forwarded: true });
  } catch (err: any) {
    const detail = String(err?.message || err);
    const hint =
      stage === 'fetch' && /restricted|permission|unauthori[sz]ed|forbidden|401|403/i.test(detail)
        ? 'The Resend API key cannot read received emails. Use a "Full access" key as RESEND_API_KEY.'
        : stage === 'send' && /domain|verify|from/i.test(detail)
          ? 'The FROM_EMAIL domain must be verified in Resend for sending.'
          : undefined;
    console.error(`[Inbound] Forward failed while trying to ${stage === 'fetch' ? 'fetch the received email' : 'send the forward'}: ${detail}`);
    // 500 makes Resend retry later. The reason is shown in Resend > Webhooks > the event's response.
    res.status(500).json({ error: 'Forward failed', stage, detail, ...(hint && { hint }) });
  }
});

export default router;
