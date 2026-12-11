import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { attentionTopic, closeDecidedQaAlerts, needsOwner, tidyAttention } from '../src/services/attention.js';
import { isGarbled } from '../src/services/text-guard.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

const open = (ctx: ReturnType<typeof makeCtx>) =>
  ctx.db.prepare("SELECT body FROM notifications WHERE dedupe_key LIKE 'attention:%' AND read_at IS NULL ORDER BY created_at").all() as Array<{ body: string }>;

describe('"מחכה לך" stays clean', () => {
  it('topic is the short prefix before a colon', () => {
    expect(attentionTopic('כונן C: נשארו רק 6 GB פנויים')).toBe('כונן c');
    expect(attentionTopic('Fireberry: להתחבר מחדש')).toBe('fireberry');
    expect(attentionTopic('לבחור טייק קריינות רגוע')).toBeNull();
    expect(attentionTopic('משפט ארוך מאוד שיש בו נקודתיים רק הרבה אחרי ההתחלה: כאן')).toBeNull();
  });

  it('disk-space alerts share one topic whatever the wording; a disconnected drive does not', () => {
    expect(attentionTopic('תפנה מקום בכונן C (נשארו כ-170MB) לפני שממשיכים את בניית הטייס האוטומטי: סגירת Chrome')).toBe('כונן c');
    expect(attentionTopic('כונן C מלא ורוב הקליפים לא מתנגנים בדשבורד: תפנה כמה GB')).toBe('כונן c');
    expect(attentionTopic('כונן C כמעט מלא (נשארו 3MB), צריך לפנות מקום כדי להמשיך')).toBe('כונן c');
    expect(attentionTopic('לחבר את כונן D (תיקיית KAMI) ולאשר הרצת פיילוט')).toBeNull();
    const ctx = makeCtx();
    needsOwner(ctx, { text: 'כונן C כמעט מלא (נשארו 3MB), צריך לפנות מקום כדי להמשיך' });
    ctx.advance(60);
    needsOwner(ctx, { text: 'לחבר את כונן D (תיקיית KAMI) ולאשר הרצת פיילוט' });
    ctx.advance(60);
    needsOwner(ctx, { text: 'כונן C: גם אחרי ניקוי אוטומטי נשארו רק 0.1 GB פנויים.' });
    expect(open(ctx).map((r) => r.body)).toEqual(['לחבר את כונן D (תיקיית KAMI) ולאשר הרצת פיילוט', 'כונן C: גם אחרי ניקוי אוטומטי נשארו רק 0.1 GB פנויים.']);
  });

  it('a new project-less alert on the same topic replaces the older one; other topics stay', () => {
    const ctx = makeCtx();
    needsOwner(ctx, { text: 'כונן C: נשארו רק 10 GB פנויים' });
    ctx.advance(60);
    needsOwner(ctx, { text: 'לבחור טייק קריינות לסרטון HERO' });
    ctx.advance(60);
    needsOwner(ctx, { text: 'כונן C: נשארו רק 6 GB פנויים' });
    expect(open(ctx).map((r) => r.body)).toEqual(['לבחור טייק קריינות לסרטון HERO', 'כונן C: נשארו רק 6 GB פנויים']);
  });

  it('startup tidy closes old duplicates and alerts of delivered projects, without deleting', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    const ins = ctx.db.prepare(
      "INSERT INTO notifications (id, project_id, kind, title, body, link, dedupe_key, created_at) VALUES (?, ?, 'approval_needed', '⏳ Claude מחכה לך', ?, '/', ?, ?)",
    );
    ins.run('a1', null, 'כונן C: 10 GB', 'attention:1', '2026-11-20T08:00:00.000Z');
    ins.run('a2', null, 'כונן C: 6 GB', 'attention:2', '2026-11-26T08:00:00.000Z');
    ins.run('a3', p.id, 'לבחור כרטיס סיום', 'attention:3', '2026-11-20T09:00:00.000Z');
    ctx.db.prepare('UPDATE projects SET delivered_at = ? WHERE id = ?').run('2026-11-24T10:00:00.000Z', p.id);
    expect(tidyAttention(ctx)).toEqual({ delivered: 1, duplicates: 1, qaDecided: 0 });
    expect(open(ctx).map((r) => r.body)).toEqual(['כונן C: 6 GB']);
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key LIKE 'attention:%'").get()).toMatchObject({ n: 3 });
    // הרשימה מחזירה את כל הפתוחות (בלי תקרה של 30) + אחרונות שטופלו
    for (let i = 0; i < 35; i++) needsOwner(ctx, { text: `שאלה מספר ${i}` });
    const app = await buildApp(ctx);
    const list = (await app.inject({ url: '/api/attention' })).json() as Array<{ readAt: string | null }>;
    expect(list.filter((n) => !n.readAt)).toHaveLength(36);
    expect(list.filter((n) => n.readAt).length).toBeGreaterThan(0);
    // "סגור ישנות" — רק מה שנשלח לפני התאריך
    const before = '2026-11-26T08:00:00.001Z';
    const older = ctx.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key LIKE 'attention:%' AND read_at IS NULL AND created_at < ?").get(before) as { n: number };
    const r = await app.inject({ method: 'POST', url: '/api/attention/resolve', payload: { all: true, before } });
    expect(r.json().resolved).toBe(older.n);
    expect(ctx.db.prepare("SELECT read_at FROM notifications WHERE id = 'a2'").get()).toMatchObject({ read_at: expect.any(String) });
    expect(open(ctx)).toHaveLength(36 - older.n);
    await app.close();
  });

  it('marking a project delivered still clears its alerts', () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    needsOwner(ctx, { projectId: p.id, text: 'לבחור טייק' });
    cmd.markDelivered(ctx, p.id, {});
    expect(open(ctx)).toHaveLength(0);
  });
});

