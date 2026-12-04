import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, listScripts, listShots } from '../src/db/repo.js';
import { drain, sweepLocalWork } from '../src/jobs/worker.js';
import { cancelEdit, editPlan, getEdit, lintSubmitted, nextEdit, reportEdit, requestEdit, requeueStuckEdits, linkEditMedia, EDIT_LEASE_SEC } from '../src/services/edit-plan.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { FULL_BRIEF, makeCtx, sampleMedia } from './helpers.js';

type T = ReturnType<typeof makeCtx>;
const LINES = ['פעם היית מחכה שעות על הקו.', 'היום הכול קורה בלחיצה אחת.', 'בוחרים שעה, מאשרים, וזהו.', 'התזכורת מגיעה לבד ללקוח.', 'פחות ביטולים, יותר תורים מלאים.', 'והיומן שלך תמיד מסודר.', 'אלפי עסקים כבר עברו אלינו השנה.', 'הצטרפו עוד היום ותראו את ההבדל.'];
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** תזמון מילים כמו שבדיקת הקול מחזירה: מילה אחרי מילה, שקט בין שורות */
function say(lines: string[]) {
  const words: Array<{ text: string; start: number; end: number }> = [];
  let t = 0.1;
  for (const line of lines) {
    for (const w of line.split(/\s+/).filter((x) => /[\p{L}\p{N}]/u.test(x))) {
      const len = 0.12 + w.length * 0.055;
      words.push({ text: w, start: r3(t), end: r3(t + len) });
      t += len + 0.06;
    }
    t += 0.35 - 0.06;
  }
  return { words, durationSec: r3(t + 0.2) };
}

const VIDEO = () => sampleMedia().mp4 ?? Buffer.from('not-really-a-video');
const AUDIO = () => sampleMedia().mp3 ?? Buffer.from('not-really-audio');

/** פרויקט עם סטורי בורד מאושר. patch — שינוי לשוט לפני האישור (לפי מספר השוט) */
async function boardProject(ctx: T, patch: Record<number, Record<string, unknown>> = {}) {
  const p = cmd.createProject(ctx, { name: 'Test', clientName: 'Client' });
  cmd.updateBrief(ctx, p.id, { ...FULL_BRIEF, cta: 'הצטרפו היום', website: 'https://www.example.com/' });
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0]!;
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const sb = currentStoryboard(ctx.db, p.id)!;
  listShots(ctx.db, sb.id).forEach((s, i) =>
    cmd.updateShot(ctx, s.id, {
      narration: LINES[i % LINES.length],
      durationSec: 3,
      action: 'the customer uses the app',
      shotType: 'medium shot',
      composition: 'center',
      movement: 'slow push in',
      animationPrompt: 'slow push in',
      imagePrompt: 'a person with a phone',
      animationModel: 'Kling 3.0',
      imageModel: 'Nano Banana',
      ...(patch[s.number] ?? {}),
    }),
  );
  const shots = listShots(ctx.db, sb.id);
  for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
  cmd.approveStoryboard(ctx, p.id);
  return { p, shots };
}

function approved(ctx: T, m: { id: string }, sec: number) {
  prod.setItemApproval(ctx, m.id, true);
  ctx.db.prepare('UPDATE media SET duration_sec = ? WHERE id = ?').run(sec, m.id);
}

function addClip(ctx: T, pid: string, shotId: string, extra: Record<string, unknown> = {}) {
  const m = prod.addExternalMedia(ctx, pid, { kind: 'clip', shotId, data: VIDEO(), mime: 'video/mp4', filename: 'c.mp4', source: 'higgsfield-unlimited', extra });
  approved(ctx, m, 5.04);
  return m;
}
function addVoice(ctx: T, pid: string, lines: string[], withWords = true) {
  const s = say(lines);
  const m = prod.addExternalMedia(ctx, pid, { kind: 'voiceover', data: AUDIO(), mime: 'audio/mpeg', filename: 'vo.mp3', extra: withWords ? { words: s.words } : {} });
  approved(ctx, m, s.durationSec);
  return m;
}
function addMusic(ctx: T, pid: string) {
  const m = prod.addExternalMedia(ctx, pid, { kind: 'music', data: AUDIO(), mime: 'audio/mpeg', filename: 'mu.mp3' });
  approved(ctx, m, 90);
  return m;
}

