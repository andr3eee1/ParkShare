/**
 * Public support contact details. Read from the environment on every call so they
 * can be changed on the server (and restart) without shipping a new app release.
 */

const DEFAULT_SUPPORT_EMAIL = 'support@park-share.ro';

const clean = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

export interface SupportChannels {
  email: string;
  /** Business phone number shown to users, or null to hide phone support. */
  phone: string | null;
  /** Human-readable availability, e.g. "Luni – Vineri, 09:00 – 17:00". */
  hours: string | null;
  /** Public support page (App Store Connect "Support URL"). */
  supportUrl: string;
}

export function getSupportChannels(): SupportChannels {
  const apiBase = (process.env.API_BASE_URL || 'https://park-share.ro/api').replace(/\/+$/, '');
  return {
    email: clean(process.env.SUPPORT_EMAIL) || DEFAULT_SUPPORT_EMAIL,
    phone: clean(process.env.SUPPORT_PHONE),
    hours: clean(process.env.SUPPORT_HOURS) ?? 'Luni – Vineri, 09:00 – 17:00',
    supportUrl: clean(process.env.SUPPORT_URL) || `${apiBase}/support`,
  };
}
