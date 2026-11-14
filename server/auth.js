import crypto from 'node:crypto';
import { db, save, getUser } from './db.js';
import { uid, publicUser } from './util.js';
import {
  isAdminUser, PRIMARY_ADMIN_EMAIL, PRIMARY_ADMIN_USERNAME, PRIMARY_ADMIN_PASSWORD,
} from './config.js';

const SESSION_COOKIE = 'kudasai_session';
const SESSION_TTL = 1000 * 60 * 60 * 24 * 7;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const candidate = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(hash, 'hex');
    if (candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

export function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(24).toString('hex');
  db.data.sessions.push({ token, csrf, userId, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL });
  save();
  return { token, csrf };
}

export function destroySession(token) {
  db.data.sessions = db.data.sessions.filter((s) => s.token !== token);
  save();
}

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function attachUser(req, _res, next) {
  req.session = null;
  req.user = null;
  const token = parseCookies(req.headers.cookie || '')[SESSION_COOKIE];
  if (token) {
    const session = db.data.sessions.find((s) => s.token === token);
    if (session && session.expiresAt > Date.now()) {
      const user = getUser(session.userId);
      if (user) {
        req.session = session;
        req.user = user;
      }
    } else if (session) {
      db.data.sessions = db.data.sessions.filter((s) => s !== session);
      save();
    }
  }
  next();
}

export function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}`);
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ ok: false, error: 'Please sign in first.' });
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ ok: false, error: 'Please sign in first.' });
  if (!isAdminUser(req.user)) return res.status(403).json({ ok: false, error: 'This account cannot access the admin panel.' });
  next();
}

export function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.session) return res.status(401).json({ ok: false, error: 'Session expired. Sign in again.' });
  const supplied = req.get('x-csrf-token') || '';
  if (supplied !== req.session.csrf) {
    return res.status(403).json({ ok: false, error: 'Invalid CSRF token. Refresh the page.' });
  }
  next();
}

export function seedAdmin() {
  const existing = db.data.users.find(
    (u) => String(u.email || '').trim().toLowerCase() === PRIMARY_ADMIN_EMAIL,
  );
  if (existing) {
    if (existing.role !== 'admin') {
      existing.role = 'admin';
      save();
    }
    return null;
  }

  const user = {
    id: uid('u_'),
    username: PRIMARY_ADMIN_USERNAME,
    email: PRIMARY_ADMIN_EMAIL,
    passHash: hashPassword(PRIMARY_ADMIN_PASSWORD),
    role: 'admin',
    createdAt: Date.now(),
  };
  db.data.users.push(user);
  db.data.meta.seeded = true;
  save();
  return {
    username: PRIMARY_ADMIN_USERNAME,
    email: PRIMARY_ADMIN_EMAIL,
    password: PRIMARY_ADMIN_PASSWORD,
    generated: false,
  };
}

export function sessionPayload(req) {
  if (!req.user) return { user: null, csrf: null, admin: false };
  const admin = isAdminUser(req.user);
  return {
    user: { ...publicUser(req.user), admin },
    csrf: req.session?.csrf || null,
    admin,
  };
}
