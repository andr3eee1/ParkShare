import axios from 'axios';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_BASE_URL, getApiUrl } from './config';
import { getToken, clearToken } from './tokenStorage';

export class ApiRequestError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    /** Seconds to wait before retrying, set when the server answered 429. */
    public readonly retryAfter?: number
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }

  get isRateLimited() {
    return this.status === 429;
  }
}

/** Seconds from a Retry-After header (delta-seconds or HTTP date), or the body's retryAfter. */
const parseRetryAfter = (header: string | null | undefined, body?: any): number | undefined => {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  const fromBody = Number(body?.retryAfter);
  return Number.isFinite(fromBody) && fromBody > 0 ? Math.ceil(fromBody) : undefined;
};

/** User-facing (Romanian) message for a 429 response. */
export const rateLimitMessage = (retryAfter?: number): string => {
  if (!retryAfter) return 'Prea multe încercări. Te rugăm să încerci din nou mai târziu.';
  if (retryAfter < 60) return `Prea multe încercări. Încearcă din nou în ${retryAfter} secunde.`;
  const minutes = Math.ceil(retryAfter / 60);
  return `Prea multe încercări. Încearcă din nou în ${minutes} ${minutes === 1 ? 'minut' : 'minute'}.`;
};

/** Builds an ApiRequestError from a fetch Response, with a proper message for 429. */
const toApiError = (response: Response, body: any, fallback: string): ApiRequestError => {
  if (response.status === 429) {
    const retryAfter = parseRetryAfter(response.headers.get('Retry-After'), body);
    return new ApiRequestError(rateLimitMessage(retryAfter), 429, retryAfter);
  }
  return new ApiRequestError(fallback, response.status);
};

type UnauthorizedListener = () => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

export const onUnauthorized = (listener: UnauthorizedListener) => {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
};

export const triggerUnauthorized = async () => {
  try {
    await clearToken();
    await AsyncStorage.removeItem('userData');
  } catch {}
  unauthorizedListeners.forEach((listener) => {
    try {
      listener();
    } catch (e) {
      console.error('Error in unauthorized listener:', e);
    }
  });
};

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

apiClient.interceptors.request.use(async (config) => {
  try {
    const token = await getToken();
    if (token && config.headers) {
      config.headers.Authorization = `Bearer ${token}`;
    }
  } catch (error) {
    // Ignore storage errors
  }
  return config;
});

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error.response?.status;
    const url = error.config?.url || '';
    const isPublicAuthRoute =
      url.includes('/auth/login') ||
      url.includes('/auth/register') ||
      url.includes('/auth/reset-password') ||
      url.includes('/auth/verify-email') ||
      url.includes('/auth/forgot-password');

    // Rate limited: replace the server text with a localized message so every
    // screen that shows `err.response.data.error` tells the user how long to wait.
    if (status === 429 && error.response) {
      const retryAfter = parseRetryAfter(error.response.headers?.['retry-after'], error.response.data);
      error.response.data = {
        ...(typeof error.response.data === 'object' && error.response.data ? error.response.data : {}),
        error: rateLimitMessage(retryAfter),
        retryAfter,
      };
      error.message = rateLimitMessage(retryAfter);
    }

    if (status === 401 && !isPublicAuthRoute) {
      console.warn('[Session Expired] 401 Unauthorized received on', url);
      await triggerUnauthorized();
    }
    return Promise.reject(error);
  }
);

export const adminApi = async (token: string, path: string): Promise<any> => {
  const response = await fetch(getApiUrl(path), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) {
    await triggerUnauthorized();
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw toApiError(response, body, body.error || 'Unable to load admin data');
  return body;
};

export const adminPost = async (token: string, path: string, payload: any = {}): Promise<any> => {
  const response = await fetch(getApiUrl(path), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (response.status === 401) {
    await triggerUnauthorized();
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof body.error === 'string' ? body.error : 'Unable to apply admin action';
    throw toApiError(response, body, message);
  }
  return body;
};

export const adminPatch = async (token: string, path: string, payload: any = {}): Promise<any> => {
  const response = await fetch(getApiUrl(path), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (response.status === 401) {
    await triggerUnauthorized();
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof body.error === 'string' ? body.error : (Array.isArray(body.error) ? body.error.map((e: any) => e.message).join(', ') : 'Unable to update record');
    throw toApiError(response, body, message);
  }
  return body;
};

export const adminDelete = async (token: string, path: string): Promise<any> => {
  const response = await fetch(getApiUrl(path), {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  if (response.status === 401) {
    await triggerUnauthorized();
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof body.error === 'string' ? body.error : 'Unable to delete record';
    throw toApiError(response, body, message);
  }
  return body;
};

export type BackendHealth = {
  status?: 'ok' | 'degraded';
  database?: 'connected' | 'unavailable';
  time?: string;
};

export const checkBackendHealth = async (): Promise<BackendHealth> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch(getApiUrl('/health'), { signal: controller.signal });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (body.status === 'degraded') return body;
      throw toApiError(response, body, body.error || 'Backend health check failed');
    }
    return body;
  } finally {
    clearTimeout(timeout);
  }
};
