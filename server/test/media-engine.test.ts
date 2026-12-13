import { describe, expect, it } from 'vitest';
import { detectEngineFromBytes, mediaEngine } from '@apos/shared';

describe('mediaEngine — באיזה מנוע נוצר כל טייק', () => {
  it('Nano Banana Pro דרך Higgsfield Unlimited', () => {
    const e = mediaEngine({ provider: 'higgsfield', model: 'Nano Banana Pro 2K', params: { source: 'higgsfield-unlimited' } });
    expect(e).toMatchObject({ short: 'NB Pro', known: true });
    expect(e.label).toBe('Nano Banana Pro (2K) · Higgsfield Unlimited');
  });

  it('nano-banana-pro עם פרטים בסוגריים', () => {
    expect(mediaEngine({ provider: 'manual', model: 'nano-banana-pro (Higgsfield, 2K, Unlimited)' }).label).toBe('Nano Banana Pro (2K) · Higgsfield Unlimited');
  });

  it('ChatGPT', () => {
    const e = mediaEngine({ provider: 'manual', model: 'ChatGPT (עריכה מגרסה 6)' });
    expect(e).toMatchObject({ short: 'GPT', label: 'ChatGPT (עריכה מגרסה 6)', known: true });
  });

  it('תווית כפולה "Nano Banana / ChatGPT": מכריעה חתימת הקובץ, אחר כך ההערה, ואחרת "לא נרשם"', () => {
    const base = { provider: 'manual', model: 'Nano Banana / ChatGPT' };
    expect(mediaEngine({ ...base, params: { detectedEngine: 'gpt' } }).short).toBe('GPT');
    expect(mediaEngine({ ...base, params: { detectedEngine: 'google' } }).short).toBe('NB');
    expect(mediaEngine({ ...base, note: 'NB — כף כמו כפפה (נפסל)' })).toMatchObject({ short: 'NB', known: true });
    expect(mediaEngine({ ...base, note: 'סבב 8.12' })).toMatchObject({ short: 'NB/GPT', known: false });
  });

  it('העלאה ידנית בלי מנוע — לא מנחשים', () => {
    expect(mediaEngine({ provider: 'manual', model: 'הועלה ידנית' })).toMatchObject({ short: '?', known: false });
  });

  it('מודלים אחרים ו-PHOTOEDIT', () => {
    expect(mediaEngine({ provider: 'kie', model: 'Seedream 5 Lite' }).short).toBe('Seedream');
    expect(mediaEngine({ provider: 'higgsfield', model: 'Kling 3.0', params: { source: 'higgsfield-unlimited' } }).label).toBe('Kling 3.0 · Higgsfield Unlimited');
    expect(mediaEngine({ provider: 'manual', model: 'PHOTOEDIT' }).short).toBe('PE');
  });

  it('מנועי הנפשה: Happy Wan נפרד מ-Wan, Seedance ו-Kling', () => {
    expect(mediaEngine({ provider: 'higgsfield', model: 'Happy Wan Prime · 1080p', params: { source: 'higgsfield-credits' } })).toMatchObject({ short: 'Happy Wan', known: true });
    expect(mediaEngine({ provider: 'manual', model: 'happywan' }).short).toBe('Happy Wan');
    expect(mediaEngine({ provider: 'kie', model: 'Wan 2.2' }).short).toBe('Wan');
    expect(mediaEngine({ provider: 'higgsfield', model: 'Seedance 2.0 Pro 1080p' }).short).toBe('Seedance');
    expect(mediaEngine({ provider: 'higgsfield', model: 'Kling 3.0' }).short).toBe('Kling');
    // job_type של ה-CLI של Higgsfield (hf-worker שומר אותו כ-model) — אותה קבוצה כמו השם המוצג
    expect(mediaEngine({ provider: 'higgsfield', model: 'happy_wan_prime' }).short).toBe('Happy Wan');
    expect(mediaEngine({ provider: 'higgsfield', model: 'happy_wan' }).short).toBe('Happy Wan');
    expect(mediaEngine({ provider: 'higgsfield', model: 'happy-wan' }).short).toBe('Happy Wan');
    expect(mediaEngine({ provider: 'higgsfield', model: 'wan3_0' }).short).toBe('Wan');
    expect(mediaEngine({ provider: 'higgsfield', model: 'wan3_0_prime' }).short).toBe('Wan');
    expect(mediaEngine({ provider: 'higgsfield', model: 'wan2_5' }).short).toBe('Wan');
    expect(mediaEngine({ provider: 'higgsfield', model: 'kling3_0_turbo' }).short).toBe('Kling');
    expect(mediaEngine({ provider: 'higgsfield', model: 'seedance_2_0' }).short).toBe('Seedance');
    // מילה שרק מכילה wan לא נספרת כ-Wan
    expect(mediaEngine({ provider: 'manual', model: 'swan2' }).short).not.toBe('Wan');
  });
});

