import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import { registerRoutes } from './api/routes.js';
import { registerServerOnlyRoutes } from './api/server-routes.js';
import { registerPhotoeditRoutes } from './api/photoedit-routes.js';
import { REPO_ROOT } from './config.js';
import { GateError, type Ctx } from './context.js';
import { registerAuth } from './auth.js';
import { tidyAttention } from './services/attention.js';

/** מה-boot-log שה-index כותב: כמה הפעלות ב-24 שעות, האחרונות, והקריסה האחרונה */
function bootInfo(dataDir: string) {
  try {
    const b = JSON.parse(readFileSync(join(dataDir, 'boot-log.json'), 'utf8')) as { boots: string[]; crashes: Array<{ at: string; error: string }> };
    const day = Date.now() - 86_400_000;
    return { boots24h: b.boots.filter((t) => Date.parse(t) > day).length, lastBoots: b.boots.slice(-5), lastCrash: b.crashes.at(-1) ?? null };
  } catch {
    return null;
  }
}

export async function buildApp(ctx: Ctx, opts: { logger?: boolean; serveWeb?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 5 * 1024 * 1024 });
  await app.register(multipart, { limits: { fileSize: 500 * 1024 * 1024, files: 10 } });
  // גוף JSON ריק בפעולות POST (למשל "אשר") מתפרש כאובייקט ריק
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = String(body ?? '').trim();
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(Object.assign(new Error('JSON לא תקין'), { statusCode: 400 }), undefined);
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'נתונים לא תקינים',
        details: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    if (err instanceof GateError) return reply.code(err.statusCode).send({ ...err.data, error: err.message });
    const e = err as { statusCode?: number; message?: string };
    const status = e.statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    return reply.code(status).send({ error: status >= 500 ? `שגיאת שרת: ${e.message}` : e.message });
  });

  // בדיקת חיים לשרת הענן (ללא נתונים, ללא התחברות)
  // uptime ו-rss: לזהות קריסות/הפעלות חוזרות וזיכרון שנגמר בלי גישה ללוגים
  app.get('/healthz', async () => ({ ok: true, up: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576), heapMb: Math.round(process.memoryUsage().heapUsed / 1048576), boots24h: bootInfo(ctx.config.dataDir)?.boots24h ?? null, lastCrashAt: bootInfo(ctx.config.dataDir)?.lastCrash?.at ?? null }));
  // הפירוט המלא (כולל טקסט השגיאה) רק אחרי התחברות
  app.get('/api/admin/boot', async () => bootInfo(ctx.config.dataDir));
  registerAuth(app, ctx.config);
  await registerRoutes(app, ctx);
  registerServerOnlyRoutes(app, ctx);
  registerPhotoeditRoutes(app, ctx);
  // "מחכה לך" נקי מכפולים ומפרויקטים שנמסרו כבר מהרגע שהשרת עולה
  try {
    tidyAttention(ctx);
  } catch (e) {
    console.warn('[attention]', (e as Error).message);
  }

  const webDist = path.join(REPO_ROOT, 'web', 'dist');
  if (opts.serveWeb && fs.existsSync(webDist)) {
    // wildcard (ברירת מחדל) — קבצים חדשים אחרי build מוגשים בלי להפעיל את השרת מחדש
    await app.register(fastifyStatic, { root: webDist });
    // SPA fallback: נתיבי אפליקציה מקבלים index.html; API וקבצים חסרים מקבלים 404 אמיתי
    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split('?')[0];
      if (pathname.startsWith('/api/') || /\.[a-z0-9]+$/i.test(pathname)) {
        return reply.code(404).send({ error: 'לא נמצא' });
      }
      return reply.sendFile('index.html');
    });
  }
  return app;
}
