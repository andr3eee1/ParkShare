import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from './prisma';
import { z } from 'zod';
import multer from 'multer';
import { requireAuth, AuthRequest } from './middleware';
import { authLimit, authIpLimiter, emailSendLimiter } from './rateLimit';
import {
  ALLOWED_AVATAR_MIME,
  InvalidImageError,
  MAX_AVATAR_BYTES,
  deleteAvatar,
  processAvatar,
  storeAvatar,
} from './avatarStorage';
import {
  sendWelcomeEmail,
  sendAccountVerificationEmail,
  sendPasswordResetEmail,
  sendPasswordChangedAlertEmail,
  send2FACodeEmail,
} from './email';

const router = Router();
const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_in_production';

/** Shape of the user object safe to return to the client (includes standing, verification & 2FA). */
const toPublicUser = (user: any) => ({
  id: user.id,
  email: user.email,
  firstName: user.firstName,
  lastName: user.lastName,
  avatarUrl: user.avatarUrl,
  role: user.role,
  walletBalance: user.walletBalance,
  trustScore: user.trustScore,
  hostRating: user.hostRating,
  accountStatus: user.accountStatus,
  suspendedUntil: user.suspendedUntil,
  warningCount: user.warningCount,
  driverReviewsCount: user.driverReviewsCount,
  hostReviewsCount: user.hostReviewsCount,
  completedBookings: user.completedBookings,
  emailVerified: user.emailVerified ?? false,
  twoFactorEnabled: user.twoFactorEnabled ?? false,
});

function generate6DigitCode(): string {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// ==========================================
// REGISTRATION & EMAIL CONFIRMATION
// ==========================================
const RegisterSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  firstName: z.string().min(2),
  lastName: z.string().min(2),
  role: z.enum(['USER', 'PROVIDER']).optional()
});

