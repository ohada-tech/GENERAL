/** תמונת המצב שממנה הטייס מחליט: נתונים בלבד. החלקים הכבדים נטענים רק כשההחלטה ניגשת אליהם (getters). */
import {
  CONCEPT_MIN_AVG,
  conceptAvg,
  conceptText,
  hasCharacter,
  hfImageCredits,
  hfVideoCredits,
  isCodeMotionShot,
  isFaceShot,
  isGenerativeShot,
  isOwnerOnlyModel,
  validateBrief,
  videoModelForShot,
  type Media,
  type Shot,
} from '@apos/shared';
import { autoCtx, type Ctx } from '../../context.js';
import { stopsOff } from '../autopilot-stops.js';
import { LIPSYNC_PRICE_MARK } from '../hf-ledger.js';
import { keyHash } from './decide.js';
import * as d from './deps.js';
import { actionRows, listDecisions } from './store.js';
import type {
  ActionRow,
  BoardSnap,
  Budget,
  ConceptSnap,
  EditSnap,
  FinalSnap,
  HfLite,
  LipsyncItem,
  LipsyncSnap,
  LookSnap,
  Run,
  ScriptCheck,
  ScriptSnap,
  Snap,
  SoundSnap,
  StageItem,
  StageSnap,
  TaskLite,
  VoiceSnap,
} from './types.js';
import type { WorkerName } from '../worker-beats.js';