/** פרויקט שכל החומר שלו מאושר: קליפ לכל שוט, קריינות עם תזמון מילים, מוזיקה */
async function readyFilm(ctx: T, patch: Record<number, Record<string, unknown>> = {}, opts: { words?: boolean } = {}) {
  const { p, shots } = await boardProject(ctx, patch);
  for (const s of shots) addClip(ctx, p.id, s.id);
  const spoken = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id).filter((s) => !/מדברת למצלמה/.test(s.action)).map((s) => s.narration);
  addVoice(ctx, p.id, spoken, opts.words ?? true);
  addMusic(ctx, p.id);
  return { p, shots };
}

const failsOf = (issues: Array<{ severity: string; code: string; message: string }>) => issues.filter((i) => i.severity === 'fail');

describe('תוכנית העריכה מנתוני הפרויקט', () => {
  it('מה שחסר נרשם בעברית לכל שוט, ובלי חומר לא נכנס כלום לתור', async () => {
    const ctx = makeCtx();
    const { p, shots } = await boardProject(ctx, { 2: { animationModel: 'מושן גרפיק בקוד' } });
    addClip(ctx, p.id, shots[0]!.id);
    const plan = editPlan(ctx, p.id);
    expect(plan.missing).toContain('אין קריינות מאושרת');
    expect(plan.missing).toContain('אין מוזיקה מאושרת');
    expect(plan.missing).toContain('שוט 2: המושן בקוד עוד לא נבנה');
    expect(plan.missing.some((m) => m.startsWith('שוט 3:') && m.includes('אין קליפ מאושר'))).toBe(true);
    expect(plan.missing.some((m) => m.startsWith('שוט 1:'))).toBe(false);
    expect(() => requestEdit(ctx, p.id)).toThrow(/חסר חומר לעריכה/);
    // קליפ שעוד לא אושר: נאמר במפורש
    const pending = prod.addExternalMedia(ctx, p.id, { kind: 'clip', shotId: shots[2]!.id, data: VIDEO(), mime: 'video/mp4', filename: 'c.mp4', source: 'higgsfield-unlimited' });
    expect(pending.status).toBe('ready');
    expect(editPlan(ctx, p.id).missing).toContain('שוט 3: הקליפ עוד לא אושר');
  });

  it('כל החומר מאושר: עריכה בלי ממצא פוסל, צמודה למילים, כל שוט 2 שניות לפחות, וכרטיס סיום אחרי המילה האחרונה', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyFilm(ctx);
    const plan = editPlan(ctx, p.id);
    expect(plan.missing).toEqual([]);
    expect(failsOf(plan.issues), JSON.stringify(plan.issues)).toEqual([]);
    const edl = plan.edl!;
    expect(edl.clips.map((c) => c.shotId)).toEqual(shots.map((s) => s.id));
    for (const c of edl.clips) expect(c.end - c.start).toBeGreaterThanOrEqual(2 - 1e-6);
    // עוגנים למילים: קריינות חדשה מתזמנת מחדש את החיתוכים
    expect(edl.clips.slice(1).some((c) => /^w\d+/.test(c.startAt ?? ''))).toBe(true);
    expect(edl.voice?.words.length).toBeGreaterThan(10);
    const lastWord = edl.voice!.words[edl.voice!.words.length - 1]!;
    expect(edl.endCard!.startSec).toBeGreaterThanOrEqual(edl.voice!.startSec + lastWord.end - 0.05);
    expect(edl.endCard!.lines).toContain('example.com');
    // אותה תוכנית בכל קריאה (אין אקראיות) — החתימה יציבה
    expect(editPlan(ctx, p.id).sig).toBe(plan.sig);
  });

  it('קריינות בלי תזמון מילים: ממצא פוסל, ואפשר לרנדר בכל זאת רק בהחלטה מפורשת', async () => {
    const ctx = makeCtx();
    const { p } = await readyFilm(ctx, {}, { words: false });
    const plan = editPlan(ctx, p.id);
    expect(failsOf(plan.issues).map((i) => i.code)).toContain('no_word_times');
    expect(() => requestEdit(ctx, p.id)).toThrow(/לא עומדת בכללים/);
    const run = requestEdit(ctx, p.id, { force: true });
    expect(run.status).toBe('queued');
  });

  it('שוט מושן בקוד ושוט סטיל עם תנועה בעריכה נכנסים בסוג הנכון', async () => {
    const ctx = makeCtx();
    const { p, shots } = await boardProject(ctx, { 2: { animationModel: 'מושן גרפיק בקוד' }, 3: { movement: 'זום בעריכה' } });
    addClip(ctx, p.id, shots[1]!.id);
    const frame = prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: shots[2]!.id, data: sampleMedia().png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
    prod.setItemApproval(ctx, frame.id, true);
    const plan = editPlan(ctx, p.id);
    expect(plan.missing.some((m) => m.startsWith('שוט 3:'))).toBe(false);
    expect(plan.missing.some((m) => m.startsWith('שוט 2:'))).toBe(false);
    const c2 = plan.edl!.clips.find((c) => c.shotId === shots[1]!.id)!;
    const c3 = plan.edl!.clips.find((c) => c.shotId === shots[2]!.id)!;
    expect(c2.kind).toBe('motion');
    expect(c3.kind).toBe('still');
    expect(c3.src).toBe(`media:${frame.id}`);
  });

  it('שוט דיאלוג: הקול של הקליפ, והשורה שלו לא נדרשת מהקריינות', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyFilm(ctx, { 2: { action: 'האישה מדברת למצלמה' } });
    const plan = editPlan(ctx, p.id);
    const c2 = plan.edl!.clips.find((c) => c.shotId === shots[1]!.id)!;
    expect(c2.audio.role).toBe('dialogue');
    expect(failsOf(plan.issues).map((i) => i.code)).not.toContain('voice_script_mismatch');
  });
});

