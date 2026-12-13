/**
 * ביצוע פעולה אחת של הטייס בפקודות האמיתיות של המערכת. נקרא בתוך הטרנזקציה של המנוע,
 * כך ששגיאה מבטלת גם את רישום הפעולה ביומן. ChatGPT הוא הכותב היחיד של תסריט: כאן לא נכתב טקסט תסריט.
 */
import { autopilotPolicySchema, isCodeMotionShot, isGenerativeShot, isOwnerOnlyModel, isShotPick, type QualityIssue, type ShotPick } from '@apos/shared';
import { AUTOPILOT_ACTOR, GateError, autoCtx, type Ctx } from '../../context.js';
import { replacementVideoModel } from './decide.js';
import * as d from './deps.js';
import { getRun, updateRun } from './store.js';
import type { Action, AnswerInput, Run, Snap } from './types.js';

export interface ExecOpts {
  /** תשובה של הבעלים (או timeout) שהפעילה את הפעולה */
  answer?: AnswerInput & { by: 'owner' | 'operator' | 'timeout'; decisionKey: string };
  /** תמונת המצב שממנה ההחלטה נגזרה (לחישוב מה עוד חסר בזמן השליחה) */
  snap?: Snap;
}

const has = (status: string | null) => status === 'ready' || status === 'approved';

/** הערה מהתשובה: צ'יפים + טקסט חופשי */
export const answerNote = (a?: AnswerInput) => [a?.chips?.length ? a.chips.join(', ') : '', a?.note?.trim() ?? ''].filter(Boolean).join(': ').slice(0, 3000);

function enqueue(ctx: Ctx, run: Run, key: string, type: Parameters<typeof d.enqueueJob>[1]['type'], payload: Record<string, unknown>) {
  const p = d.getProject(ctx.db, run.projectId);
  if (p?.pipelineState === 'stopped') throw new GateError('ה-Pipeline עצור', 409);
  // המפתח של הפעולה הוא מפתח המשימה: ניסיון חוזר = מפתח חדש, ואותה פעולה לא נכנסת לתור פעמיים
  const r = d.enqueueJob(ctx, { projectId: run.projectId, type, payload, idempotencyKey: `autopilot:${run.id}:${key}`, actor: AUTOPILOT_ACTOR });
  return { jobId: r.job.id, created: r.created };
}

/** מה עוד חסר בשלב בזמן השליחה (decide משווה מול זה כדי לזהות הרצה שלא ייצרה כלום) */
function missingOf(snap: Snap | undefined, stage: string, kind: string, shotIds?: string[]): string[] {
  if (shotIds?.length) return shotIds;
  if (!snap || (stage !== 'images' && stage !== 'animation')) return [];
  const items = snap[stage].items;
  if (kind === 'qa') return items.filter((i) => i.status === 'ready' && !i.qa).map((i) => i.shotId);
  return items.filter((i) => i.kind === 'gen' && !has(i.status) && i.status !== 'generating').map((i) => i.shotId);
}

const defaultVideoModel = (ctx: Ctx, projectId: string) => replacementVideoModel(d.getProject(ctx.db, projectId)?.settings);

/**
 * יצירה מחדש בטייס רק כשהפרויקט על היגספילד: אז regenerateItem רק מסמן לתיקון והיצירה עוברת בערוצים של הטייס (תקרה, יומי, ג'וב, מודל של הבעלים).
 * על KIE היא הייתה משלמת ישר, מחוץ לכל הגבולות של הטייס.
 */
function mustExternal(ctx: Ctx, projectId: string) {
  if (d.getProject(ctx.db, projectId)?.settings.generator !== 'higgsfield')
    throw new GateError('הפרויקט לא מוגדר על היגספילד: הטייס לא יוצר מחדש מחוץ לתקרת הקרדיטים שלו', 409, { code: 'generator' });
}

