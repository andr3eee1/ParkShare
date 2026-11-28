import express from 'express';
import { AddressInfo } from 'net';
import { globalLimiter, authLimit, emailSendLimiter, trustProxySetting } from './rateLimit';

/**
 * Self-contained check of the rate limiters: spins up a throwaway Express app on a
 * random port with dummy handlers (no database, no emails sent).
 */
async function run() {
  const app = express();
  app.set('trust proxy', trustProxySetting());
  app.use(express.json());
  app.use(globalLimiter);
  app.post('/auth/login', ...authLimit('login'), (_req, res) => res.status(401).json({ error: 'Invalid credentials' }));
  app.post('/auth/forgot-password', ...authLimit('forgot-password'), emailSendLimiter('forgot-password'), (_req, res) =>
    res.json({ ok: true })
  );
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/ping', (_req, res) => res.json({ ok: true }));

  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const post = (path: string, body: object, ip: string) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify(body),
    });

  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(msg);
    console.log(`  ✓ ${msg}`);
  };

  try {
    console.log('🧪 Rate limit selftest');

    // Login: 10 per 15 min per IP.
    for (let i = 0; i < 10; i++) {
      const r = await post('/auth/login', { email: `u${i}@x.ro`, password: 'x' }, '203.0.113.1');
      if (r.status !== 401) throw new Error(`login attempt ${i + 1} got ${r.status}`);
    }
    let r = await post('/auth/login', { email: 'other@x.ro', password: 'x' }, '203.0.113.1');
    const body: any = await r.json();
    assert(r.status === 429, '11th login from the same IP is rejected with 429');
    assert(Number(r.headers.get('retry-after')) > 0, '429 carries a Retry-After header');
    assert(body.code === 'RATE_LIMITED' && body.retryAfter > 0, '429 body has code RATE_LIMITED and retryAfter');

    // Login: 10 per 15 min per email, even from different IPs.
    for (let i = 0; i < 10; i++) {
      await post('/auth/login', { email: 'Victim@x.ro', password: 'x' }, `198.51.100.${i + 1}`);
    }
    r = await post('/auth/login', { email: 'victim@x.ro', password: 'x' }, '198.51.100.200');
    assert(r.status === 429, '11th login for the same email from a new IP is rejected (case-insensitive)');

    // IPv6: whole /64 shares one counter.
    for (let i = 0; i < 10; i++) {
      await post('/auth/login', { email: `v6-${i}@x.ro`, password: 'x' }, `2001:db8:1:1::${i + 1}`);
    }
    r = await post('/auth/login', { email: 'v6-new@x.ro', password: 'x' }, '2001:db8:1:1:ffff::1');
    assert(r.status === 429, 'IPv6 clients in the same /64 share a counter');
    r = await post('/auth/login', { email: 'v6-other@x.ro', password: 'x' }, '2001:db8:1:2::1');
    assert(r.status === 401, 'a different /64 is not affected');

    // Forgot password: 3 emails per hour per address.
    for (let i = 0; i < 3; i++) {
      const ok = await post('/auth/forgot-password', { email: 'inbox@x.ro' }, `192.0.2.${i + 1}`);
      if (ok.status !== 200) throw new Error(`forgot-password ${i + 1} got ${ok.status}`);
    }
    r = await post('/auth/forgot-password', { email: 'inbox@x.ro' }, '192.0.2.50');
    assert(r.status === 429, '4th reset email to the same address within an hour is rejected');

    // Global: /health is never limited, other routes are.
    for (let i = 0; i < 300; i++) await fetch(base + '/ping', { headers: { 'X-Forwarded-For': '10.9.9.9' } });
    r = await fetch(base + '/ping', { headers: { 'X-Forwarded-For': '10.9.9.9' } });
    assert(r.status === 429, 'request 301 in the global window is rejected');
    r = await fetch(base + '/health', { headers: { 'X-Forwarded-For': '10.9.9.9' } });
    assert(r.status === 200, '/health stays reachable');

    console.log('✅ Rate limit selftest passed');
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error('❌ Rate limit selftest failed:', err.message);
  process.exit(1);
});