describe('תור הרינדור', () => {
  it('אותו סרט לא נכנס פעמיים; סרט אחר מחליף את הממתין', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyFilm(ctx);
    const a = requestEdit(ctx, p.id, { note: 'סבב ראשון' });
    expect(a).toMatchObject({ status: 'queued', round: 1, source: 'plan' });
    expect(requestEdit(ctx, p.id).id).toBe(a.id);
    // קליפ חדש לשוט 1 = סרט אחר
    addClip(ctx, p.id, shots[0]!.id);
    const b = requestEdit(ctx, p.id);
    expect(b.id).not.toBe(a.id);
    expect(b.round).toBe(2);
    expect(getEdit(ctx, a.id)!.status).toBe('cancelled');
  });

  it('העובד תופס רק פרויקט פעיל, ממשיך את ההרצה שלו, ועובד שני לא מקבל אותה', async () => {
    const ctx = makeCtx();
    const { p } = await readyFilm(ctx);
    const run = requestEdit(ctx, p.id);
    ctx.db.prepare("UPDATE projects SET pipeline_state = 'paused' WHERE id = ?").run(p.id);
    expect(nextEdit(ctx, 'pc-1')).toBeNull();
    ctx.db.prepare("UPDATE projects SET pipeline_state = 'active' WHERE id = ?").run(p.id);
    const job = nextEdit(ctx, 'pc-1')!;
    expect(job.run).toMatchObject({ id: run.id, attempt: 1 });
    expect(job.leaseSec).toBe(EDIT_LEASE_SEC);
    expect(job.sources.length).toBeGreaterThan(0);
    for (const s of job.sources) expect(s.url).toMatch(/^\/api\/(media|assets)\/[^/]+\/file$/);
    expect(nextEdit(ctx, 'pc-2')).toBeNull();
    // העובד קם מחדש באמצע: מקבל את אותה הרצה
    expect(nextEdit(ctx, 'pc-1')!.run.id).toBe(run.id);
    expect(reportEdit(ctx, run.id, { worker: 'pc-2', stage: 'render' }).status).toBe('cancelled');
    expect(reportEdit(ctx, run.id, { worker: 'pc-1', stage: 'render', progress: 40, log: 'שורה' })).toEqual({ status: 'running' });
    expect(getEdit(ctx, run.id)).toMatchObject({ stage: 'render', progress: 40, log: 'שורה' });
  });

  it('סיום בלי סרטון נכשל; ביטול עוצר את העובד', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyFilm(ctx);
    const a = requestEdit(ctx, p.id);
    nextEdit(ctx, 'pc-1');
    expect(reportEdit(ctx, a.id, { worker: 'pc-1', status: 'done' }).status).toBe('failed');
    expect(getEdit(ctx, a.id)!.error).toMatch(/בלי שהסרטון הועלה/);
    addClip(ctx, p.id, shots[0]!.id);
    const b = requestEdit(ctx, p.id);
    nextEdit(ctx, 'pc-1');
    cancelEdit(ctx, b.id);
    expect(reportEdit(ctx, b.id, { worker: 'pc-1', stage: 'mix' }).status).toBe('cancelled');
  });

  it('עובד שנעלם: חוזר לתור פעם אחת, ובפעם השנייה נכשל בהודעה ברורה', async () => {
    const ctx = makeCtx();
    const { p } = await readyFilm(ctx);
    const run = requestEdit(ctx, p.id);
    nextEdit(ctx, 'pc-1');
    ctx.advance(EDIT_LEASE_SEC + 5);
    expect(requeueStuckEdits(ctx)).toBe(1);
    expect(getEdit(ctx, run.id)).toMatchObject({ status: 'queued', attempt: 2, worker: '' });
    expect(nextEdit(ctx, 'pc-2')!.run).toMatchObject({ id: run.id, attempt: 2 });
    ctx.advance(EDIT_LEASE_SEC + 5);
    requeueStuckEdits(ctx);
    expect(getEdit(ctx, run.id)!.status).toBe('failed');
    expect(getEdit(ctx, run.id)!.error).toMatch(/הפסיק לדווח/);
  });

  it('התחזוקה של השרת מחזירה רינדור תקוע גם כשאף עובד לא פונה', async () => {
    const ctx = makeCtx();
    const { p } = await readyFilm(ctx);
    const run = requestEdit(ctx, p.id);
    nextEdit(ctx, 'pc-1');
    sweepLocalWork(ctx);
    expect(getEdit(ctx, run.id)!.status).toBe('running');
    ctx.advance(EDIT_LEASE_SEC + 5);
    sweepLocalWork(ctx);
    expect(getEdit(ctx, run.id)).toMatchObject({ status: 'queued', attempt: 2 });
    nextEdit(ctx, 'pc-2');
    ctx.advance(EDIT_LEASE_SEC + 5);
    sweepLocalWork(ctx);
    expect(getEdit(ctx, run.id)).toMatchObject({ status: 'failed', qcFailed: false });
  });

  it('בדיקה טכנית שנכשלה בסיום מסמנת את הסרטון כנכשל בבדיקה', async () => {
    const ctx = makeCtx();
    const { p } = await readyFilm(ctx);
    const run = requestEdit(ctx, p.id);
    nextEdit(ctx, 'pc-1');
    const fin = prod.addExternalMedia(ctx, p.id, { kind: 'final', data: VIDEO(), mime: 'video/mp4', filename: 'final.mp4', source: 'edit-engine' });
    linkEditMedia(ctx, run.id, fin.id);
    expect(reportEdit(ctx, run.id, { worker: 'pc-1', status: 'done', report: { ok: false, issues: [{ severity: 'fail', message: 'שקט באמצע' }] } }).status).toBe('done');
    const m = ctx.db.prepare('SELECT params FROM media WHERE id = ?').get(fin.id) as { params: string };
    expect(JSON.parse(m.params).qa.verdict).toBe('fail');
    // הריצה הסתיימה, אבל זו לא הצלחה: מי שקורא את ההרצה רואה כשל בדיקה והממצאים
    expect(getEdit(ctx, run.id)).toMatchObject({ status: 'done', qcFailed: true, qcIssues: ['שקט באמצע'] });
  });

  it('ok=false בלי ממצא מפורט עדיין נחשב כשל בדיקה; ממצא אזהרה לבד לא', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyFilm(ctx);
    const a = requestEdit(ctx, p.id);
    nextEdit(ctx, 'pc-1');
    linkEditMedia(ctx, a.id, prod.addExternalMedia(ctx, p.id, { kind: 'final', data: VIDEO(), mime: 'video/mp4', filename: 'final.mp4', source: 'edit-engine' }).id);
    reportEdit(ctx, a.id, { worker: 'pc-1', status: 'done', report: { ok: false, issues: [] } });
    expect(getEdit(ctx, a.id)).toMatchObject({ status: 'done', qcFailed: true, qcIssues: [] });
    addClip(ctx, p.id, shots[0]!.id);
    const b = requestEdit(ctx, p.id);
    nextEdit(ctx, 'pc-1');
    linkEditMedia(ctx, b.id, prod.addExternalMedia(ctx, p.id, { kind: 'final', data: Buffer.concat([VIDEO(), Buffer.from('b')]), mime: 'video/mp4', filename: 'final2.mp4', source: 'edit-engine' }).id);
    reportEdit(ctx, b.id, { worker: 'pc-1', status: 'done', report: { ok: true, issues: [{ severity: 'warn', message: 'מוזיקה חזקה' }] } });
    expect(getEdit(ctx, b.id)).toMatchObject({ status: 'done', qcFailed: false });
  });
});

