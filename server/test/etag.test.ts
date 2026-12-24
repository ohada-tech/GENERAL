import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { makeCtx, projectWithBrief } from './helpers.js';

it('GET /api בלי שינוי חוזר כ-304, ואחרי שינוי חוזר התוכן החדש', async () => {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  const app = await buildApp(ctx);
  const get = (tag?: string) => app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: tag ? { 'if-none-match': tag } : {} });
  const a = await get();
  expect(a.statusCode).toBe(200);
  const tag = String(a.headers.etag);
  const b = await get(tag);
  expect(b.statusCode).toBe(304);
  expect(b.body).toBe('');
  await app.inject({ method: 'PATCH', url: `/api/projects/${p.id}`, payload: { name: 'שם חדש' } });
  const c = await get(tag);
  expect(c.statusCode).toBe(200);
  expect(c.json().project.name).toBe('שם חדש');
});
