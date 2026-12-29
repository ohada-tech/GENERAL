/**
 * מטפלי משימות. כל מטפל מחולק לשניים:
 * - run: עבודה אסינכרונית מול ספק (ללא כתיבה ל-DB).
 * - persist: כתיבת התוצר בטרנזקציה, רק אם המשימה עדיין פעילה (לא בוטלה בזמן הריצה).
 */
import { shotFieldsSchema, versionLabel, type Job, type JobType, type ScriptContent, type Shot, type ShotFields } from '@apos/shared';
import { GateError, type Ctx } from '../context.js';
import { json, uid } from '../db/db.js';
import { getProject, getScript, getShot, getStoryboard, listRefsForStoryboard, listShots, nextScriptVersion } from '../db/repo.js';
import { SHOT_REVISE_JSON_SCHEMA, shotCreateSystemPrompt, shotReviseSystemPrompt, shotReviseUserPrompt } from '../providers/prompts.js';
import type { GenResult, ScriptDraft, TextProvider } from '../providers/types.js';
import { ProviderError } from '../providers/types.js';
import { emit } from '../workflow/events.js';
import { finishFixBatch } from '../workflow/commands.js';
import { MEDIA_HANDLERS } from './media.js';
import { applyDistilled, DISTILL_SCHEMA, distillPrompts, lessonsFor, type LessonArea } from '../services/learning.js';
import { playbookFor } from '../services/knowledge.js';
import { dnaContext, lessonsBesideDna } from '../services/dna.js';
import { STUDIO_HANDLERS } from './studio.js';
import { lockToTargets, scopeLabel, targetScenes } from '../workflow/revision-scope.js';
import { improveScript, type JsonCapableProvider } from '../providers/collab.js';
import type { FeedbackReview } from '../services/client-feedback.js';
import { runFeedbackReview, saveReview } from '../services/feedback-review.js';
import { requestNewShotImage } from '../services/actions.js';
import { closeClientEditAlerts } from '../services/client-edits.js';
import { runCreativePipeline, runFastScript } from '../services/creative.js';
import { needsOwner, resolveAttention } from '../services/attention.js';
import { saveScriptQuality } from '../services/script-calibrate.js';
import { QA_STAGES, type QaReport } from '@apos/shared';

const AREAS_FOR: Record<'script' | 'storyboard', LessonArea[]> = {
  script: ['script', 'audio', 'general'],
  storyboard: ['storyboard', 'image', 'motion', 'general'],
};

export interface JobHandler<R = unknown> {
  run(ctx: Ctx, job: Job): Promise<R>;
  persist(ctx: Ctx, job: Job, result: R): Record<string, unknown>;
  /** נקרא כשהמשימה נכשלה סופית (בלי ניסיונות נוספים) */
  onFinalFail?(ctx: Ctx, job: Job, err: unknown): void;
}

export function textProviderFor(ctx: Ctx, projectId: string): { provider: TextProvider; model?: string } {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new GateError('הפרויקט נמחק');
  // אוהד: Claude לא כותב קופי — "Claude כותב" ו"Claude בלבד" עוברים לשיתוף שבו ChatGPT כותב ו-Claude עובד רק על הוויזואל
  const key = project.settings.textProvider === 'claude' ? 'collab' : project.settings.textProvider;
  const provider = ctx.providers.text[key];
  if (!provider) throw new ProviderError(`ספק טקסט לא מוכר: ${project.settings.textProvider}`, false, 'unknown_provider');
  return { provider, model: project.settings.textModel || undefined };
}

/** הקשר לכתיבה: האפיון + הכללים שנלמדו + ספר ההפקה (הסקילים) הרלוונטיים למה שנכתב עכשיו */
function projectContext(ctx: Ctx, projectId: string, purpose: 'script' | 'storyboard') {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new GateError('הפרויקט נמחק');
  if (!p.briefCompletedAt) throw new GateError('האפיון לא סומן כמוכן');
  return {
    name: p.name,
    clientName: p.clientName,
    brief: p.brief,
    lessons: lessonsBesideDna(ctx, projectId, lessonsFor(ctx, p.clientName, AREAS_FOR[purpose])),
    playbook: playbookFor(ctx, p.clientName, AREAS_FOR[purpose]),
    ...dnaContext(ctx, projectId, purpose),
  };
}