describe('עריכה ידנית', () => {
  it('מה שאוהד שינה ננעל, הסבב הבא מתוזמן מעליו, ו-Claude לא יכול לשנות אותו', async () => {
    const ctx = makeCtx();
    const { p } = await readyFilm(ctx);
    const plan = editPlan(ctx, p.id);
    const edl = structuredClone(plan.edl!);
    const k = edl.clips.findIndex((c) => c.kind === 'clip' && c.inSec + 0.3 + (c.end - c.start) < 4.9);
    expect(k).toBeGreaterThanOrEqual(0);
    edl.clips[k]!.inSec = r3(edl.clips[k]!.inSec + 0.3);
    const owner = requestEdit(ctx, p.id, { edl, by: 'owner' });
    expect(owner.source).toBe('owner');
    const saved = getEdit(ctx, owner.id)!.edl!;
    expect(saved.clips[k]!.lock).toContain('inSec');

    // הסבב הבא: נשען על העריכה הידנית, ולא בונה מאפס
    const next = editPlan(ctx, p.id);
    expect(next.base?.runId).toBe(owner.id);
    expect(next.edl!.clips[k]!.inSec).toBeCloseTo(edl.clips[k]!.inSec, 2);
    expect(next.edl!.clips[k]!.lock).toContain('inSec');
    // שום דבר לא השתנה בפרויקט: זה אותו סרט, לא רינדור נוסף
    expect(requestEdit(ctx, p.id).id).toBe(owner.id);

    // Claude מחזיר את הקטע: נחסם
    const back = structuredClone(next.edl!);
    back.clips[k]!.inSec = plan.edl!.clips[k]!.inSec;
    back.clips[k]!.lock = [];
    const lint = lintSubmitted(ctx, p.id, back, 'agent');
    expect(lint.ok).toBe(false);
    expect(lint.issues.map((i) => i.code)).toContain('locked');
    expect(() => requestEdit(ctx, p.id, { edl: back, by: 'agent' })).toThrow(/נערך ידנית ונעול/);
    // fresh = מאפס, בלי העריכה הידנית
    expect(requestEdit(ctx, p.id, { fresh: true }).source).toBe('plan');
  });

  it('קובץ שלא שייך לפרויקט לא נכנס לעריכה', async () => {
    const ctx = makeCtx();
    const { p } = await readyFilm(ctx);
    const edl = structuredClone(editPlan(ctx, p.id).edl!);
    edl.clips[0]!.src = 'media:someone-else';
    const lint = lintSubmitted(ctx, p.id, edl, 'owner');
    expect(lint.issues.map((i) => i.code)).toContain('foreign_source');
    expect(() => requestEdit(ctx, p.id, { edl, by: 'owner' })).toThrow(/לא נשמרה/);
  });
});