describe('detectEngineFromBytes — חתימת C2PA בקובץ', () => {
  const bytes = (s: string) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...Buffer.from(s, 'latin1'), 0]);
  it('ChatGPT / OpenAI', () => expect(detectEngineFromBytes(bytes('...c2pa...OpenAI...gpt-image...'))).toBe('gpt'));
  it('Google', () => expect(detectEngineFromBytes(bytes('...Made with Google AI...'))).toBe('google'));
  it('בלי חתימה', () => expect(detectEngineFromBytes(bytes('JFIF plain'))).toBeNull());
});

describe('הסטורי בורד מחזיר את המנוע של כל טייק', () => {
  it('העלאה עם תווית "Nano Banana / ChatGPT" וקובץ עם חתימת OpenAI → GPT; טייק עם NB בתווית → NB Pro', async () => {
    const { buildApp } = await import('../src/app.js');
    const { currentStoryboard, listScripts, listShots } = await import('../src/db/repo.js');
    const { drain } = await import('../src/jobs/worker.js');
    const cmd = await import('../src/workflow/commands.js');
    const prod = await import('../src/workflow/production.js');
    const { makeCtx, projectWithBrief, sampleMedia } = await import('./helpers.js');
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const sid = shots[0].id;
    const gpt = Buffer.concat([sampleMedia().png, Buffer.from('caBX c2pa OpenAI gpt-image-1')]);
    prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: sid, data: sampleMedia().png, mime: 'image/png', filename: 'a.png', source: 'higgsfield-unlimited', model: 'Nano Banana Pro 2K' });
    const m2 = prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: sid, data: gpt, mime: 'image/png', filename: 'b.png', model: 'Nano Banana / ChatGPT' });
    expect(m2.params.detectedEngine).toBe('gpt');
    const app = await buildApp(ctx);
    const r = await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` });
    const takes = r.json().frameTakes[sid] as { engine: { short: string; label: string } }[];
    expect(takes.map((t) => t.engine.short)).toEqual(['NB Pro', 'GPT']);
    expect(r.json().frames[sid].engine.short).toBe('GPT');
  });
});

describe('הסטורי בורד מחזיר את כל ההנפשות של כל שוט', () => {
  it('clipTakes: כל הקליפים לפי גרסה עם המנוע; העלאה עם variant=1 לא דוחה את הטייק הקיים', async () => {
    const { buildApp } = await import('../src/app.js');
    const { currentStoryboard, getMedia, listScripts, listShots } = await import('../src/db/repo.js');
    const { drain } = await import('../src/jobs/worker.js');
    const cmd = await import('../src/workflow/commands.js');
    const prod = await import('../src/workflow/production.js');
    const { makeCtx, projectWithBrief } = await import('./helpers.js');
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const sid = shots[0].id;
    const mp4 = Buffer.from('fake mp4 bytes');
    const clip = (model: string, variant = false) =>
      prod.addExternalMedia(ctx, p.id, { kind: 'clip', shotId: sid, data: mp4, mime: 'video/mp4', filename: 'c.mp4', source: 'higgsfield-credits', model, variant });
    const k1 = clip('Kling 3.0');
    clip('Happy Wan Prime · 1080p', true);
    clip('Seedance 2.0 Pro', true);
    const app = await buildApp(ctx);

    // העלאת קובץ עם variant=1 דרך הנתיב
    const boundary = '----apos-test';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="k2.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
      mp4,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await app.inject({
      method: 'POST',
      url: `/api/projects/${p.id}/media/upload?kind=clip&shotId=${sid}&model=${encodeURIComponent('Kling 3.0')}&variant=1&note=${encodeURIComponent('טייק שני')}`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(up.statusCode).toBe(201);
    expect(getMedia(ctx.db, k1.id)!.status).toBe('ready');

    const r = await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` });
    const takes = r.json().clipTakes[sid] as { version: number; status: string; note: string; engine: { short: string } }[];
    expect(takes.map((t) => t.version)).toEqual([1, 2, 3, 4]);
    expect(takes.map((t) => t.engine.short)).toEqual(['Kling', 'Happy Wan', 'Seedance', 'Kling']);
    expect(takes.every((t) => t.status === 'ready')).toBe(true);
    expect(takes[3].note).toBe('טייק שני');
    expect(r.json().clipTakes[shots[1].id]).toBeUndefined();

    // בלי variant — הטייק הקודם מוחלף (ההתנהגות הרגילה לא השתנתה)
    const up2 = await app.inject({
      method: 'POST',
      url: `/api/projects/${p.id}/media/upload?kind=clip&shotId=${sid}&model=Kling`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(up2.statusCode).toBe(201);
    expect(getMedia(ctx.db, up.json().id)!.status).toBe('rejected');
  });

  it('variant=1 לצד קליפ מאושר: הקליפ המאושר נשאר הטייק של השוט ושער ההנפשה לא נפתח מחדש', async () => {
    const { buildApp } = await import('../src/app.js');
    const { currentStoryboard, getMedia, listScripts, listShots } = await import('../src/db/repo.js');
    const { drain } = await import('../src/jobs/worker.js');
    const cmd = await import('../src/workflow/commands.js');
    const prod = await import('../src/workflow/production.js');
    const { makeCtx, projectWithBrief } = await import('./helpers.js');
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const sid = shots[0].id;
    const mp4 = Buffer.from('fake mp4 bytes');
    const k1 = prod.addExternalMedia(ctx, p.id, { kind: 'clip', shotId: sid, data: mp4, mime: 'video/mp4', filename: 'c.mp4', source: 'higgsfield-credits', model: 'Kling 3.0' });
    prod.pickVersion(ctx, k1.id);
    prod.markStageDoneExternally(ctx, p.id, 'animation');
    const gate = () => ctx.db.prepare("SELECT approved_at FROM stage_gates WHERE project_id = ? AND stage = 'animation'").get(p.id) as { approved_at: string | null };
    expect(gate().approved_at).not.toBeNull();
    ctx.advance(60);
    const app = await buildApp(ctx);

    const boundary = '----apos-test';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="old.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
      mp4,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await app.inject({
      method: 'POST',
      url: `/api/projects/${p.id}/media/upload?kind=clip&shotId=${sid}&model=happy_wan_prime&variant=1`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(up.statusCode).toBe(201);
    expect(getMedia(ctx.db, k1.id)!.status).toBe('approved');
    // הקליפ שהעריכה מקבלת לשוט הוא עדיין המאושר, והשלב נשאר מאושר
    expect(prod.latestMedia(ctx, p.id).latest.get(`clip:${sid}`)!.id).toBe(k1.id);
    expect(gate().approved_at).not.toBeNull();

    // הטייק החדש מופיע בין ההנפשות של השוט, ואפשר לבחור בו
    const r = await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` });
    const takes = r.json().clipTakes[sid] as { id: string; engine: { short: string } }[];
    expect(takes.map((t) => t.engine.short)).toEqual(['Kling', 'Happy Wan']);
    ctx.advance(60);
    prod.pickVersion(ctx, up.json().id);
    expect(prod.latestMedia(ctx, p.id).latest.get(`clip:${sid}`)!.id).toBe(up.json().id);
    expect(getMedia(ctx.db, k1.id)!.status).toBe('rejected');
  });
});