/** סבב למידה: Claude (או ChatGPT) מזקק את ההערות החדשות לכללים */
const lessonsDistill: JobHandler<{ rows: Array<{ scope: string; area: string; text: string }>; feedbackIds: string[]; model: string }> = {
  async run(ctx) {
    const { system, user, feedbackIds } = distillPrompts(ctx);
    if (!feedbackIds.length) return { rows: [], feedbackIds, model: '' };
    type Jsonish = { name?: string; json?: <T>(n: string, s: object, sys: string, user: string) => Promise<{ data: T; model?: string }> };
    const candidates = [ctx.providers.text.claude, ctx.providers.text.openai].filter((x) => x?.isConfigured()) as unknown as Jsonish[];
    if (!candidates.some((x) => x.json)) throw new ProviderError('אין מנוע כתיבה מחובר (Claude או ChatGPT) — לא ניתן ללמוד מההערות', false, 'not_configured');
    // מנוע בלי קרדיט / כבוי לא מפיל את הלמידה: עוברים לבא בתור, ואם אף אחד לא זמין — דוחים בשקט (ההערות נשארות לא מזוקקות, נכנסות לפרומפט כמו שהן, והסבב הבא ינסה שוב)
    const SOFT = new Set(['insufficient_quota', 'missing_api_key', 'auth', 'bridge_offline', 'bridge_login', 'bridge_timeout', 'rate_limit']);
    for (const p of candidates) {
      if (!p.json) continue;
      try {
        const r = await p.json<{ lessons: Array<{ scope: string; area: string; text: string }> }>('lessons', DISTILL_SCHEMA, system, user);
        if (!Array.isArray(r.data?.lessons)) throw new ProviderError('תשובת הלמידה חזרה בלי רשימת לקחים', true, 'bad_response');
        return { rows: r.data.lessons, feedbackIds, model: r.model ?? '' };
      } catch (e) {
        if (e instanceof ProviderError && SOFT.has(e.code)) continue;
        throw e;
      }
    }
    return { rows: [], feedbackIds: [], model: '' };
  },
  persist(ctx, job, r) {
    if (!r.feedbackIds.length) return { lessons: 0 };
    const n = applyDistilled(ctx, r.rows, r.feedbackIds);
    emit(ctx, {
      projectId: job.projectId,
      type: 'lessons.updated',
      actor: 'system',
      message: `המערכת למדה מ-${r.feedbackIds.length} הערות · ${n} כללים פעילים`,
      payload: { lessons: n, feedback: r.feedbackIds.length },
    });
    return { lessons: n };
  },
};