/** שינוי מדיניות שרק הבעלים עצמו מאשר: כסף, רמת אמון, מסלול קרדיטים, מודל שרק הבעלים מריץ, ויתור על הלקוח */
export function ownerOnlyPatch(patch: Record<string, unknown>): boolean {
  return (
    patch.capCredits !== undefined ||
    patch.dailyCredits !== undefined ||
    patch.maxJobCredits !== undefined ||
    patch.modelCaps !== undefined ||
    patch.trust !== undefined ||
    patch.route === 'credits' ||
    patch.ownerOnlyModels === 'allow' ||
    patch.clientApproval === 'skip' ||
    patch.realismPass === true ||
    patch.lipsyncCredits !== undefined
  );
}

/** השלכות של תשובה שרק הבעלים (לא סשן עם הטוקן) יכול לתת */
export function ownerOnlyEffects(effects: Action[]): boolean {
  return effects.some(
    (e) =>
      e.do === 'script.client' ||
      (e.do === 'policy.set' && ownerOnlyPatch(e.patch)) ||
      (e.do === 'stage.approve' && e.stage === 'editing') ||
      // מעבר ריאליזם: יצירה מחדש של תמונות שכבר אושרו — רק הבעלים בוחר
      e.do === 'realism.apply' ||
      // תיקון סטורי בורד לשוטים שהתמונה שלהם כבר אושרה — רק הבעלים
      (e.do === 'storyboard.fix' && !!e.approved),
  );
}
const defaultImageModel = (ctx: Ctx, projectId: string) => {
  const m = d.getProject(ctx.db, projectId)?.settings.defaultImageModel ?? '';
  return m && !isCodeMotionShot({ imageModel: m }) && isGenerativeShot({ imageModel: m }, 'frame') ? m : 'Nano Banana 2';
};

/** תשובת "לתקן" ← התיקון המתאים לשלב */
function answerFix(ctx: Ctx, run: Run, a: Extract<Action, { do: 'answer.fix' }>, o: ExecOpts): Record<string, unknown> {
  const pid = run.projectId;
  const answer = o.answer;
  const general = answerNote(answer);
  const perShot = (answer?.shots ?? []).filter((s) => s.note?.trim() && a.shots.some((x) => x.shotId === s.shotId));
  if (!general && !perShot.length && a.target !== 'images' && a.target !== 'animation' && a.target !== 'lipsync') throw new GateError('צריך לכתוב מה לתקן', 400);
  if (a.target === 'storyboard') {
    // תיקון לוח משנה שוטים ופוסל תמונות: על שוט שהתמונה שלו כבר אושרה (או בנייה מחדש של כל הלוח כשיש תמונות מאושרות) — רק הבעלים
    if (answer?.by !== 'owner') {
      const { latest } = d.latestMedia(ctx, pid);
      const approved = [...latest.entries()].filter(([k, m]) => k.startsWith('frame:') && m.status === 'approved').map(([k]) => k.slice('frame:'.length));
      const hit = perShot.length ? perShot.filter((s) => approved.includes(s.shotId)).map((s) => s.shotId) : approved;
      if (hit.length) throw new GateError('יש תמונה מאושרת לשוט: תיקון סטורי בורד רק באישור שלך', 403, { code: 'approved_frame', shotIds: hit });
    }
    if (perShot.length) {
      for (const s of perShot) d.requestShotFix(ctx, s.shotId, s.note.trim());
      return { shotIds: perShot.map((s) => s.shotId) };
    }
    const sb = d.currentStoryboard(ctx.db, pid);
    if (!sb) throw new GateError('אין סטורי בורד', 409);
    return enqueue(ctx, run, `answer:${o.answer?.decisionKey ?? ''}:storyboard`, 'storyboard.generate', { scriptVersionId: sb.scriptVersionId, allowInternalApproved: true, notes: general });
  }
  if (a.target === 'images' || a.target === 'animation' || a.target === 'lipsync') {
    mustExternal(ctx, pid);
    const targets = perShot.length
      ? perShot.map((s) => ({ ...a.shots.find((x) => x.shotId === s.shotId)!, note: s.note.trim() }))
      : a.shots.map((s) => ({ ...s, note: general }));
    const done: string[] = [];
    for (const t of targets) {
      if (!t.mediaId) continue;
      const m = d.getMedia(ctx.db, t.mediaId);
      if (!m || m.status === 'generating') continue;
      d.regenerateItem(ctx, t.mediaId, t.note || m.note || '', AUTOPILOT_ACTOR);
      done.push(t.shotId);
    }
    return { shotIds: done };
  }
  // הסרטון הסופי: הערות לשוטים ← הקליפים נוצרים מחדש; הערה כללית ← תיקון עריכה
  const out: Record<string, unknown> = {};
  if (perShot.length) {
    mustExternal(ctx, pid);
    const ids: string[] = [];
    for (const s of perShot) {
      const it = a.shots.find((x) => x.shotId === s.shotId);
      if (!it?.mediaId || !d.getMedia(ctx.db, it.mediaId)) continue;
      d.regenerateItem(ctx, it.mediaId, s.note.trim(), AUTOPILOT_ACTOR);
      ids.push(s.shotId);
    }
    out.shotIds = ids;
  }
  if (general) {
    if (!a.mediaId) throw new GateError('חסר הסרטון לתיקון', 400);
    const issues: QualityIssue[] = [{ severity: 'fail', issue: general, fix: '', source: 'llm', level: 'edit' }];
    const t = d.agentTask(ctx, pid, { kind: 'edit_fix', input: { mediaId: a.mediaId, round: a.round ?? 1, issues } });
    out.taskId = t.id;
    out.channel = 'agent';
  }
  return out;
}

