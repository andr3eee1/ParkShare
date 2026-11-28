import { Request, RequestHandler } from 'express';
import { rateLimit, ipKeyGenerator, Options } from 'express-rate-limit';
import { AuthRequest } from './middleware';

/**
 * Rate limiting for the API.
 *
 * Counters live in process memory (the default store). That is correct while the
 * backend runs as a single instance. If we ever run more than one instance behind
 * the load balancer, plug a shared store (e.g. `rate-limit-redis` or a Postgres
 * store) into `baseOptions.store`, otherwise every instance counts separately.
 */

const MINUTE = 60 * 1000;
const IPV6_SUBNET = 64; // treat a whole /64 as one client, an IPv6 user usually owns one

/** Normalised IP key: IPv4 as-is, IPv6 collapsed to its /64. */
const ipKey = (req: Request): string => ipKeyGenerator(req.ip || 'unknown', IPV6_SUBNET);

/** Normalised email from the JSON body, or null if absent / not a string. */
const bodyEmail = (req: Request): string | null => {
  const email = req.body?.email;
  return typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
};

const tooManyRequests: Options['handler'] = (req, res, _next, options) => {
  const resetTime = (req as any)[options.requestPropertyName]?.resetTime as Date | undefined;
  const retryAfter = resetTime
    ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
    : Math.ceil(options.windowMs / 1000);

  res.setHeader('Retry-After', String(retryAfter));
  res.status(options.statusCode).json({
    error: 'Too many requests. Please try again later.',
    code: 'RATE_LIMITED',
    retryAfter,
  });
};

const baseOptions: Partial<Options> = {
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: tooManyRequests,
};

/** Global: ~300 requests / 15 min per IP across the whole API. */
export const globalLimiter = rateLimit({
  ...baseOptions,
  windowMs: 15 * MINUTE,
  limit: 300,
  keyGenerator: (req) => ipKey(req),
  skip: (req) => req.path === '/health',
});

/**
 * Auth routes, per IP: ~10 requests / 15 min for each route.
 * `name` keeps each route's counter separate so a few failed logins don't block register.
 */
export const authIpLimiter = (name: string): RequestHandler =>
  rateLimit({
    ...baseOptions,
    windowMs: 15 * MINUTE,
    limit: 10,
    keyGenerator: (req) => `${name}:ip:${ipKey(req)}`,
  });

/**
 * Auth routes, per email: ~10 requests / 15 min for each route.
 * Stops distributed brute force of one account's password or 6-digit code.
 */
export const authEmailLimiter = (name: string): RequestHandler =>
  rateLimit({
    ...baseOptions,
    windowMs: 15 * MINUTE,
    limit: 10,
    keyGenerator: (req) => `${name}:email:${bodyEmail(req)}`,
    // No email in the body: let the route's own validation answer with 400.
    skip: (req) => !bodyEmail(req),
  });

/**
 * Email-sending routes: ~3 emails / hour per recipient.
 * Keyed by the email in the body, or by the logged-in user for authenticated routes.
 * Must run after `requireAuth` on authenticated routes.
 */
export const emailSendLimiter = (name: string): RequestHandler =>
  rateLimit({
    ...baseOptions,
    windowMs: 60 * MINUTE,
    limit: 3,
    keyGenerator: (req) => {
      const userId = (req as AuthRequest).user?.userId;
      return userId ? `${name}:user:${userId}` : `${name}:email:${bodyEmail(req)}`;
    },
    skip: (req) => !(req as AuthRequest).user?.userId && !bodyEmail(req),
  });

/** Per-IP + per-email protection for a public auth route. */
export const authLimit = (name: string): RequestHandler[] => [authIpLimiter(name), authEmailLimiter(name)];

/** Value for `app.set('trust proxy', ...)`: number of proxy hops in front of the app (default 1). */
export const trustProxySetting = (): number | false => {
  const raw = process.env.TRUST_PROXY;
  if (raw === undefined || raw === '') return 1;
  if (raw === 'false' || raw === '0') return false;
  const hops = Number(raw);
  return Number.isInteger(hops) && hops > 0 ? hops : 1;
};
