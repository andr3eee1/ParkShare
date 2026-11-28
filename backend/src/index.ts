import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import authRouter from './auth';
import passesRouter from './passes';
import walletRouter from './wallet';
import spotsRouter from './spots';
import bookingsRouter from './bookings';
import adminRouter from './admin';
import reviewsRouter from './reviews';
import moderationRouter from './moderation';
import { prisma } from './prisma';
import { globalLimiter, trustProxySetting } from './rateLimit';

import vehiclesRouter from './vehicles';
import supportRouter from './support';
import inboundRouter from './inbound';

dotenv.config();

const app = express();
const port = process.env.PORT || 8745;

// Behind the reverse proxy: trust its X-Forwarded-For so req.ip is the real client IP.
app.set('trust proxy', trustProxySetting());

app.use(cors());
// Resend webhooks need the raw body for signature checks: mount before express.json().
app.use('/webhooks', inboundRouter);
app.use(express.json());
// User uploads: serve images only, never as a document that could run script.
const UPLOAD_IMAGE_EXT = /\.(webp|png|jpe?g)$/i;
app.use('/uploads', (req, res, next) => {
  if (!UPLOAD_IMAGE_EXT.test(req.path)) return res.status(404).end();
  next();
}, express.static('uploads', {
  dotfiles: 'deny',
  index: false,
  redirect: false,
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  },
}));
app.use('/assets', express.static('assets'));

app.use(globalLimiter);

app.use('/auth', authRouter);
app.use('/passes', passesRouter);
app.use('/wallet', walletRouter);
app.use('/spots', spotsRouter);
app.use('/bookings', bookingsRouter);
app.use('/vehicles', vehiclesRouter);
app.use('/admin', adminRouter);
app.use('/reviews', reviewsRouter);
app.use('/moderation', moderationRouter);
app.use('/support', supportRouter);

app.get('/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', database: 'connected', time: new Date().toISOString() });
  } catch (error) {
    console.error('Health check database error:', error);
    res.status(503).json({ status: 'degraded', database: 'unavailable', time: new Date().toISOString() });
  }
});

app.listen(port, () => {
  console.log(`Backend running on http://localhost:${port}`);
});