/**
 * מבצע פעולה. מחזיר נתונים שנשמרים בשורת היומן (decide קורא מהם taskId / runId / missing / scope / channel / shotIds).
 */
export function execute(ctx0: Ctx, run: Run, action: Action, key: string, _logId: string | null, o: ExecOpts = {}): Record<string, unknown> | void {
  const ctx = autoCtx(ctx0, run.id);
  const pid = run.projectId;
  const owner = o.answer && o.answer.by !== 'timeout';
  switch (action.do) {
    case 'run.pause':
      updateRun(ctx, run.id, { status: 'paused', reason: action.reason ?? 'הושהה', nextTickAt: null });
      return;
    case 'error.clear': {
      const cur = getRun(ctx, run.id)!;
      const errors = { ...(cur.state.errors ?? {}) };
      const dupes = { ...(cur.state.dupes ?? {}) };
      delete errors[action.key];
      delete dupes[action.key];
      // פעולה שחזרה על מפתח שכבר ביומן: "נסה שוב" מריץ אותה באמת, תחת מפתח חדש
      const rekey = action.rekey ? { ...(cur.state.rekey ?? {}), [action.key]: (cur.state.rekey?.[action.key] ?? 0) + 1 } : cur.state.rekey;
      updateRun(ctx, run.id, { state: { ...cur.state, errors, dupes, lastError: '', ...(action.key === 'tick' ? { tickErrors: 0 } : {}), ...(rekey ? { rekey } : {}) }, nextTickAt: null });
      return;
    }
    case 'mark':
      return { ...action.data };
    case 'policy.set': {
      if (ownerOnlyPatch(action.patch) && o.answer?.by !== 'owner') throw new GateError('את השינוי הזה במדיניות מאשר רק הבעלים', 403, { code: 'owner_only' });
      const cur = getRun(ctx, run.id)!;
      const policy = autopilotPolicySchema.parse({ ...cur.policy, ...action.patch });
      updateRun(ctx, run.id, { policy });
      if (action.patch.route && d.getProject(ctx.db, pid)?.settings.hfRoute !== policy.route) d.setProjectSettings(ctx, pid, { hfRoute: policy.route });
      return { policy: action.patch };
    }
    case 'settings.set':
      d.setProjectSettings(ctx, pid, action.patch);
      return { settings: action.patch };
    case 'brief.complete': {
      const filled = d.applyPreflightSafe(ctx, pid);
      if (!d.getProject(ctx.db, pid)?.briefCompletedAt) d.completeBrief(ctx, pid);
      return { filled };
    }
    case 'concept.propose':
      return enqueue(ctx, run, key, 'concept.propose', { avoid: action.avoid });
    case 'concept.choose': {
      const p = d.getProject(ctx.db, pid)!;
      const c = p.brief.conceptOptions[action.index];
      if (!c) throw new GateError('הכיוון לא נמצא', 404);
      d.updateBrief(ctx, pid, { concept: d.conceptTextOf(c) }, { by: AUTOPILOT_ACTOR, note: `נבחר כיוון: ${c.title}` });
      return { title: c.title };
    }
    case 'script.generate':
      return enqueue(ctx, run, key, 'script.generate', {});
    case 'script.rewrite':
      return enqueue(ctx, run, key, 'script.revise', { baseVersionId: action.versionId, feedback: action.note.trim(), mode: 'rewrite' });
    case 'script.improve':
      return enqueue(ctx, run, key, 'script.revise', { baseVersionId: action.versionId, feedback: action.note.trim(), improveBy: 'openai' });
    case 'script.changes': {
      const note = answerNote(o.answer);
      if (!note) throw new GateError('צריך לכתוב מה לשנות בתסריט', 400);
      d.requestScriptChanges(ctx, action.versionId, { from: action.from, note, by: action.from === 'client' ? run.policy.approver || undefined : undefined });
      return enqueue(ctx, run, key, 'script.revise', { baseVersionId: action.versionId, feedback: note, improveBy: 'openai' });
    }
    case 'script.approve':
      d.approveScriptInternal(ctx, action.versionId, action.note ?? '');
      return { versionId: action.versionId };
    case 'script.choose':
      d.chooseFinalScript(ctx, action.versionId);
      return { versionId: action.versionId };
    case 'script.client':
      if (o.answer?.by !== 'owner') throw new GateError('אישור לקוח נרשם רק מתשובה שלך', 409);
      d.recordClientApproval(ctx, action.versionId, { approvedBy: run.policy.approver || 'הלקוח', note: answerNote(o.answer) });
      return { versionId: action.versionId };
    case 'voice.generate': {
      const m = d.generateVoiceover(ctx, pid, { note: action.note ?? answerNote(o.answer), respell: action.respell ?? [] }, AUTOPILOT_ACTOR);
      return { mediaId: m.id };
    }
    case 'voice.qa':
      return d.requestVoiceQa(ctx, action.mediaId);
    case 'voice.pick':
      d.pickVersion(ctx, action.mediaId);
      return { mediaId: action.mediaId, ...(action.provisional ? { provisional: true } : {}) };
    case 'storyboard.generate':
      return enqueue(ctx, run, key, 'storyboard.generate', { scriptVersionId: action.versionId, allowInternalApproved: true, ...(action.notes ? { notes: action.notes } : {}) });
    case 'storyboard.qa': {
      const r = d.requestStoryboardQa(ctx, pid);
      // לא נכנסה בדיקה לתור ואין דוח ודאי (למשל נגמרו הבדיקות לגרסה הזאת של הלוח): אומרים, לא רושמים ניסיון ריק
      if (!r.jobId && (!r.report || r.report.verdict === 'unsure'))
        throw new GateError('בדיקת הסטורי בורד לא נכנסה לתור: נגמרו הבדיקות האוטומטיות לגרסה הזאת של הלוח. ערוך את הלוח או אשר אותו בעצמך', 409, { code: 'qa_limit' });
      return { jobId: r.jobId, reportId: r.report?.id ?? null };
    }
    case 'storyboard.fix': {
      // תיקון סטורי בורד משנה את השוט ופוסל את התמונה שכבר אושרה: הטייס לא שולח את זה לבד.
      // מותר רק מהערות שהבעלים עצמו כתב, או מתשובה שלו ("לתקן") על השוטים האלה
      if (!action.fromOwner && !(action.approved && o.answer?.by === 'owner')) {
        const { latest } = d.latestMedia(ctx, pid);
        const locked = action.items.filter((i) => latest.get(`frame:${i.shotId}`)?.status === 'approved');
        if (locked.length) throw new GateError('יש תמונה מאושרת לשוט: תיקון סטורי בורד רק באישור שלך', 409, { code: 'approved_frame', shotIds: locked.map((i) => i.shotId) });
      }
      const jobs = action.items.map((i) => d.requestShotFix(ctx, i.shotId, i.note).jobId);
      // ההערות נשמרות ביומן: הערה שהטייס עצמו כתב היא לא "הערה של הבעלים" גם אם התיקון נכשל
      return { shotIds: action.items.map((i) => i.shotId), jobs, notes: action.items.map((i) => ({ shotId: i.shotId, note: i.note })) };
    }
    case 'storyboard.approve':
      d.approveStoryboard(ctx, pid, owner ? answerNote(o.answer) : '');
      return;
    case 'agent': {
      // בתמונות לא שולחים shotIds: זה מעביר את ההוראות למצב תיקון מהיר. שוטים שנפסלו נושאים את ההערה שלהם
      const sendIds = action.shotIds?.length && !(action.kind === 'hf_unlimited' && action.stage === 'images') ? action.shotIds : undefined;
      const t = d.agentTask(ctx, pid, {
        kind: action.kind,
        stage: action.stage,
        scope: action.scope,
        note: action.note ?? (owner ? answerNote(o.answer) : ''),
        shotIds: sendIds,
        group: action.group,
        model: action.model,
        input: action.input,
      });
      return { taskId: t.id, channel: 'agent', scope: action.scope ?? 'all', missing: action.track ?? missingOf(o.snap, action.stage, action.kind, action.shotIds) };
    }
    case 'hf': {
      // השער (guardSpend) רץ בתוך requestHfRun באותה טרנזקציה: תקרה, יומי, ג'וב יקר, מודל של הבעלים, מסלול
      const r = d.requestHfRun(ctx, pid, action.stage, action.scope, {
        shotIds: action.shotIds,
        group: action.group,
        model: action.model,
        custom: action.custom,
        resolution: action.resolution,
        faceResolution: action.faceResolution,
        by: AUTOPILOT_ACTOR,
      });
      return { runId: r.id, channel: 'hf', scope: action.scope, missing: action.track ?? missingOf(o.snap, action.stage, 'hf', action.shotIds), credits: r.credits };
    }
    case 'media.redo': {
      mustExternal(ctx, pid);
      const ids: string[] = [];
      for (const it of action.items) {
        const m = d.getMedia(ctx.db, it.mediaId);
        if (!m || m.status === 'generating') continue;
        d.regenerateItem(ctx, it.mediaId, it.note, AUTOPILOT_ACTOR);
        ids.push(it.shotId);
      }
      return { shotIds: ids };
    }
    case 'realism.apply': {
      if (o.answer?.by !== 'owner') throw new GateError('את הבחירה במעבר הריאליזם עושה רק הבעלים', 403, { code: 'owner_only' });
      // בחירה לא חוקית נזרקת (השוט נשאר עם ההמלצה), ההערה לשוט נשמרת
      const picks = new Map((o.answer.shots ?? []).map((x) => [x.shotId, { pick: isShotPick(x.pick) ? (x.pick as ShotPick) : undefined, note: x.note?.trim() ?? '' }]));
      const general = answerNote(o.answer);
      const kept: string[] = [];
      const redone: string[] = [];
      const reanimate: string[] = [];
      for (const it of action.items) {
        const m = d.getMedia(ctx.db, it.mediaId);
        if (!m || m.projectId !== pid || m.status === 'generating') continue;
        const chosen = picks.get(it.shotId);
        const pick: ShotPick = action.all ?? chosen?.pick ?? it.verdict;
        if (pick === 'keep') {
          d.setMediaRealism(ctx, it.mediaId, { decision: 'keep' });
          kept.push(it.shotId);
          continue;
        }
        mustExternal(ctx, pid);
        d.setMediaRealism(ctx, it.mediaId, { decision: pick });
        const extra = [chosen?.note, general].filter(Boolean).join(' · ');
        const head = pick === 'upgrade' ? 'שדרוג ריאליזם (עריכה של התמונה הזו, אותה קומפוזיציה)' : 'תמונה חדשה לשוט (ריאליזם)';
        d.regenerateItem(ctx, it.mediaId, `${head}: ${it.proposal}${extra ? ` · ${extra}` : ''}`.slice(0, 2000), AUTOPILOT_ACTOR);
        // ההנפשה (וקליפ הליפסינק) נוצרו מהתמונה הישנה: נפסלים, ושלב ההנפשה ייצר אותם מחדש מהתמונה החדשה
        const motion = d.invalidateShotMotion(ctx, pid, it.shotId, 'התמונה הוחלפה במעבר ריאליזם: ההנפשה תיווצר מחדש מהתמונה החדשה', AUTOPILOT_ACTOR);
        if (motion.length) reanimate.push(it.shotId);
        redone.push(it.shotId);
      }
      // realismShots ולא shotIds: בחירה של הבעלים לא נספרת בניסיונות התיקון של השוט
      return { realismShots: redone, kept, ...(reanimate.length ? { reanimate } : {}) };
    }
    case 'lipsync.segments':
      return enqueue(ctx, run, key, 'vo.segment', { voMediaId: action.voMediaId, shotIds: action.shotIds });
    case 'media.accept': {
      // טייק שהבעלים מחק אחרי שהשאלה נשאלה: אין מה לקבל, ולא מפילים בגללו את כל התשובה
      const ids = action.mediaIds.filter((id) => d.getMedia(ctx.db, id));
      for (const id of ids) {
        if (owner) d.setMediaQa(ctx, id, { verdict: 'pass', note: 'accepted by owner' });
        else d.setItemApproval(ctx, id, true);
      }
      return { mediaIds: ids };
    }
    case 'shots.model': {
      const img = defaultImageModel(ctx, pid);
      const vid = defaultVideoModel(ctx, pid);
      const changed = d.setShotModels(ctx, action.shotIds, (s) => ({
        ...(!isCodeMotionShot(s) && !isGenerativeShot(s, 'frame') ? { imageModel: img } : {}),
        ...(isOwnerOnlyModel(s.animationModel) || (!isCodeMotionShot(s) && !isGenerativeShot(s, 'clip')) ? { animationModel: vid } : {}),
      }));
      return { shotIds: action.shotIds, changed };
    }
    case 'alert':
      d.needsOwner(ctx, { projectId: pid, text: action.text, by: ALERT_BY, link: `/projects/${pid}/autopilot` });
      return;
    case 'stage.approve': {
      if (action.stage === 'editing' && !owner) throw new GateError('את הסרטון הסופי מאשר רק הבעלים', 409);
      const actor = owner ? `${ctx0.config.ownerName} (בטייס)` : AUTOPILOT_ACTOR;
      // תמיד דרך autoCtx: שלב תמונות / הנפשה עם פריט שלא עבר בדיקה ולא אושר — נזרק, גם בתשובה וגם ב-timeout
      d.approveStage(ctx, pid, action.stage, action.note ?? (owner ? answerNote(o.answer) : ''), actor);
      return { stage: action.stage };
    }
    case 'music.request': {
      const m = d.requestMusic(ctx, pid, AUTOPILOT_ACTOR);
      return { mediaId: m?.id ?? null };
    }
    case 'sfx.request':
      return d.requestSfx(ctx, pid);
    case 'edit.request': {
      // "לרנדר בכל זאת" אחרי ממצא בתוכנית = force, רק כשהבעלים ענה כך על אותה חתימה
      const force = d.answeredRender(ctx, run.id, action.sig);
      const r = d.requestEdit(ctx, pid, { note: action.note, by: 'autopilot', force });
      return { editId: r.id, requestedAt: r.requestedAt, force };
    }
    case 'edit.fix': {
      const t = d.agentTask(ctx, pid, { kind: 'edit_fix', input: { mediaId: action.mediaId, round: action.round, issues: action.issues } });
      return { taskId: t.id, channel: 'agent' };
    }
    case 'answer.fix':
      return answerFix(ctx, run, action, o);
  }
}

export const ALERT_BY = 'הטייס';