router.post('/register', authIpLimiter('register'), async (req, res): Promise<any> => {
  try {
    const data = RegisterSchema.parse(req.body);
    
    const existing = await prisma.user.findUnique({ where: { email: data.email } });
    if (existing) {
      return res.status(400).json({ error: 'User already exists' });
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(data.password, salt);

    const verificationCode = generate6DigitCode();
    const verificationExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    const user = await prisma.user.create({
      data: {
        email: data.email,
        passwordHash,
        firstName: data.firstName,
        lastName: data.lastName,
        role: data.role || 'USER',
        emailVerified: false,
        verificationCode,
        verificationExpires,
      }
    });

    const token = jwt.sign(
      { userId: user.id, role: user.role, walletBalance: user.walletBalance },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    // Send account confirmation email with 6-digit code via Resend
    sendAccountVerificationEmail({
      email: user.email,
      firstName: user.firstName,
      code: verificationCode,
    }).catch(err => {
      console.error('[Account Verification Email Error]:', err);
    });

    res.status(201).json({
      message: 'User registered. Please check your email for the confirmation code.',
      token,
      user: toPublicUser(user),
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Register error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const VerifyEmailSchema = z.object({
  email: z.string().email(),
  code: z.string().length(6),
});

router.post('/verify-email', ...authLimit('verify-email'), async (req, res): Promise<any> => {
  try {
    const { email, code } = VerifyEmailSchema.parse(req.body);

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      return res.status(400).json({ error: 'Invalid verification code or email' });
    }

    if (user.emailVerified) {
      return res.json({ message: 'Email is already verified', emailVerified: true });
    }

    if (!user.verificationCode || !user.verificationExpires) {
      return res.status(400).json({ error: 'No verification code requested or already expired' });
    }

    if (user.verificationCode !== code || user.verificationExpires < new Date()) {
      return res.status(400).json({ error: 'Verification code is invalid or has expired' });
    }

    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: {
        emailVerified: true,
        verificationCode: null,
        verificationExpires: null,
      }
    });

    // Send welcome email after successful confirmation
    sendWelcomeEmail({
      email: updatedUser.email,
      firstName: updatedUser.firstName,
    }).catch(err => console.error('[Welcome Email Error]:', err));

    res.json({
      message: 'Email successfully verified! Welcome to ParkShare.',
      emailVerified: true,
      user: toPublicUser(updatedUser),
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Verify email error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const ResendVerificationSchema = z.object({
  email: z.string().email(),
});

router.post('/resend-verification', ...authLimit('resend-verification'), emailSendLimiter('resend-verification'), async (req, res): Promise<any> => {
  try {
    const { email } = ResendVerificationSchema.parse(req.body);

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      return res.json({ message: 'If an account exists, a new verification code has been sent.' });
    }

    if (user.emailVerified) {
      return res.json({ message: 'Email is already verified.', emailVerified: true });
    }

    const verificationCode = generate6DigitCode();
    const verificationExpires = new Date(Date.now() + 15 * 60 * 1000);

    await prisma.user.update({
      where: { id: user.id },
      data: { verificationCode, verificationExpires },
    });

    sendAccountVerificationEmail({
      email: user.email,
      firstName: user.firstName,
      code: verificationCode,
    }).catch(err => console.error('[Resend Verification Error]:', err));

    res.json({ message: 'A new verification code has been sent to your email.' });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Resend verification error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// LOGIN & 2FA AUTHENTICATION
// ==========================================
const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
});

router.post('/login', ...authLimit('login'), async (req, res): Promise<any> => {
  try {
    const data = LoginSchema.parse(req.body);
    
    const user = await prisma.user.findUnique({ where: { email: data.email } });
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const valid = await bcrypt.compare(data.password, user.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Check if user has Two-Factor Authentication (2FA) enabled
    if (user.twoFactorEnabled) {
      const twoFactorCode = generate6DigitCode();
      const twoFactorExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

      await prisma.user.update({
        where: { id: user.id },
        data: { twoFactorCode, twoFactorExpires },
      });

      send2FACodeEmail({
        email: user.email,
        firstName: user.firstName,
        code: twoFactorCode,
      }).catch(err => console.error('[2FA Email Error]:', err));

      return res.json({
        require2FA: true,
        email: user.email,
        message: 'A 2FA authentication code has been sent to your email address.',
      });
    }

    const token = jwt.sign(
      { userId: user.id, role: user.role, walletBalance: user.walletBalance },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({
      message: 'Login successful',
      token,
      user: toPublicUser(user),
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const Login2FASchema = z.object({
  email: z.string().email(),
  code: z.string().length(6),
});

router.post('/login-2fa', ...authLimit('login-2fa'), async (req, res): Promise<any> => {
  try {
    const { email, code } = Login2FASchema.parse(req.body);

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.twoFactorCode || !user.twoFactorExpires) {
      return res.status(400).json({ error: 'Invalid or expired 2FA code' });
    }

    if (user.twoFactorCode !== code || user.twoFactorExpires < new Date()) {
      return res.status(400).json({ error: 'Invalid or expired 2FA code' });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { twoFactorCode: null, twoFactorExpires: null },
    });

    const token = jwt.sign(
      { userId: user.id, role: user.role, walletBalance: user.walletBalance },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({
      message: '2FA authentication successful',
      token,
      user: toPublicUser(user),
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Login 2FA error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// PASSWORD RESETS
// ==========================================
const ForgotPasswordSchema = z.object({
  email: z.string().email(),
});

router.post('/forgot-password', ...authLimit('forgot-password'), emailSendLimiter('forgot-password'), async (req, res): Promise<any> => {
  try {
    const { email } = ForgotPasswordSchema.parse(req.body);

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      // Return positive message regardless to prevent email enumeration
      return res.json({ message: 'If this email is registered, a password reset PIN has been sent.' });
    }

    const resetPasswordCode = generate6DigitCode();
    const resetPasswordExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    await prisma.user.update({
      where: { id: user.id },
      data: { resetPasswordCode, resetPasswordExpires },
    });

    sendPasswordResetEmail({
      email: user.email,
      firstName: user.firstName,
      code: resetPasswordCode,
    }).catch(err => console.error('[Password Reset Email Error]:', err));

    res.json({ message: 'If this email is registered, a password reset PIN has been sent.' });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const ResetPasswordSchema = z.object({
  email: z.string().email(),
  code: z.string().length(6),
  newPassword: z.string().min(6),
});

router.post('/reset-password', ...authLimit('reset-password'), async (req, res): Promise<any> => {
  try {
    const { email, code, newPassword } = ResetPasswordSchema.parse(req.body);

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.resetPasswordCode || !user.resetPasswordExpires) {
      return res.status(400).json({ error: 'Invalid or expired password reset PIN' });
    }

    if (user.resetPasswordCode !== code || user.resetPasswordExpires < new Date()) {
      return res.status(400).json({ error: 'Invalid or expired password reset PIN' });
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(newPassword, salt);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        resetPasswordCode: null,
        resetPasswordExpires: null,
      },
    });

    sendPasswordChangedAlertEmail({
      email: user.email,
      firstName: user.firstName,
    }).catch(err => console.error('[Password Changed Alert Error]:', err));

    res.json({ message: 'Password has been reset successfully. You can now log in.' });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(6, 'New password must be at least 6 characters'),
});

router.post('/change-password', requireAuth, authIpLimiter('change-password'), async (req: AuthRequest, res: any): Promise<any> => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { currentPassword, newPassword } = ChangePasswordSchema.parse(req.body);

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) {
      return res.status(400).json({ error: 'Parola curentă este incorectă' });
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(newPassword, salt);

    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash },
    });

    sendPasswordChangedAlertEmail({
      email: user.email,
      firstName: user.firstName,
    }).catch(err => console.error('[Password Changed Alert Error]:', err));

    res.json({ message: 'Parola a fost actualizată cu succes!' });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// 2FA PROFILE SETTINGS (Enable / Disable)
// ==========================================
router.post('/2fa/request-enable', requireAuth, emailSendLimiter('2fa-request-enable'), async (req: AuthRequest, res: any): Promise<any> => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (user.twoFactorEnabled) {
      return res.status(400).json({ error: 'Two-Factor Authentication is already enabled' });
    }

    const code = generate6DigitCode();
    const expiry = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.user.update({
      where: { id: userId },
      data: { twoFactorCode: code, twoFactorExpires: expiry },
    });

    send2FACodeEmail({
      email: user.email,
      firstName: user.firstName,
      code,
    }).catch(err => console.error('[2FA Enable Request Error]:', err));

    res.json({ message: 'Verification code sent to your email to confirm 2FA enablement.' });
  } catch (error) {
    console.error('2FA request enable error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const Confirm2FASchema = z.object({
  code: z.string().length(6),
});

router.post('/2fa/confirm-enable', requireAuth, authIpLimiter('2fa-confirm-enable'), async (req: AuthRequest, res: any): Promise<any> => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { code } = Confirm2FASchema.parse(req.body);

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.twoFactorCode || !user.twoFactorExpires) {
      return res.status(400).json({ error: 'No 2FA setup request found or expired' });
    }

    if (user.twoFactorCode !== code || user.twoFactorExpires < new Date()) {
      return res.status(400).json({ error: 'Invalid or expired code' });
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: true,
        twoFactorCode: null,
        twoFactorExpires: null,
      },
    });

    res.json({
      message: 'Two-Factor Authentication enabled successfully!',
      twoFactorEnabled: true,
      user: toPublicUser(updated),
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues });
    console.error('2FA confirm enable error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const Disable2FASchema = z.object({
  password: z.string(),
});

router.post('/2fa/disable', requireAuth, authIpLimiter('2fa-disable'), async (req: AuthRequest, res: any): Promise<any> => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { password } = Disable2FASchema.parse(req.body);

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Incorrect password' });
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: false,
        twoFactorCode: null,
        twoFactorExpires: null,
      },
    });

    res.json({
      message: 'Two-Factor Authentication disabled successfully.',
      twoFactorEnabled: false,
      user: toPublicUser(updated),
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues });
    console.error('2FA disable error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==========================================
// PROFILE & AVATAR
// ==========================================
const UpdateProfileSchema = z.object({
  firstName: z.string().min(2).optional(),
  lastName: z.string().min(2).optional(),
  // The avatar is set only through /upload-avatar. Here it can only be removed
  // ('' or null). Other values are ignored so older app versions keep working.
  avatarUrl: z.string().nullable().optional(),
});

router.put('/profile', requireAuth, async (req: AuthRequest, res: any): Promise<any> => {
  try {
    const userId = (req as AuthRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const data = UpdateProfileSchema.parse(req.body);
    const removeAvatar = data.avatarUrl === '' || data.avatarUrl === null;

    const currentUser = removeAvatar ? await prisma.user.findUnique({ where: { id: userId } }) : null;

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(data.firstName && { firstName: data.firstName }),
        ...(data.lastName && { lastName: data.lastName }),
        ...(removeAvatar && { avatarUrl: null }),
      }
    });

    if (removeAvatar && currentUser?.avatarUrl) {
      await deleteAvatar(currentUser.avatarUrl, userId);
    }

    res.json({
      message: 'Profile updated successfully',
      user: toPublicUser(updatedUser),
    });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.issues });
    }
    console.error('Update profile error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Avatar uploads are kept in memory (max 5 MB), validated and re-encoded by
// avatarStorage before anything is written; see avatarStorage.ts.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AVATAR_BYTES, files: 1, fields: 5, parts: 6 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_AVATAR_MIME.has(file.mimetype)) {
      return cb(new InvalidImageError('Only JPEG, PNG and WebP images are allowed.'));
    }
    cb(null, true);
  },
});

const avatarUpload = (req: AuthRequest, res: any, next: any) => {
  upload.single('avatar')(req, res, (err: any) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'Image is too large. The maximum size is 5 MB.' });
      }
      return res.status(400).json({ error: 'Invalid upload. Send a single image in the "avatar" field.' });
    }
    if (err instanceof InvalidImageError) return res.status(400).json({ error: err.message });
    next(err);
  });
};

router.post('/upload-avatar', requireAuth, authIpLimiter('upload-avatar'), avatarUpload, async (req: AuthRequest, res: any): Promise<any> => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    // Validate (magic bytes) and re-encode before touching the database.
    const webp = await processAvatar(req.file.buffer);

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const url = await storeAvatar(webp);

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { avatarUrl: url },
    });

    // Remove the previous avatar only after the new one is saved.
    await deleteAvatar(user.avatarUrl, userId);

    res.json({ url, user: toPublicUser(updatedUser) });
  } catch (error) {
    if (error instanceof InvalidImageError) return res.status(400).json({ error: error.message });
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Internal server error during upload' });
  }
});

router.get('/me', requireAuth, async (req: AuthRequest, res: any): Promise<any> => {
  try {
    const userId = (req as AuthRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      user: toPublicUser(user),
    });
  } catch (error: any) {
    console.error('Get profile error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/refresh', requireAuth, async (req: AuthRequest, res: any): Promise<any> => {
  try {
    const userId = (req as AuthRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const token = jwt.sign(
      { userId: user.id, role: user.role, walletBalance: user.walletBalance },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({
      token,
      user: toPublicUser(user),
    });
  } catch (error: any) {
    console.error('Refresh token error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