function insertScriptVersion(
  ctx: Ctx,
  projectId: string,
  draft: GenResult<ScriptDraft>,
  opts: { source: 'ai' | 'ai_revision' | 'demo'; parentId: string | null; changeNote: string; isDemo: boolean },
) {
  const id = uid();
  const content: ScriptContent = {
    title: draft.data.title,
    logline: draft.data.logline,
    scenes: draft.data.scenes.map((s) => ({ id: uid(), ...s })),
    ...(draft.data.qa ? { qa: draft.data.qa } : {}),
  };
  const { version, major, minor } = nextScriptVersion(ctx.db, projectId, opts.parentId, content);
  const label = versionLabel(major, minor);
  ctx.db
    .prepare(
      `INSERT INTO script_versions (id, project_id, version, major, minor, parent_id, source, provider, model, status, content, change_note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
    )
    .run(
      id,
      projectId,
      version,
      major,
      minor,
      opts.parentId,
      opts.isDemo ? 'demo' : opts.source,
      draft.provider,
      draft.model,
      json(content),
      draft.reviewNotes?.length ? `${opts.changeNote}: ${draft.reviewNotes.slice(0, 3).join(' · ')}` : opts.changeNote,
      draft.provider,
      ctx.now().toISOString(),
    );
  emit(ctx, {
    projectId,
    type: 'script.version_created',
    actor: draft.provider,
    message: `נוצרה טיוטת תסריט v${label} (${opts.isDemo ? 'DEMO — ללא AI' : draft.provider === 'collab' ? draft.model : `${draft.provider} · ${draft.model}`})${draft.reviewNotes?.length ? ` · הערות הביקורת: ${draft.reviewNotes.join(' · ')}` : ''}`,
    payload: {
      scriptVersionId: id,
      version,
      label,
      source: opts.source,
      sourceLabel: opts.isDemo ? 'תוכן הדגמה' : draft.provider === 'collab' ? draft.model : `${draft.provider} · ${draft.model}`,
      usage: draft.usage ?? null,
      reviewNotes: draft.reviewNotes ?? [],
    },
  });
  return { scriptVersionId: id, version, label, model: draft.model, provider: draft.provider };
}

type ScriptRun = { draft: GenResult<ScriptDraft>; isDemo: boolean; steps?: string[] };

/**
 * התהליך הקריאייטיבי המלא (הבנת מוצר → כיוונים → כתיבה → QA) רץ כשיש ChatGPT ולא במצב הדגמה.
 * Claude נכנס רק בסוף, לוויזואל — ורק במצב שיתוף.
 */
function creativeRoute(ctx: Ctx, projectId: string): { visualBy: TextProvider | null } | null {
  const { provider } = textProviderFor(ctx, projectId);
  const gpt = ctx.providers.text.openai as (TextProvider & { text?: unknown; json?: unknown }) | undefined;
  if (provider.isDemo || !gpt?.isConfigured() || typeof gpt.text !== 'function' || typeof gpt.json !== 'function') return null;
  return { visualBy: provider.id === 'collab' ? (ctx.providers.text.claude ?? null) : null };
}

/**
 * דוח איכות מכויל (עובר / לא עובר / לא ידוע) לגרסה שנשפטה כבר בזמן הכתיבה, כדי שהטייס יקרא הכרעה ולא ציון גולמי.
 * בלי קריאה למודל: רק הדוח של השופט שכבר שמור בגרסה, מול הרף והבדיקות בקוד. אידמפוטנטי (דוח זהה לא נשמר פעמיים).
 * גרסה שלא נשפטה (שיפור ידני, הדגמה) נשארת "לא ידוע" עד שמבקשים לה בדיקה (requestScriptQa).
 * תקלה כאן לא מפילה את שמירת הגרסה.
 */
function scriptQualityReport(ctx: Ctx, scriptVersionId: string) {
  try {
    saveScriptQuality(ctx, scriptVersionId);
  } catch {
    /* הדוח יחושב שוב בבקשת בדיקה */
  }
}

/** גרסה שנכתבה ב"⚡ מהיר": בלי סבבי QA — הבדיקה רצה כשפותחים אותה */
const FAST_NOTE = ' · ⚡ מהיר, בלי סבבי QA';

/** הערת הגרסה + עצירה ובקשת החלטה כשה-QA לא עבר אחרי סבבי התיקון */
function qaNote(qa?: QaReport) {
  if (!qa) return '';
  return qa.passed ? ` · QA ${qa.total}/100 ✓` : ` · QA ${qa.total}/100 — לא עבר אחרי ${qa.rounds} סבבים (${QA_STAGES[qa.failStage as keyof typeof QA_STAGES] ?? qa.failStage})`;
}
function flagIfStuck(ctx: Ctx, projectId: string, label: string, qa?: QaReport) {
  // גרסה חדשה מחליפה את דוחות ה-QA הקודמים של הפרויקט ב"מחכה לך"
  resolveAttention(ctx, { projectId, titlePrefix: '⏳ ChatGPT QA' });
  if (!qa?.needsOwner) return;
  const left = [...qa.critical, ...qa.unsupportedClaims.map((c) => `טענה לא מבוססת: ${c}`), ...qa.fixes].slice(0, 3).join(' · ');
  needsOwner(ctx, {
    projectId,
    by: 'ChatGPT QA',
    text: `תסריט v${label} לא עבר QA (${qa.total}/100) אחרי ${qa.rounds} סבבים — צריך החלטה שלך. מה נשאר: ${left || 'ראה דוח ה-QA בגרסה'}`,
    link: `/projects/${projectId}`,
  });
}

const scriptGenerate: JobHandler<ScriptRun> = {
  async run(ctx, job) {
    const pc = projectContext(ctx, job.projectId, 'script');
    const route = creativeRoute(ctx, job.projectId);
    if (route) {
      const r = job.payload.fast === true ? await runFastScript(ctx, job.projectId) : await runCreativePipeline(ctx, job.projectId, route);
      return { draft: r.draft, isDemo: false, steps: r.steps };
    }
    const { provider, model } = textProviderFor(ctx, job.projectId);
    const draft = await provider.generateScript(pc, { model });
    return { draft, isDemo: provider.isDemo };
  },
  persist(ctx, job, r) {
    const out = insertScriptVersion(ctx, job.projectId, r.draft, {
      source: 'ai',
      parentId: null,
      changeNote: `טיוטה ראשונה מהאפיון${job.payload.fast === true ? FAST_NOTE : qaNote(r.draft.data.qa)}`,
      isDemo: r.isDemo,
    });
    scriptQualityReport(ctx, out.scriptVersionId);
    flagIfStuck(ctx, job.projectId, out.label, r.draft.data.qa);
    return out;
  },
};

const scriptRevise: JobHandler<ScriptRun & { baseId: string; feedback: string; targets?: number[]; improveBy?: 'openai' | 'claude'; rewrite?: boolean }> = {
  async run(ctx, job) {
    const baseId = String(job.payload.baseVersionId ?? '');
    const feedback = String(job.payload.feedback ?? '');
    const base = getScript(ctx.db, baseId);
    if (!base) throw new GateError('גרסת הבסיס לא נמצאה');
    const pc = projectContext(ctx, job.projectId, 'script');
    if (job.payload.mode === 'rewrite') {
      const route = creativeRoute(ctx, job.projectId);
      if (!route) throw new ProviderError('כתיבה מחדש דורשת ChatGPT מחובר (לא במצב הדגמה)', false, 'not_configured');
      const r =
        job.payload.fast === true
          ? await runFastScript(ctx, job.projectId, { rewriteNotes: feedback })
          : await runCreativePipeline(ctx, job.projectId, { ...route, rewriteNotes: feedback });
      return { draft: r.draft, isDemo: false, baseId, feedback, targets: [], rewrite: true, steps: r.steps };
    }
    const improveBy = job.payload.improveBy as 'openai' | 'claude' | undefined;
    if (improveBy) {
      const reviewer = ctx.providers.text[improveBy] as unknown as JsonCapableProvider | undefined;
      if (!reviewer?.json) throw new ProviderError('המודל לא זמין לשיפור', false, 'unknown_provider');
      const targets = feedback ? targetScenes(base.content, feedback) : [];
      // מסמך מצורף נכנס להנחיה, אבל לא קובע אילו סצנות נעולות (רק ההנחיה עצמה)
      const docText = typeof job.payload.docText === 'string' ? job.payload.docText : '';
      const withDoc = docText
        ? `${feedback || 'שפר את התסריט לפי המסמך המצורף.'}\n\nמסמך מצורף (${String(job.payload.docName ?? 'מסמך')}) — חומר רקע להנחיה:\n${docText}`
        : feedback;
      const draft = await improveScript(reviewer, pc, base.content, withDoc);
      if (targets.length) draft.data = lockToTargets(base.content, draft.data, targets);
      return { draft, isDemo: false, baseId, feedback, targets, improveBy };
    }
    const { provider, model } = textProviderFor(ctx, job.projectId);
    // הערה שמצטטת שורות / מציינת סצנות = תיקון ממוקד: רק הן משתנות, וזה נאכף בקוד ולא רק בפרומפט
    // ייבוא הערות לקוח מגיע עם סצנות מחושבות מראש (ריק = הערה כללית, בלי נעילה)
    const targets = Array.isArray(job.payload.targets) ? (job.payload.targets as number[]) : targetScenes(base.content, feedback);
    const scoped = targets.length
      ? `${feedback}\n\nSCOPE (mandatory): change ONLY scene${targets.length > 1 ? 's' : ''} ${targets.map((i) => i + 1).join(', ')} (1-based). Every other scene, the title and the logline must stay exactly as they are.`
      : feedback;
    const draft = await provider.reviseScript(pc, base.content, scoped, { model });
    if (targets.length) draft.data = lockToTargets(base.content, draft.data, targets);
    return { draft, isDemo: provider.isDemo, baseId, feedback, targets };
  },
  persist(ctx, job, r) {
    const base = getScript(ctx.db, r.baseId);
    const scope = scopeLabel(r.targets ?? []);
    const who = r.improveBy === 'openai' ? 'ChatGPT' : r.improveBy === 'claude' ? 'Claude' : '';
    const fromClient = typeof job.payload.feedbackImportId === 'string' ? job.payload.feedbackImportId : null;
    const out = insertScriptVersion(ctx, job.projectId, r.draft, {
      source: 'ai_revision',
      parentId: r.baseId,
      changeNote: fromClient
        ? `תיקון לפי הערות הלקוח (${Number(job.payload.feedbackCount) || ''} הערות) ל-v${base?.label ?? '?'}${scope ? ` (${scope})` : ''}`
        : r.rewrite
          ? `כתיבה מחדש במקום v${base?.label ?? '?'}${job.payload.fast === true ? FAST_NOTE : qaNote(r.draft.data.qa)}`
          : `${who ? `שיפור ${who}` : 'תיקון'} ל-v${base?.label ?? '?'}${scope ? ` (${scope})` : ''}`,
      isDemo: r.isDemo,
    });
    scriptQualityReport(ctx, out.scriptVersionId);
    flagIfStuck(ctx, job.projectId, out.label, r.draft.data.qa);
    if (fromClient) {
      ctx.db.prepare("UPDATE client_feedback SET result_version_id = ?, status = 'applied' WHERE id = ?").run(out.scriptVersionId, fromClient);
      closeClientEditAlerts(ctx, fromClient);
    }
    return out;
  },
};

type StoryboardRun = {
  scriptVersionId: string;
  shots: ShotFields[];
  reviewNotes?: string[];
  source: 'ai' | 'skeleton' | 'demo';
  provider: string | null;
  model: string | null;
};

const storyboardGenerate: JobHandler<StoryboardRun> = {
  async run(ctx, job) {
    const scriptVersionId = String(job.payload.scriptVersionId ?? '');
    const script = getScript(ctx.db, scriptVersionId);
    if (!script) throw new GateError('גרסת התסריט לא נמצאה');
    // allowInternalApproved: נוצר מהכפתור "סטורי בורד מחדש לתסריט המעודכן" — מספיק אישור פנימי
    const internalOk = !!job.payload.allowInternalApproved && script.status === 'internal_approved';
    if (script.status !== 'client_approved' && !internalOk) {
      throw new GateError('לא ניתן ליצור סטורי בורד לפני אישור לקוח על התסריט');
    }
    const project = getProject(ctx.db, job.projectId)!;
    const defaults = {
      imageModel: project.settings.defaultImageModel,
      animationModel: project.settings.defaultAnimationModel,
    };

    if (project.settings.chatgptScope === 'script_only') {
      // מצב "ChatGPT לתסריט בלבד": שלד שוטים מהסצנות, לעריכה ידנית — ללא קריאה למודל.
      const shots = script.content.scenes.map((s, i) =>
        shotFieldsSchema.parse({
          sceneIndex: i,
          narration: s.narration,
          durationSec: s.estDurationSec,
          action: s.visualAction,
          imageModel: defaults.imageModel,
          animationModel: defaults.animationModel,
        }),
      );
      return { scriptVersionId, shots, source: 'skeleton', provider: null, model: null };
    }

    const notes = String(job.payload.notes ?? '').trim().slice(0, 4000);
    const pc = { ...projectContext(ctx, job.projectId, 'storyboard'), ...(notes ? { rewriteNotes: notes } : {}) };
    // אוהד: את הסטורי בורד עושה Claude בלבד (ChatGPT עוזר בשוטים רק דרך Chrome, מחוץ למערכת). מצב הדגמה נשאר הדגמה.
    const { provider: projectProvider } = textProviderFor(ctx, job.projectId);
    const provider = projectProvider.isDemo ? projectProvider : ctx.providers.text.claude;
    if (!provider?.isConfigured()) throw new ProviderError('את הסטורי בורד עושה Claude בלבד — Claude לא מחובר. חבר אותו בחלון "מפתחות"', false, 'not_configured');
    const res = await provider.generateStoryboard(pc, script.content, defaults);
    return {
      scriptVersionId,
      shots: res.data,
      source: provider.isDemo ? 'demo' : 'ai',
      provider: res.provider,
      model: res.model,
      reviewNotes: res.reviewNotes,
    };
  },
  persist(ctx, job, r) {
    const projectId = job.projectId;
    const ts = ctx.now().toISOString();
    const last = ctx.db.prepare('SELECT MAX(version) AS v FROM storyboards WHERE project_id = ?').get(projectId) as {
      v: number | null;
    };
    const version = (last?.v ?? 0) + 1;
    // גרסאות קודמות נשמרות (superseded) — לא נמחקות
    ctx.db
      .prepare("UPDATE storyboards SET status = 'superseded' WHERE project_id = ? AND status != 'superseded'")
      .run(projectId);
    const id = uid();
    ctx.db
      .prepare(
        `INSERT INTO storyboards (id, project_id, version, script_version_id, source, provider, model, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
      )
      .run(id, projectId, version, r.scriptVersionId, r.source, r.provider, r.model, ts);
    const ins = ctx.db.prepare(
      `INSERT INTO shots (id, storyboard_id, project_id, number, fields, approval, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    );
    r.shots.forEach((s, i) => ins.run(uid(), id, projectId, i + 1, json(s), ts));
    const label =
      r.source === 'skeleton' ? 'שלד שוטים לעריכה ידנית' : r.source === 'demo' ? 'DEMO — ללא AI' : r.provider === 'collab' ? `${r.model}` : `${r.provider} · ${r.model}`;
    emit(ctx, {
      projectId,
      type: 'storyboard.created',
      actor: r.provider ?? 'system',
      message: `נוצר סטורי בורד v${version} עם ${r.shots.length} שוטים (${label})${r.reviewNotes?.length ? ` · הערות הביקורת: ${r.reviewNotes.join(' · ')}` : ''}`,
      payload: { storyboardId: id, version, shotCount: r.shots.length, source: r.source },
    });
    return { storyboardId: id, version, shotCount: r.shots.length, source: r.source };
  },
};

/** דעה של ChatGPT על הערות הלקוח: נשמרת על הייבוא, התסריט לא משתנה */
const feedbackReview: JobHandler<{ importId: string; review: FeedbackReview }> = {
  async run(ctx, job) {
    const importId = String(job.payload.feedbackImportId ?? '');
    const pc = projectContext(ctx, job.projectId, 'script');
    return { importId, review: await runFeedbackReview(ctx, importId, pc) };
  },
  persist(ctx, job, r) {
    saveReview(ctx, r.importId, r.review);
    emit(ctx, {
      projectId: job.projectId,
      type: 'feedback.reviewed',
      actor: 'openai',
      message: `ChatGPT נתן דעה על ${r.review.items?.length ?? 0} הערות לקוח`,
      payload: { feedbackImportId: r.importId },
    });
    return { feedbackImportId: r.importId, items: r.review.items?.length ?? 0 };
  },
  onFinalFail(ctx, job, err) {
    const importId = String(job.payload.feedbackImportId ?? '');
    saveReview(ctx, importId, { status: 'failed', at: ctx.now().toISOString(), error: err instanceof Error ? err.message : String(err) });
  },
};

/** תיקון שוט בודד לפי ההערה של אוהד — Claude מעדכן את השדות הוויזואליים והפרומפטים; הקריינות נשארת */
type ShotReviseRun = { shotId: string; note: string; fields: ShotFields; changed: string[]; by: string };
const shotRevise: JobHandler<ShotReviseRun> = {
  async run(ctx, job) {
    const shotId = String(job.payload.shotId ?? '');
    const note = String(job.payload.note ?? '').trim();
    const create = !!job.payload.create;
    const shot = getShot(ctx.db, shotId);
    if (!shot) throw new GateError('השוט נמחק');
    if (!note) throw new GateError('אין הערה לתיקון');
    const project = getProject(ctx.db, job.projectId)!;
    const defaults = { imageModel: project.settings.defaultImageModel, animationModel: project.settings.defaultAnimationModel };
    const { provider: projectProvider } = textProviderFor(ctx, job.projectId);
    if (projectProvider.isDemo) {
      // מצב הדגמה: בלי AI — ההערה נכנסת לדרישות השוט כדי שיראו שהזרימה עובדת
      if (create) return { shotId, note, fields: shotFieldsSchema.parse({ ...shot, action: note, imagePrompt: note, durationSec: shot.durationSec || 3 }), changed: ['DEMO'], by: 'demo' };
      const fields = shotFieldsSchema.parse({ ...shot, consistencyNotes: [shot.consistencyNotes, `תיקון: ${note}`].filter(Boolean).join('\n') });
      return { shotId, note, fields, changed: ['DEMO — ההערה נוספה לדרישות השוט'], by: 'demo' };
    }
    const claude = ctx.providers.text.claude as (TextProvider & Partial<JsonCapableProvider>) | undefined;
    if (!claude?.isConfigured() || typeof claude.json !== 'function') {
      throw new ProviderError('את תיקון השוטים עושה Claude — Claude לא מחובר. חבר אותו בחלון "מפתחות"', false, 'not_configured');
    }
    const shots = listShots(ctx.db, shot.storyboardId);
    // תמונות שאוהד צירף לתיקון — Claude צריך לדעת עליהן כדי שהפרומפט יפנה אליהן
    const attached = listRefsForStoryboard(ctx.db, shot.storyboardId)
      .filter((x) => x.shotId === shotId && x.category === 'fix' && x.status === 'approved' && x.imageUrl)
      .map((x) => x.description);
    const r = await claude.json<{ shot: unknown; changed: string[] }>(
      'shot_revise',
      SHOT_REVISE_JSON_SCHEMA,
      create ? shotCreateSystemPrompt(defaults) : shotReviseSystemPrompt(defaults),
      shotReviseUserPrompt(projectContext(ctx, job.projectId, 'storyboard'), shots, shot, note, attached, create),
    );
    // הקריינות והשיוך לסצנה שייכים לתסריט — נאכף גם בקוד, לא רק בפרומפט
    const fields = shotFieldsSchema.parse({ ...(r.data?.shot as object), narration: shot.narration, sceneIndex: shot.sceneIndex });
    if (create) {
      if (!fields.imagePrompt.trim()) throw new ProviderError('Claude החזיר שוט בלי תיאור לתמונה', true, 'bad_output');
      if (fields.durationSec < 2) fields.durationSec = 3;
    }
    const changed = Array.isArray(r.data?.changed) ? r.data.changed.map(String).slice(0, 3) : [];
    return { shotId, note, fields, changed, by: r.model };
  },
  persist(ctx, job, r) {
    const shot = getShot(ctx.db, r.shotId);
    if (!shot) return { shotId: r.shotId, skipped: 'deleted' };
    const sb = getStoryboard(ctx.db, shot.storyboardId);
    if (job.payload.create) return persistNewShot(ctx, job, r, shot, sb?.status === 'draft');
    // אוהד כתב הערה חדשה בזמן הריצה, אישר, או שהסטורי בורד ננעל — לא דורסים
    if (sb?.status !== 'draft' || shot.approval !== 'needs_revision' || shot.revisionNote.trim() !== r.note) {
      closeFixBatch(ctx, job);
      return { shotId: r.shotId, skipped: 'stale' };
    }
    // הקריינות נערכת על הכרטיס גם בזמן שהתיקון רץ — הנוסח העדכני נשאר
    r.fields.narration = shot.narration;
    const ts = ctx.now().toISOString();
    // בסבב "תקן וייצר מחדש" אוהד כבר אישר את התיקון בלחיצה — השוט מאושר ומקבל תמונה חדשה
    const batch = String(job.payload.batch ?? '');
    ctx.db
      .prepare('UPDATE shots SET fields = ?, approval = ?, updated_at = ? WHERE id = ?')
      .run(json(r.fields), batch ? 'approved' : 'pending', ts, r.shotId);
    emit(ctx, {
      projectId: job.projectId,
      type: 'shot.revised',
      actor: 'claude',
      message: `שוט ${shot.number} תוקן לפי ההערה "${r.note}"${r.changed.length ? `: ${r.changed.join(' · ')}` : ''}`,
      payload: { shotId: r.shotId, note: r.note, changed: r.changed },
    });
    closeFixBatch(ctx, job);
    return { shotId: r.shotId, changed: r.changed };
  },
  // תיקון אחד נכשל — שאר השוטים בסבב עדיין מקבלים תמונה חדשה
  onFinalFail: (ctx, job) => closeFixBatch(ctx, job),
};

/** שוט חדש מבקשה: השדות נשמרים, השוט מחכה לבדיקה של אוהד, והתמונה נשלחת לבד (אנלימיטד) */
function persistNewShot(ctx: Ctx, job: Job, r: ShotReviseRun, shot: Shot, draft: boolean) {
  // אוהד שינה את הבקשה, אישר או כתב בעצמו את השוט בזמן הריצה — לא דורסים
  if (!draft || shot.approval !== 'pending' || shot.revisionNote.trim() !== r.note || shot.imagePrompt.trim() || shot.action.trim()) return { shotId: r.shotId, skipped: 'stale' };
  r.fields.narration = shot.narration;
  ctx.db.prepare("UPDATE shots SET fields = ?, revision_note = '', updated_at = ? WHERE id = ?").run(json(r.fields), ctx.now().toISOString(), r.shotId);
  emit(ctx, { projectId: job.projectId, type: 'shot.created', actor: 'claude', message: `שוט ${shot.number} נכתב לפי הבקשה "${r.note}"`, payload: { shotId: r.shotId, note: r.note } });
  if (job.payload.image) {
    try {
      requestNewShotImage(ctx, job.projectId, r.shotId);
    } catch (e) {
      emit(ctx, { projectId: job.projectId, type: 'project.progress', actor: 'Claude', message: `שוט ${shot.number} נכתב, אבל התמונה לא נשלחה: ${e instanceof Error ? e.message : String(e)}`, payload: { shotId: r.shotId } });
    }
  }
  return { shotId: r.shotId, created: true };
}

function closeFixBatch(ctx: Ctx, job: Job) {
  const batch = String(job.payload.batch ?? '');
  if (!batch) return;
  try {
    finishFixBatch(ctx, job.projectId, batch, job.id);
  } catch (e) {
    emit(ctx, {
      projectId: job.projectId,
      type: 'project.progress',
      actor: 'Claude',
      message: `השוטים תוקנו, אבל התמונות החדשות לא נשלחו: ${e instanceof Error ? e.message : String(e)}`,
      payload: { batch },
    });
  }
}

export const HANDLERS: Record<JobType, JobHandler<any>> = {
  'script.generate': scriptGenerate,
  'script.revise': scriptRevise,
  'storyboard.generate': storyboardGenerate,
  'shot.revise': shotRevise,
  'lessons.distill': lessonsDistill,
  'feedback.review': feedbackReview,
  ...MEDIA_HANDLERS,
  ...STUDIO_HANDLERS,
};
