import crypto from 'crypto';
import { cookies, headers } from 'next/headers';
import {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  signSessionToken,
  type SessionTokenUser,
} from '@/lib/authSession';

export function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(plain: string, storedHash: string): boolean {
  if (!plain || !storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;

  try {
    const derived = crypto.scryptSync(plain, salt, 64);
    const keyBuf = Buffer.from(keyHex, 'hex');
    if (derived.length !== keyBuf.length) return false;
    return crypto.timingSafeEqual(derived, keyBuf);
  } catch {
    return false;
  }
}

export async function setSessionCookieForUser(user: SessionTokenUser): Promise<void> {
  const token = await signSessionToken(user);
  const reqHeaders = headers();
  const forwardedProto = reqHeaders.get('x-forwarded-proto') || '';
  const origin = reqHeaders.get('origin') || '';
  const isHttps =
    process.env.NODE_ENV === 'production' ||
    forwardedProto.includes('https') ||
    origin.startsWith('https://');

  cookies().set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
    secure: isHttps,
  });
}
