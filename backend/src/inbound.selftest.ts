import express from 'express';
import { AddressInfo } from 'net';
import { createHmac, randomBytes } from 'crypto';

/**
 * Inbound email webhook selftest. Uses a local mock of the Resend API
 * (RESEND_BASE_URL) so no real email is fetched or sent.
 */
async function run() {
  const secretBytes = randomBytes(24);
  const webhookSecret = `whsec_${secretBytes.toString('base64')}`;

  // ---- mock Resend API ----
  const sent: { body: any; idempotencyKey?: string }[] = [];
  const mock = express();
  mock.use(express.json());
  mock.get('/emails/receiving/:id', (req, res) =>
    req.params.id === 'em_restricted'
      ? res.status(401).json({ statusCode: 401, name: 'restricted_api_key', message: 'This API key is restricted to only send emails' })
      : res.json({
      object: 'email',
      id: req.params.id,
      from: 'Ion Pop <ion@example.com>',
      to: ['support@park-share.ro'],
      received_for: ['support@park-share.ro'],
      reply_to: null,
      subject: 'Nu pot rezerva',
      html: '<p>Salut, am o problemă.</p>',
      text: 'Salut, am o problemă.',
      attachments: [{ id: 'a1', filename: 'screenshot.png', size: 10, content_type: 'image/png', content_id: null, content_disposition: 'attachment' }],
      created_at: new Date().toISOString(),
      bcc: null,
      cc: null,
      headers: null,
      message_id: '<m1@example.com>',
    })
  );
  mock.post('/emails', (req, res) => {
    sent.push({ body: req.body, idempotencyKey: req.header('Idempotency-Key') });
    res.json({ id: `sent-${sent.length}` });
  });
  const mockServer = mock.listen(0);
  const mockPort = (mockServer.address() as AddressInfo).port;

  process.env.RESEND_BASE_URL = `http://127.0.0.1:${mockPort}`;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.RESEND_WEBHOOK_SECRET = webhookSecret;
  process.env.SUPPORT_FORWARD_TO = 'team@example.org';

  // Import after env is set.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const inboundRouter: express.Router = require('./inbound').default;
  const app = express();
  app.use('/webhooks', inboundRouter);
  app.use(express.json());
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const sign = (body: string) => {
    const id = `msg_${randomBytes(6).toString('hex')}`;
    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = createHmac('sha256', secretBytes).update(`${id}.${ts}.${body}`).digest('base64');
    return { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` };
  };
  const post = (event: object, headers?: Record<string, string>) => {
    const body = JSON.stringify(event);
    return fetch(`${base}/webhooks/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(headers ?? sign(body)) },
      body,
    });
  };
  const received = (from: string, emailId = 'em_123') => ({
    type: 'email.received',
    created_at: new Date().toISOString(),
    data: { email_id: emailId, from, to: ['support@park-share.ro'], received_for: ['support@park-share.ro'], subject: 'x', attachments: [] },
  });
  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(msg);
    console.log(`  ✓ ${msg}`);
  };

  try {
    console.log('🧪 Inbound email selftest');

    let r = await post(received('ion@example.com'), { 'svix-id': 'x', 'svix-timestamp': '1', 'svix-signature': 'v1,bad' });
    assert(r.status === 401 && sent.length === 0, 'bad signature is rejected and nothing is sent');

    r = await post({ type: 'email.delivered', created_at: '', data: {} });
    assert(r.status === 200 && sent.length === 0, 'other event types are acknowledged and ignored');

    r = await post(received('noreply@park-share.ro'));
    assert(r.status === 200 && sent.length === 0, 'mail from our own domain is not forwarded (no loops)');

    r = await post(received('Team <team@example.org>'));
    assert(r.status === 200 && sent.length === 0, 'mail from the forward inbox itself is not forwarded');

    r = await post(received('Ion Pop <ion@example.com>'));
    assert(r.status === 200 && sent.length === 1, 'a customer email is forwarded once');
    const fwd = sent[0].body;
    assert(fwd.to === 'team@example.org' || (Array.isArray(fwd.to) && fwd.to[0] === 'team@example.org'), 'forwarded to SUPPORT_FORWARD_TO');
    assert(fwd.reply_to === 'Ion Pop <ion@example.com>' || fwd.replyTo === 'Ion Pop <ion@example.com>', 'Reply-To is the customer');
    assert(fwd.from === 'ParkShare Inbox <noreply@park-share.ro>', 'sent from the noreply sending address');
    assert(fwd.subject === 'Nu pot rezerva', 'original subject kept');
    assert(fwd.html.includes('screenshot.png') && fwd.html.includes('am o problemă'), 'body and attachment names included');
    assert(sent[0].idempotencyKey === 'inbound-forward-em_123', 'idempotency key prevents double forwards on retries');

    r = await post(received('ion@example.com', 'em_restricted'));
    const failure: any = await r.json();
    assert(r.status === 500 && sent.length === 1, 'a fetch failure returns 500 so Resend retries');
    assert(failure.stage === 'fetch' && /restricted/.test(failure.detail) && /Full access/.test(failure.hint), 'the error names the stage, the Resend reason and the fix');

    console.log('✅ Inbound email selftest passed');
  } finally {
    server.close();
    mockServer.close();
  }
}

run().catch((err) => {
  console.error('❌ Inbound email selftest failed:', err.message);
  process.exit(1);
});
