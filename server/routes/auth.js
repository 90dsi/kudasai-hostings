import { Router } from 'express';
import { db, save, getUserByName, getUser } from '../db.js';
import {
  hashPassword, verifyPassword, createSession, destroySession,
  setSessionCookie, clearSessionCookie, sessionPayload, requireUser, requireCsrf,
} from '../auth.js';
import { uid, now, publicUser } from '../util.js';

const router = Router();

const attempts = new Map();
function throttle(key, max = 8, windowMs = 60000) {
  const stamp = now();
  const arr = (attempts.get(key) || []).filter((t) => stamp - t < windowMs);
  arr.push(stamp);
  attempts.set(key, arr);
  return arr.length <= max;
}

function validateCredentials(username, password) {
  if (!/^[A-Za-z0-9_]{3,24}$/.test(username || '')) {
    return 'Username must be 3–24 characters (letters, numbers, underscore).';
  }
  if (!password || String(password).length < 8) return 'Password must be at least 8 characters.';
  if (String(password).length > 200) return 'Password is too long.';
  return null;
}

router.post('/register', (req, res) => {
  const ip = req.ip || 'local';
  if (!throttle(`reg:${ip}`, 6, 300000)) return res.status(429).json({ ok: false, error: 'Too many signups. Try again later.' });
  const username = String(req.body?.username || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  const invalid = validateCredentials(username, password);
  if (invalid) return res.status(400).json({ ok: false, error: invalid });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'That email looks off.' });
  }
  if (getUserByName(username)) return res.status(409).json({ ok: false, error: 'That username is taken.' });
  if (email && db.data.users.some((u) => u.email === email)) {
    return res.status(409).json({ ok: false, error: 'That email is already registered.' });
  }

  const user = {
    id: uid('u_'),
    username,
    email,
    passHash: hashPassword(password),
    role: 'user',
    createdAt: now(),
  };
  db.data.users.push(user);
  save();

  const session = createSession(user.id);
  setSessionCookie(res, session.token);
  res.json({ ok: true, ...sessionPayload({ user: getUser(user.id), session }) });
});

router.post('/login', (req, res) => {
  const ip = req.ip || 'local';
  if (!throttle(`login:${ip}`, 12, 60000)) return res.status(429).json({ ok: false, error: 'Too many attempts. Wait a minute.' });
  const identifier = String(req.body?.identifier || req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!identifier || !password) return res.status(400).json({ ok: false, error: 'Enter your username and password.' });

  const user = getUserByName(identifier) || db.data.users.find((u) => u.email === identifier.toLowerCase());
  if (!user || !verifyPassword(password, user.passHash)) {
    return res.status(401).json({ ok: false, error: 'Wrong username or password.' });
  }

  const session = createSession(user.id);
  setSessionCookie(res, session.token);
  res.json({ ok: true, ...sessionPayload({ user, session }) });
});

router.post('/logout', requireCsrf, (req, res) => {
  if (req.session) destroySession(req.session.token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.post('/password', requireUser, requireCsrf, (req, res) => {
  const current = String(req.body?.current || '');
  const next = String(req.body?.next || '');
  if (!verifyPassword(current, req.user.passHash)) {
    return res.status(401).json({ ok: false, error: 'Current password is wrong.' });
  }
  if (next.length < 8) return res.status(400).json({ ok: false, error: 'New password must be at least 8 characters.' });
  req.user.passHash = hashPassword(next);
  save();
  res.json({ ok: true });
});

export default router;