describe('Broken-encoding guard', () => {
  it('detects mojibake but lets a stray replacement char through', () => {
    expect(isGarbled('����. ��� ����� ������ ������� �� ����� ��� GNSS | OA')).toBe(true);
    expect(isGarbled('בוצע ✓ שוט 2 תוקן, והתמונה � הוחלפה')).toBe(false);
  });

  it('chat replies, alerts and progress updates with broken text are refused with 400', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    const app = await buildApp(ctx);
    const bad = '����. ��� ����� ������ ������� ��';
    const auth = { authorization: 'Bearer test' };
    const chat = await app.inject({ method: 'POST', url: '/api/dev/messages', headers: auth, payload: { role: 'claude', text: bad, status: 'done' } });
    expect(chat.statusCode).toBe(400);
    expect(chat.json().error).toContain('--data-binary');
    expect((await app.inject({ method: 'POST', url: '/api/attention', headers: auth, payload: { text: bad } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/projects/${p.id}/progress`, payload: { text: bad, by: 'Claude' } })).statusCode).toBe(400);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM dev_messages').get()).toMatchObject({ n: 0 });
    const ok = await app.inject({ method: 'POST', url: '/api/dev/messages', headers: auth, payload: { role: 'claude', text: 'בוצע ✓', status: 'info' } });
    expect(ok.statusCode).toBe(201);
    await app.close();
  });
});

describe('"תסריט לא עבר QA" נסגר כשאוהד כבר החליט (ספוט קאש, 10.12: v5 נשלח ללקוח וההתראה עוד חיכתה)', () => {
  it('קישור ללקוח, אישור או גרסה חדשה אחרי ההתראה סוגרים אותה; בלי החלטה — נשארת', () => {
    const ctx = makeCtx();
    const [a, b, c, d] = [1, 2, 3, 4].map((i) => cmd.createProject(ctx, { name: `פרויקט ${i}`, clientName: `לקוח ${i}` }));
    const alert = ctx.db.prepare(
      "INSERT INTO notifications (id, project_id, kind, title, body, link, dedupe_key, created_at) VALUES (?, ?, 'approval_needed', '⏳ ChatGPT QA מחכה לך', ?, '/', ?, ?)",
    );
    for (const [i, p] of [a, b, c, d].entries()) alert.run(`q${i}`, p.id, `תסריט v5 לא עבר QA (63/100) — פרויקט ${i}`, `attention:q${i}`, '2026-12-09T09:00:00.000Z');
    const ver = ctx.db.prepare(
      "INSERT INTO script_versions (id, project_id, version, source, content, created_by, created_at) VALUES (?, ?, ?, 'ai', '{}', 'x', ?)",
    );
    // a: נשלח ללקוח אחרי ההתראה
    ver.run('va', a.id, 1, '2026-12-09T08:59:00.000Z');
    ctx.db.prepare("INSERT INTO share_links (token, project_id, script_version_id, created_at) VALUES ('t1', ?, 'va', '2026-12-10T11:00:00.000Z')").run(a.id);
    // b: אושר (או נשלח לתיקון) אחרי ההתראה
    ver.run('vb', b.id, 1, '2026-12-09T08:59:00.000Z');
    ctx.db.prepare("INSERT INTO approvals (id, project_id, subject_type, subject_id, kind, decision, by, created_at) VALUES ('ap1', ?, 'script_version', 'vb', 'internal', 'approved', 'אוהד', '2026-12-10T12:00:00.000Z')").run(b.id);
    // c: גרסה חדשה אחרי ההתראה
    ver.run('vc1', c.id, 1, '2026-12-09T08:59:00.000Z');
    ver.run('vc2', c.id, 2, '2026-12-10T13:00:00.000Z');
    // d: רק הגרסה שעליה ההתראה, וקישור שבוטל — עדיין מחכה להחלטה
    ver.run('vd', d.id, 1, '2026-12-09T08:59:00.000Z');
    ctx.db.prepare("INSERT INTO share_links (token, project_id, script_version_id, created_at, revoked_at) VALUES ('t2', ?, 'vd', '2026-12-10T11:00:00.000Z', '2026-12-10T11:01:00.000Z')").run(d.id);
    expect(closeDecidedQaAlerts(ctx)).toBe(3);
    expect(open(ctx).map((r) => r.body)).toEqual(['תסריט v5 לא עבר QA (63/100) — פרויקט 3']);
    // מודיע בפעמון מה נסגר, ולא מוחק
    const bell = ctx.db.prepare("SELECT title, body FROM notifications WHERE dedupe_key LIKE 'attention-qa-decided:%'").all() as any[];
    expect(bell).toHaveLength(1);
    expect(bell[0].title).toContain('נסגרו 3');
    expect(closeDecidedQaAlerts(ctx)).toBe(0);
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key LIKE 'attention:q%'").get()).toMatchObject({ n: 4 });
  });
});
