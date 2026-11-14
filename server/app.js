import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachUser } from './auth.js';
import authRoutes from './routes/auth.js';
import botRoutes from './routes/bots.js';
import adminRoutes from './routes/admin.js';
import publicRoutes from './routes/public.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' data: https:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "script-src 'self'",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  );
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.use(attachUser);

app.use('/api/auth', authRoutes);
app.use('/api/bots', botRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api', publicRoutes);

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ ok: false, error: 'Endpoint not found.' });
  next();
});

app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: 0, etag: true }));

app.use((req, res) => {
  if (req.method === 'GET' && req.accepts('html')) {
    return res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'), (err) => {
      if (err) res.status(404).send('404 — not found');
    });
  }
  res.status(404).json({ ok: false, error: 'Not found.' });
});

app.use((err, req, res, _next) => {
  let status = 500;
  let message = err?.message || 'Something went wrong.';
  if (err instanceof multer.MulterError) {
    status = 400;
    if (err.code === 'LIMIT_FILE_SIZE') message = 'A file is larger than 40 MB.';
    else if (err.code === 'LIMIT_FILE_COUNT') message = 'Too many files (max 150).';
    else if (err.code === 'LIMIT_UNEXPECTED_FILE') message = 'Unexpected upload field. Use the "files" field.';
  } else if (err?.type === 'entity.too.large') {
    status = 413;
    message = 'Request body too large.';
  }
  if (status >= 500) console.error('[http]', err);
  if (req.path.startsWith('/api/')) return res.status(status).json({ ok: false, error: message });
  res.status(status).send(message);
});

export default app;