describe('הנתיבים', () => {
  function multipart(file: { name: string; type: string; body: Buffer }) {
    const b = '----edit';
    const payload = Buffer.concat([
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`),
      file.body,
      Buffer.from(`\r\n--${b}--\r\n`),
    ]);
    return { payload, headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
  }

  it('מבקשים עריכה, העובד מושך, מעלה סרטון סופי בזרימה ומסיים', async () => {
    const ctx = makeCtx();
    const { p } = await readyFilm(ctx);
    const app = await buildApp(ctx);
    const view = (await app.inject({ url: `/api/projects/${p.id}/edit` })).json();
    expect(view.plan.missing).toEqual([]);
    expect((await app.inject({ url: '/api/edit/next?worker=pc-1' })).statusCode).toBe(204);
    const req = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/edit`, payload: { note: 'נסה' } });
    expect(req.statusCode, req.body).toBe(200);
    const rid = req.json().run.id;
    const lint = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/edit/lint`, payload: { edl: view.plan.edl } })).json();
    expect(lint.ok, JSON.stringify(lint.issues)).toBe(true);

    const job = (await app.inject({ url: '/api/edit/next?worker=pc-1' })).json();
    expect(job.run.id).toBe(rid);
    expect((await app.inject({ method: 'POST', url: `/api/edit/${rid}`, payload: { worker: 'pc-1', stage: 'render', progress: 50 } })).json()).toEqual({ status: 'running' });
    expect((await app.inject({ method: 'POST', url: `/api/edit/${rid}/file?kind=bogus`, ...multipart({ name: 'x.mp4', type: 'video/mp4', body: VIDEO() }) })).statusCode).toBe(400);
    const srt = (await app.inject({ method: 'POST', url: `/api/edit/${rid}/file?kind=srt&name=film.srt`, ...multipart({ name: 'film.srt', type: 'application/x-subrip', body: Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nשלום\n') }) })).json();
    expect(srt.assetId).toBeTruthy();
    // יחס נוסף ו-4K, כמו שמנוע העריכה מוציא
    for (const [kind, name] of [['variant', 'final_1x1.mp4'], ['4k', 'final_4k.mp4']]) {
      const r = await app.inject({ method: 'POST', url: `/api/edit/${rid}/file?kind=${kind}&name=${name}`, ...multipart({ name, type: 'video/mp4', body: Buffer.concat([VIDEO(), Buffer.from(kind)]) }) });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().assetId).toBeTruthy();
    }
    const up = await app.inject({ method: 'POST', url: `/api/edit/${rid}/file?kind=master&name=final.mp4`, ...multipart({ name: 'final.mp4', type: 'video/mp4', body: VIDEO() }) });
    expect(up.statusCode, up.body).toBe(200);
    const { mediaId } = up.json();
    // העלאה חוזרת של אותו קובץ לא יוצרת תוצר נוסף
    expect((await app.inject({ method: 'POST', url: `/api/edit/${rid}/final`, ...multipart({ name: 'final.mp4', type: 'video/mp4', body: VIDEO() }) })).json().mediaId).toBe(mediaId);
    expect((await app.inject({ method: 'POST', url: `/api/edit/${rid}`, payload: { worker: 'pc-1', status: 'done', report: { ok: true, issues: [] } } })).json()).toEqual({ status: 'done' });
    const done = (await app.inject({ url: `/api/edit/${rid}` })).json();
    expect(done).toMatchObject({ status: 'done', mediaId, qcFailed: false });
    const m = ctx.db.prepare('SELECT kind, params FROM media WHERE id = ?').get(mediaId) as { kind: string; params: string };
    expect(m.kind).toBe('final');
    expect(JSON.parse(m.params)).toMatchObject({ editRun: rid, source: 'edit-engine' });
    // ביקשו שוב את אותו סרט: ההרצה שהושלמה חוזרת, בלי רינדור נוסף
    expect((await app.inject({ method: 'POST', url: `/api/projects/${p.id}/edit`, payload: {} })).json().run.id).toBe(rid);
    // הרצה שבוטלה לא מקבלת קבצים
    const cancelled = (await app.inject({ method: 'POST', url: `/api/edit/${rid}/cancel` })).json();
    expect(cancelled.status).toBe('done');
    expect((await app.inject({ url: '/api/edit/nope' })).statusCode).toBe(404);
  });

  it('חסר חומר: 409 עם הרשימה', async () => {
    const ctx = makeCtx();
    const { p } = await boardProject(ctx);
    const app = await buildApp(ctx);
    const r = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/edit`, payload: {} });
    expect(r.statusCode).toBe(409);
    expect(r.body).toContain('אין קריינות מאושרת');
  });
});