/** getter שמחושב פעם אחת */
function lazy<T extends object, K extends string, V>(o: T, key: K, fn: () => V): T & { readonly [k in K]: V } {
  let done = false;
  let v: V;
  Object.defineProperty(o, key, {
    enumerable: true,
    get() {
      if (!done) {
        v = fn();
        done = true;
      }
      return v;
    },
  });
  return o as T & { readonly [k in K]: V };
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export const toLite = (t: d.AgentTask, runId: string): TaskLite => ({
  id: t.id,
  kind: t.kind,
  stage: t.stage,
  scope: t.scope,
  active: t.outcome === 'active',
  running: t.status === 'running',
  outcome: t.outcome,
  produced: t.produced,
  expected: t.expected,
  blockedBy: t.blockedBy ?? [],
  data: t.data && typeof t.data === 'object' ? t.data : {},
  result: t.result ?? '',
  requestedAt: t.requestedAt,
  finishedAt: t.finishedAt,
  mine: t.autopilotRun === runId,
});

/* ---------- חלקים ---------- */

function conceptSnap(ctx: Ctx, projectId: string): ConceptSnap {
  const b = d.getProject(ctx.db, projectId)!.brief;
  const options = (b.conceptOptions ?? []).map((c) => ({
    title: c.title,
    idea: c.idea,
    avg: conceptAvg(c),
    rejected: !!c.rejected,
    chosen: conceptText(c) === b.concept,
    verdict: c.verdict ?? '',
  }));
  const live = options.filter((o) => !o.rejected);
  const best = live.reduce((a, o) => Math.max(a, o.avg), -1);
  return { text: b.concept ?? '', options, belowBar: !!options.length && best < CONCEPT_MIN_AVG };
}

function scriptSnap(ctx: Ctx, projectId: string): ScriptSnap {
  const versions = d.listScripts(ctx.db, projectId);
  const cache = new Map<string, ReturnType<typeof d.scriptVerdict> | null>();
  const verdictOf = (id: string) => {
    if (!cache.has(id)) {
      try {
        cache.set(id, d.scriptVerdict(ctx, id));
      } catch {
        cache.set(id, null);
      }
    }
    return cache.get(id)!;
  };
  return {
    versions,
    check(versionId: string): ScriptCheck {
      const v = verdictOf(versionId);
      // אין דוח / דוח פגום = לא ודאי (לעולם לא עובר)
      if (!v) return { verdict: 'unsure', score: null, critical: [], issues: [], threshold: 72 };
      return {
        verdict: v.verdict,
        score: v.judged ? v.score : null,
        critical: v.critical,
        issues: [...v.codeIssues.map((i) => i.issue), ...v.unsupported.map((u) => `טענה בלי בסיס: ${u}`)],
        threshold: v.threshold,
      };
    },
    changesNote: (versionId: string) => d.scriptChangesNote(ctx, versionId),
    failNotes: (versionId: string) => {
      const v = verdictOf(versionId);
      return (v?.rewriteNote || v?.reason || '').slice(0, 3500);
    },
  };
}

function voiceSnap(ctx: Ctx, run: Run): VoiceSnap {
  const p = d.getProject(ctx.db, run.projectId)!;
  const text = d.narrationSource(ctx, run.projectId)?.text ?? '';
  const takes = d.voiceoverTakes(ctx, run.projectId).map((m) => {
    const q = d.voiceQaOf(ctx, m.id);
    return {
      mediaId: m.id,
      version: m.version,
      status: m.status,
      current: !!text && d.readsText(m, text),
      manual: m.provider === 'manual',
      qa: q ? { verdict: q.verdict ?? 'unsure', score: Number(q.score) || 0, summary: q.summary ?? '', respell: q.respell ?? [] } : null,
      approved: m.status === 'approved',
      note: m.note ?? '',
    };
  });
  let best: VoiceSnap['best'] = null;
  try {
    best = d.pickVoiceTake(ctx, run.projectId);
  } catch {
    best = null;
  }
  return {
    needed: !!p.brief.voiceoverNeeded,
    configured: d.voiceConfigured(ctx),
    hasVoice: !!(run.policy.voiceId || p.settings.elevenVoiceId),
    textKey: keyHash(text),
    hasScript: !!text.trim(),
    takes,
    best,
  };
}

/** התסריט שהסטורי בורד צריך להיבנות ממנו */
function boardScriptId(ctx: Ctx, run: Run): string {
  const latest = d.listScripts(ctx.db, run.projectId)[0];
  if (latest && (latest.status === 'client_approved' || (latest.status === 'internal_approved' && run.policy.clientApproval === 'skip'))) return latest.id;
  return d.productionScript(ctx, run.projectId)?.id ?? '';
}

function boardSnap(ctx: Ctx, run: Run): BoardSnap {
  const pid = run.projectId;
  const board = d.currentStoryboard(ctx.db, pid);
  const shots = board ? d.listShots(ctx.db, board.id) : [];
  const scriptId = boardScriptId(ctx, run);
  let matchesScript = !!board && board.scriptVersionId === scriptId;
  if (board && !matchesScript && scriptId) {
    // אותו תוכן בגרסה אחרת (למשל "נבחרה כסופית") נחשב אותו תסריט
    const all = d.listScripts(ctx.db, pid);
    const a = all.find((v) => v.id === board.scriptVersionId);
    const b = all.find((v) => v.id === scriptId);
    matchesScript = !!a && !!b && JSON.stringify(a.content) === JSON.stringify(b.content);
  }
  const fixing = [...d.activeShotFixes(ctx, pid)];
  const { latest } = d.latestMedia(ctx, pid);
  const hasMedia = shots.some((s) => ['frame', 'clip'].some((k) => {
    const m = latest.get(`${k}:${s.id}`);
    return !!m && m.status !== 'failed';
  }));
  const qa = d.storyboardQaState(ctx, pid);
  const sameBoard = !!qa && !!board && qa.storyboardId === board.id;
  const handled = d.handledRevisionShots(ctx, pid);
  // תיקונים שהטייס שלח לפי בדיקת הסטורי בורד (storyboard.fix): אם נכשלו, ההערה נשארת על השוט אבל היא לא של הבעלים
  const mine = new Set(
    actionRows(ctx, run.id)
      .filter((a) => a.key.startsWith('storyboard.fix:'))
      .flatMap((a) => (Array.isArray(a.data.notes) ? (a.data.notes as Array<{ shotId?: unknown; note?: unknown }>) : []))
      .map((n) => `${String(n.shotId)}
${String(n.note ?? '').trim()}`),
  );
  const ownerNotes = shots
    .filter((s) => s.approval === 'needs_revision' && s.revisionNote.trim() && !handled.has(s.id) && !fixing.includes(s.id) && !mine.has(`${s.id}
${s.revisionNote.trim()}`))
    .map((s) => ({ shotId: s.id, number: s.number, note: s.revisionNote.trim() }));
  const approvedFrames = shots.filter((s) => latest.get(`frame:${s.id}`)?.status === 'approved').map((s) => s.id);
  return {
    approvedFrames,
    board,
    shots,
    matchesScript,
    scriptId,
    reopened: d.storyboardEditingAfterApproval(ctx, pid),
    reopenKey: board ? keyHash(d.lastReopen(ctx, pid, board.id)) : '',
    fixing,
    hasMedia,
    artifact: sameBoard ? qa!.artifact : '',
    report: sameBoard && qa!.report ? { verdict: qa!.report.verdict, issues: qa!.report.issues, summary: qa!.report.summary } : null,
    ownerNotes,
  };
}

/** השוטים שההפקה עובדת עליהם: של סטורי בורד מאושר (או שנפתח לעריכה אחרי אישור) */
function productionShots(ctx: Ctx, projectId: string): Shot[] {
  const sb = d.currentStoryboard(ctx.db, projectId);
  if (!sb) return [];
  if (sb.status !== 'approved' && !d.storyboardEditingAfterApproval(ctx, projectId)) return [];
  return d.listShots(ctx.db, sb.id);
}

function lookSnap(ctx: Ctx, projectId: string): LookSnap {
  const sb = d.currentStoryboard(ctx.db, projectId);
  if (!sb) return { needed: false, why: 'אין סטורי בורד' };
  const shots = d.listShots(ctx.db, sb.id).filter((s) => isGenerativeShot(s, 'frame') && hasCharacter(s));
  if (!shots.length) return { needed: false, why: 'אין שוטים עם דמות' };
  const refs = d.listRefsForStoryboard(ctx.db, sb.id).filter((r) => r.status === 'approved');
  const without = shots.filter((s) => !refs.some((r) => r.shotId === s.id));
  if (!without.length) return { needed: false, why: 'לכל שוט עם דמות יש רפרנס מאושר' };
  return { needed: true, why: `שוטים ${without.map((s) => s.number).join(', ')} עם דמות ובלי רפרנס מאושר` };
}

/** אותה הערכה כמו בשער לפני הוצאה (jobBuilder בטייס): הגבוהה מבין אורך השוט והאורך שבאמת נשלח למודל (4–10 שניות) */
function animCredits(model: string, durationSec: number, res: string | null) {
  const d = durationSec || 5;
  return Math.max(hfVideoCredits(model, d, res), hfVideoCredits(model, Math.max(4, Math.min(10, Math.round(d))), res));
}

function stageSnap(ctx: Ctx, projectId: string, stage: 'images' | 'animation'): StageSnap {
  const p = d.getProject(ctx.db, projectId)!;
  const gates = d.listGates(ctx.db, projectId);
  const gate = !!gates[stage]?.approvedAt;
  const kind = stage === 'images' ? 'frame' : 'clip';
  const { all, latest } = d.latestMedia(ctx, projectId);
  // מעבר ריאליזם: שוט שבחרת לשדרג / לייצר מחדש — הטייק החדש שלו עובר QA ותחנת תמונות, לא עוד סבב ריאליזם
  const followup = new Set(
    stage === 'images'
      ? all.filter((m) => m.kind === 'frame' && m.shotId && ['upgrade', 'redo'].includes(d.realismOf(m)?.decision ?? '')).map((m) => m.shotId!)
      : [],
  );
  const items: StageItem[] = productionShots(ctx, projectId).map((s) => {
    const m: Media | undefined = latest.get(`${kind}:${s.id}`);
    const itemKind: StageItem['kind'] = isCodeMotionShot(s) ? 'motion' : isGenerativeShot(s, kind) ? 'gen' : 'manual';
    const face = isFaceShot(s);
    const qa = m ? (d.mediaParams(m).qa as { verdict?: string; note?: string } | undefined) : undefined;
    const verdict = qa?.verdict === 'pass' || qa?.verdict === 'fail' || qa?.verdict === 'unsure' ? qa.verdict : null;
    const credits =
      itemKind !== 'gen'
        ? 0
        : stage === 'images'
          ? hfImageCredits(p.settings.imageModel)
          : animCredits(videoModelForShot(s.animationModel, p.settings.videoModel).id, s.durationSec, face ? '1080p' : null);
    return {
      shotId: s.id,
      number: s.number,
      durationSec: s.durationSec,
      kind: itemKind,
      face,
      ownerOnly: stage === 'animation' && itemKind === 'gen' && isOwnerOnlyModel(s.animationModel),
      mediaId: m?.id ?? null,
      status: (m?.status as StageItem['status']) ?? null,
      manual: m?.provider === 'manual',
      qa: m?.status === 'ready' || m?.status === 'approved' ? verdict : null,
      qaNote: str(qa?.note) || m?.note || '',
      credits,
      ...(stage === 'images' ? realismItem(m, followup.has(s.id) && !!m && !d.realismOf(m)) : {}),
    };
  });
  return { gate, items };
}

/** הריאליזם של התמונה הנוכחית. followup = הטייק נוצר מבחירה במעבר ריאליזם */
function realismItem(m: Media | undefined, followup: boolean): Pick<StageItem, 'realism' | 'realismFollowup'> {
  const r = m ? d.realismOf(m) : null;
  return {
    realism: r ? { verdict: r.verdict, severity: r.severity, issues: r.issues, proposal: r.proposal, decision: r.decision ?? null } : null,
    realismFollowup: followup,
  };
}

/** שוטי הליפסינק: התמונה, קטע הקריינות והטייק האחרון של כל אחד */
function lipsyncSnap(ctx: Ctx, projectId: string): LipsyncSnap {
  const { latest } = d.latestMedia(ctx, projectId);
  const items: LipsyncItem[] = productionShots(ctx, projectId)
    .filter((s) => s.lipsync)
    .map((s) => {
      const frame = latest.get(`frame:${s.id}`);
      const seg = latest.get(`vo_segment:${s.id}`);
      const m = latest.get(`lipsync:${s.id}`);
      const qa = m ? (d.mediaParams(m).qa as { verdict?: string; note?: string } | undefined) : undefined;
      const verdict = qa?.verdict === 'pass' || qa?.verdict === 'fail' || qa?.verdict === 'unsure' ? qa.verdict : null;
      return {
        shotId: s.id,
        number: s.number,
        face: isFaceShot(s),
        frameOk: frame?.status === 'approved',
        segment: seg && seg.status !== 'failed' && seg.status !== 'rejected' ? { mediaId: seg.id, status: seg.status, voTake: str(d.mediaParams(seg).voTake) } : null,
        mediaId: m?.id ?? null,
        status: (m?.status as LipsyncItem['status']) ?? null,
        qa: m?.status === 'ready' || m?.status === 'approved' ? verdict : null,
        qaNote: str(qa?.note) || m?.note || '',
        manual: m?.provider === 'manual',
      };
    });
  return { items, price: lipsyncRefusedPrice(ctx, projectId) };
}

/** ההרצה האחרונה של ליפסינק נגמרה, ופריט בה נחסם כי Intone עולה יותר ממה שאושר לשוט: המחיר הגבוה ביותר שנמדד */
function lipsyncRefusedPrice(ctx: Ctx, projectId: string): number | null {
  const run = ctx.db.prepare("SELECT id, status FROM hf_runs WHERE project_id = ? AND stage = 'lipsync' ORDER BY requested_at DESC, rowid DESC LIMIT 1").get(projectId) as
    | { id: string; status: string }
    | undefined;
  if (!run || run.status === 'queued' || run.status === 'running') return null;
  const rows = ctx.db.prepare("SELECT error FROM hf_run_items WHERE run_id = ? AND status != 'done'").all(run.id) as Array<{ error: string | null }>;
  const prices = rows.map((r) => Number(LIPSYNC_PRICE_MARK.exec(r.error ?? '')?.[1])).filter((n) => Number.isFinite(n) && n > 0);
  return prices.length ? Math.max(...prices) : null;
}

function soundSnap(ctx: Ctx, projectId: string): SoundSnap {
  const p = d.getProject(ctx.db, projectId)!;
  const gates = d.listGates(ctx.db, projectId);
  const music = d.listMedia(ctx.db, projectId, 'music');
  const live = music.find((m) => m.status === 'approved') ?? music.find((m) => m.status === 'ready' || m.status === 'generating') ?? null;
  const failed = music.find((m) => m.status === 'failed');
  const job = d.listJobs(ctx.db, projectId, 100).find((j) => j.type === 'music.generate');
  let sfx: SoundSnap['sfx'] = [];
  try {
    sfx = d.soundEffects(ctx, projectId).map((x) => ({ id: x.id, status: x.status }));
  } catch {
    sfx = [];
  }
  return {
    musicOn: !!p.settings.music,
    music: live ? { mediaId: live.id, status: live.status } : null,
    musicFailed: (failed?.error ?? '') || (job?.status === 'failed' ? (job.lastError ?? '') : ''),
    sfx,
    gate: !!gates.audio?.approvedAt,
  };
}

function editSnap(ctx: Ctx, projectId: string): EditSnap {
  const gates = d.listGates(ctx.db, projectId);
  const plan = d.editPlan(ctx, projectId);
  const last = d.lastEdit(ctx, projectId);
  const final = d.lastFinal(ctx, projectId);
  return {
    sig: plan.sig,
    missing: plan.missing,
    fails: plan.issues.filter((i) => i.severity === 'fail').map((i) => i.message),
    last: last ? { id: last.id, status: last.status, mediaId: last.mediaId, error: last.error, round: last.round, requestedAt: last.requestedAt, stage: last.stage } : null,
    gate: !!gates.editing?.approvedAt,
    final: final && final.mediaId ? { mediaId: final.mediaId, editId: final.id, status: final.status, requestedAt: final.requestedAt } : null,
  };
}

function finalSnap(ctx: Ctx, projectId: string, mediaId: string | null): FinalSnap {
  if (!mediaId) return { report: null };
  const r = d.latestQuality(ctx, projectId, 'final', mediaId);
  return { report: r ? { verdict: r.verdict, issues: r.issues, summary: r.summary, score: r.score } : null };
}

function hfLite(ctx: Ctx, projectId: string, runId: string): HfLite[] {
  return d.hfRunsOf(ctx, projectId).map((r) => ({
    id: r.id,
    stage: r.stage,
    scope: r.scope,
    status: r.status,
    active: r.status === 'queued' || r.status === 'running',
    total: r.total,
    done: r.done,
    credits: r.credits,
    error: r.error,
    requestedAt: r.requestedAt,
    mine: r.autopilotRun === runId,
  }));
}

function budgetOf(ctx: Ctx, run: Run): Budget {
  // אותו חשבון שהשער לפני הוצאה (guardSpend) עושה: כל ההוצאה של הפרויקט מול התקרה
  const spent = d.spentCredits(ctx, { projectId: run.projectId });
  const cap = run.policy.capCredits;
  return { cap, spent, left: Math.max(0, cap - spent), daily: run.policy.dailyCredits, today: d.spentCredits(ctx, { projectId: run.projectId, day: true }) };
}

/* ---------- התמונה ---------- */

export function buildSnap(ctx0: Ctx, run: Run): Snap {
  const ctx = autoCtx(ctx0, run.id);
  const pid = run.projectId;
  const project = d.getProject(ctx.db, pid);
  if (!project) throw new Error('הפרויקט לא נמצא');
  const now = ctx.now().getTime();
  const lastOwner = d.lastOwnerActionAt(ctx, pid);
  const workers = Object.fromEntries(d.workerBeats(ctx).map((b) => [b.name, b.online])) as Record<WorkerName, boolean>;
  const actions: ActionRow[] = actionRows(ctx, run.id);
  const base = {
    now,
    run,
    policy: run.policy,
    project,
    actions,
    decisions: listDecisions(ctx, run.id),
    workers,
    jobs: d.listJobs(ctx.db, pid, 100),
    ownerIdleSec: lastOwner ? Math.max(0, Math.round((now - Date.parse(lastOwner)) / 1000)) : null,
    budget: budgetOf(ctx, run),
    kieReady: d.kieConfigured(ctx),
    stopsOff: stopsOff(ctx),
  };
  const s1 = lazy(base, 'briefMissing', () => validateBrief(project.brief).missingRequired.map((m) => ({ field: String(m.field), label: m.label })));
  const s2 = lazy(s1, 'concept', () => conceptSnap(ctx, pid));
  const s3 = lazy(s2, 'script', () => scriptSnap(ctx, pid));
  const s4 = lazy(s3, 'voice', () => voiceSnap(ctx, run));
  const s5 = lazy(s4, 'storyboard', () => boardSnap(ctx, run));
  const s6 = lazy(s5, 'look', () => lookSnap(ctx, pid));
  const s7 = lazy(s6, 'images', () => stageSnap(ctx, pid, 'images'));
  const s8 = lazy(s7, 'animation', () => stageSnap(ctx, pid, 'animation'));
  const s8b = lazy(s8, 'lipsync', () => lipsyncSnap(ctx, pid));
  const s9 = lazy(s8b, 'sound', () => soundSnap(ctx, pid));
  const s10 = lazy(s9, 'edit', () => editSnap(ctx, pid));
  const s11 = lazy(s10, 'final', () => finalSnap(ctx, pid, s10.edit.final?.mediaId ?? null));
  const s12 = lazy(s11, 'tasks', () => d.listTasks(ctx, pid).map((t) => toLite(t as d.AgentTask, run.id)));
  const s13 = lazy(s12, 'hf', () => hfLite(ctx, pid, run.id));
  return s13 as Snap;
}
