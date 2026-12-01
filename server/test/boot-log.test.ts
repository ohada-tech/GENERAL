import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { makeCtx } from './helpers.js';

describe('קופסה שחורה', () => {
  it('healthz מחזיר uptime וזיכרון בלי פרטי שגיאה', async () => {
    const app = await buildApp(makeCtx());
    const r = (await app.inject({ method: 'GET', url: '/healthz' })).json();
    expect(r.ok).toBe(true);
    expect(typeof r.up).toBe('number');
    expect(typeof r.rssMb).toBe('number');
    expect(r).not.toHaveProperty('error');
  });
});
