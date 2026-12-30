/**
 * גזירת מצב הפרויקט מהנתונים — פונקציה טהורה (ללא DB) כדי שתהיה ניתנת לבדיקה.
 * סטטוס שלב לא נשמר ידנית: הוא נגזר מהתוצרים, האישורים, המשימות והחסמים,
 * ולכן תמיד משקף את המצב האמיתי.
 */
import {
  ALL_STAGES,
  JOB_STAGE,
  stageHome,
  STAGES,
  STAGE_KEYS,
  validateBrief,
  type ActionItem,
  type Blocker,
  type Job,
  type Project,
  type ProjectState,
  type Reference,
  type ScriptVersion,
  type Shot,
  type StageKey,
  type StageState,
  type Status,
  type Storyboard,
} from '@apos/shared';

export interface StateInput {
  project: Project;
  scripts: ScriptVersion[]; // מהחדשה לישנה
  storyboard: Storyboard | null; // הנוכחי
  shots: Shot[];
  refs: Reference[];
  jobs: Job[]; // מהחדשה לישנה
  blockers: Blocker[]; // פתוחים
  lastActivityAt: string | null;
  /** מצב שלבי ההפקה 05–09 (אופציונלי בבדיקות) */
  production?: ProductionSummary;
  /** סבב תיקונים פתוח אחרי מסירה */
  openRevision?: { number: number; total: number; done: number } | null;
}

export interface ProductionStageSummary {
  stage: 'images' | 'animation' | 'audio' | 'editing' | 'delivery';
  approved: boolean;
  /** סטטוס הגרסה האחרונה של כל פריט מתוכנן (null = טרם נוצר) */
  items: Array<'generating' | 'ready' | 'approved' | 'rejected' | 'failed' | null>;
  pendingUsd: number;
}

export interface ProductionSummary {
  stages: ProductionStageSummary[];
  kieConfigured: boolean;
  /** higgsfield = Claude מייצר ב-Higgsfield ומעלה (או העלאה ידנית) — לא צריך KIE */
  generator?: 'kie' | 'higgsfield';
  /** הסטורי בורד נפתח לעריכה אחרי שאושר — שלבי ההפקה שומרים על מה שכבר נוצר */
  storyboardEditing?: boolean;
}

/** כל שלב מוצג — עמוד משלו בממשק (/projects/:id/<שלב>); התמונות נמצאות בסטורי בורד והסרטון הסופי במסירה */
const TAB: Record<StageKey, string> = Object.fromEntries(STAGE_KEYS.map((k) => [k, stageHome(k)])) as Record<StageKey, string>;

/** מצב שלב מוצג מתוך שני שלבי מנוע עוקבים: הראשון שעוד פתוח קובע. מסירה שאושרה סוגרת גם סרטון שלא אושר במערכת */
function fold(first: StageState, second: StageState, key: StageKey, also?: StageState): StageState {
  const blocked = [first, second, also].find((s) => s?.status === 'blocked');
  const closed = key === 'delivery' && second.status === 'completed';
  let shown = blocked ?? (first.status !== 'completed' && !closed ? first : second);
  // החלק הראשון נסגר והשני עוד לא התחיל: השלב באמצע, לא "טרם התחיל"
  if (shown === second && second.status === 'not_started') shown = { ...second, status: 'in_progress' };
  return { ...shown, key, worked: first.worked || second.worked || undefined, milestones: [...first.milestones, ...second.milestones] };
}

function latestJobFor(jobs: Job[], stage: StageKey) {
  // תיקון שוט בודד (shot.revise) לא קובע את מצב השלב כולו — הוא מוצג על כרטיס השוט
  return jobs.find((j) => JOB_STAGE[j.type] === stage && j.type !== 'shot.revise' && j.status !== 'cancelled') ?? null;
}

const isActive = (j: Job | null) => !!j && (j.status === 'queued' || j.status === 'running');

export function computeProjectState(input: StateInput): ProjectState {
  const { project, scripts, storyboard, shots, refs, jobs, blockers } = input;
  const bv = validateBrief(project.brief);
  const paused = project.pipelineState === 'paused';
  const actions: ActionItem[] = [];
  const derivedBlockers: ProjectState['blockers'] = [];
  const stages: Record<string, StageState> = {};

  const set = (key: StageKey, s: Omit<StageState, 'key' | 'availability' | 'blockedReason'> & { blockedReason?: string | null }) => {
    const def = ALL_STAGES.find((d) => d.key === key)!;
    stages[key] = { key, availability: def.availability, blockedReason: s.blockedReason ?? null, ...s };
  };
  const jobRunningDetail = (j: Job) =>
    paused
      ? 'ממתין בתור — ה-Pipeline מושהה'
      : j.status === 'running'
        ? 'רץ כעת…'
        : j.attempts > 0
          ? `ממתין לניסיון חוזר (${j.attempts}/${j.maxAttempts}): ${j.lastError ?? ''}`
          : // ממתין בלי לשרוף ניסיונות (למשל הגשר של ChatGPT כבוי) — מראים למה, לא "בתור" סתמי
            (j.lastError ?? 'בתור להרצה');

  /* 01 Brief */
  {
    const done = !!project.briefCompletedAt;
    // תאריך היעד האוטומטי (7 ימי עסקים) לא נחשב כהתחלת עבודה על האפיון
    const autoOnly = project.brief.aiFilled.includes('dueDate') && project.brief.dueDate.trim() ? 1 : 0;
    const status: Status = done ? 'completed' : bv.requiredDone > autoOnly ? 'in_progress' : 'not_started';
    set('brief', {
      status,
      detail: done
        ? 'האפיון הושלם'
        : bv.complete
          ? 'כל שדות החובה מולאו — ניתן לסמן כמוכן'
          : `חסרים ${bv.missingRequired.length} שדות חובה: ${bv.missingRequired.map((m) => m.label).join(', ')}`,
      milestones: [
        { label: `שדות חובה (${bv.requiredDone}/${bv.requiredTotal})`, done: bv.complete },
        { label: 'האפיון סומן כמוכן', done },
      ],
    });
    if (!done) {
      actions.push(
        bv.complete
          ? { kind: 'task', stage: 'brief', label: 'סמן את האפיון כמוכן כדי להפעיל כתיבת תסריט', tab: 'brief' }
          : { kind: 'task', stage: 'brief', label: `השלם ${bv.missingRequired.length} שדות חובה באפיון`, tab: 'brief' },
      );
    }
  }

  /* 02 Script */
  const latestScript = scripts[0] ?? null;
  const scriptDone = latestScript?.status === 'client_approved';
  {
    const job = latestJobFor(jobs, 'script');
    const milestones = [
      { label: 'טיוטה נוצרה', done: scripts.length > 0 },
      {
        label: 'אישור פנימי',
        done: !!latestScript && (latestScript.status === 'internal_approved' || latestScript.status === 'client_approved'),
      },
      { label: 'אישור לקוח', done: scriptDone },
    ];
    const v = latestScript ? `v${latestScript.label}` : '';
    if (!project.briefCompletedAt && !latestScript) {
      set('script', { status: 'not_started', detail: 'ממתין להשלמת האפיון', milestones });
    } else if (isActive(job)) {
      set('script', { status: 'in_progress', detail: `${job!.type === 'script.revise' ? 'גרסה מתוקנת' : 'טיוטה'}: ${jobRunningDetail(job!)}`, milestones });
    } else if (job?.status === 'failed' && (!latestScript || latestScript.createdAt < (job.finishedAt ?? job.createdAt))) {
      const reason = job.lastError ?? 'שגיאה לא ידועה';
      set('script', { status: 'blocked', detail: `יצירת התסריט נכשלה: ${reason}`, milestones, blockedReason: reason });
      derivedBlockers.push({ stage: 'script', reason: `יצירת התסריט נכשלה: ${reason}`, source: 'job' });
      actions.push({ kind: 'fix', stage: 'script', label: 'יצירת התסריט נכשלה — בדוק את השגיאה ונסה שוב', tab: 'jobs' });
    } else if (!latestScript) {
      set('script', { status: 'not_started', detail: 'אין עדיין תסריט', milestones });
      actions.push({ kind: 'task', stage: 'script', label: 'צור טיוטת תסריט (AI) או כתוב ידנית', tab: 'script' });
    } else if (latestScript.status === 'draft') {
      set('script', { status: 'waiting_internal', detail: `טיוטה ${v} ממתינה לבדיקה ואישור שלך`, milestones });
      actions.push({ kind: 'approval', stage: 'script', label: `בדוק ואשר את תסריט ${v}`, tab: 'script' });
    } else if (latestScript.status === 'changes_requested') {
      set('script', { status: 'needs_revision', detail: `נדרשים שינויים ב-${v}`, milestones });
      actions.push({ kind: 'fix', stage: 'script', label: `צור גרסה מתוקנת לתסריט ${v}`, tab: 'script' });
    } else if (latestScript.status === 'internal_approved') {
      // Approved internally = the script stage is done (✓); the client's sign-off is still tracked as a milestone and action.
      set('script', { status: 'completed', detail: `${v} אושר פנימית`, milestones });
      actions.push({ kind: 'approval', stage: 'script', label: `הצג ללקוח את תסריט ${v} וסמן את אישורו`, tab: 'script' });
    } else {
      set('script', { status: 'completed', detail: `${v} אושר ע"י הלקוח`, milestones });
    }
  }

  /* 03 Storyboard */
  const approvedShots = shots.filter((s) => s.approval === 'approved').length;
  const revisionShots = shots.filter((s) => s.approval === 'needs_revision');
  const sbDone = storyboard?.status === 'approved';
  {
    const job = latestJobFor(jobs, 'storyboard');
    const milestones = [
      { label: 'סטורי בורד נוצר', done: !!storyboard },
      { label: `שוטים מאושרים (${approvedShots}/${shots.length})`, done: shots.length > 0 && approvedShots === shots.length },
      { label: 'הסטורי בורד אושר', done: sbDone },
    ];
    const outdated =
      storyboard && latestScript && storyboard.scriptVersionId !== latestScript.id
        ? ' · שים לב: מבוסס על גרסת תסריט קודמת'
        : '';
    if (isActive(job)) {
      set('storyboard', { status: 'in_progress', detail: `יצירת סטורי בורד: ${jobRunningDetail(job!)}`, milestones });
    } else if (job?.status === 'failed' && (!storyboard || storyboard.createdAt < (job.finishedAt ?? job.createdAt))) {
      const reason = job.lastError ?? 'שגיאה לא ידועה';
      set('storyboard', { status: 'blocked', detail: `יצירת הסטורי בורד נכשלה: ${reason}`, milestones, blockedReason: reason });
      derivedBlockers.push({ stage: 'storyboard', reason: `יצירת הסטורי בורד נכשלה: ${reason}`, source: 'job' });
      actions.push({ kind: 'fix', stage: 'storyboard', label: 'יצירת הסטורי בורד נכשלה — בדוק ונסה שוב', tab: 'jobs' });
    } else if (!storyboard) {
      if (scriptDone) {
        set('storyboard', { status: 'not_started', detail: 'התסריט אושר — ניתן ליצור סטורי בורד', milestones });
        actions.push({ kind: 'task', stage: 'storyboard', label: 'צור סטורי בורד מהתסריט המאושר', tab: 'storyboard' });
      } else {
        set('storyboard', { status: 'not_started', detail: 'ממתין לאישור לקוח על התסריט', milestones });
      }
    } else if (sbDone) {
      set('storyboard', { status: 'completed', detail: `v${storyboard.version} אושר (${shots.length} שוטים)${outdated}`, milestones });
    } else if (revisionShots.length) {
      set('storyboard', {
        status: 'needs_revision',
        detail: `${revisionShots.length} שוטים דורשים תיקון${outdated}`,
        milestones,
      });
      actions.push({
        kind: 'fix',
        stage: 'storyboard',
        label: `תקן שוטים ${revisionShots.map((s) => s.number).join(', ')}`,
        tab: 'storyboard',
      });
    } else if (shots.length && approvedShots === shots.length) {
      set('storyboard', { status: 'waiting_internal', detail: `כל השוטים אושרו — אשר את הסטורי בורד${outdated}`, milestones });
      actions.push({ kind: 'approval', stage: 'storyboard', label: 'אשר את הסטורי בורד', tab: 'storyboard' });
    } else {
      set('storyboard', {
        status: 'waiting_internal',
        detail: `${approvedShots}/${shots.length} שוטים אושרו${outdated}`,
        milestones,
      });
      actions.push({
        kind: 'approval',
        stage: 'storyboard',
        // אישור הסטורי בורד מאשר גם את השוטים שלא סומנו — אין צורך לאשר כל שוט לחוד
        label: 'אשר את הסטורי בורד',
        tab: 'storyboard',
      });
    }
  }

  /* 04 References — אופציונלי: רפרנסים מאושרים משמשים כתמונות ייחוס ביצירת התמונות */
  {
    const withApproved = new Set(refs.filter((r) => r.status === 'approved').map((r) => r.shotId));
    const pending = refs.filter((r) => r.status === 'candidate').length;
    const covered = shots.filter((s) => withApproved.has(s.id)).length;
    const milestones = [{ label: `רפרנסים מאושרים (${covered}/${shots.length} שוטים) — לא חובה`, done: sbDone || (shots.length > 0 && covered === shots.length) }];
    if (!storyboard || shots.length === 0) {
      set('references', { status: 'not_started', detail: 'ממתין לסטורי בורד', milestones });
    } else if (sbDone || covered === shots.length) {
      set('references', {
        status: 'completed',
        detail: covered ? `${covered} שוטים עם רפרנס מאושר — ישמשו כתמונות ייחוס` : 'ללא רפרנסים (לא חובה)',
        milestones,
      });
    } else {
      set('references', {
        status: pending ? 'waiting_internal' : 'in_progress',
        detail: `${covered}/${shots.length} שוטים עם רפרנס מאושר · לא חובה — מה שיאושר ישמש כתמונת ייחוס`,
        milestones,
      });
    }
  }

  /* 05–09 — הפקה אוטומטית */
  {
    const prod = input.production;
    const LABEL: Record<string, string> = { images: 'התמונות', animation: 'ההנפשה', audio: 'הסאונד', editing: 'הסרטון הסופי', delivery: 'המסירה' };
    const MADE: Record<string, string> = { images: 'תמונות מוכנות', editing: 'הסרטון מוכן' };
    let prevDone = sbDone || !!prod?.storyboardEditing;
    for (const ps of prod?.stages ?? []) {
      const key = ps.stage as StageKey;
      const total = ps.items.length;
      const created = ps.items.filter((x) => x !== null).length;
      const generating = ps.items.filter((x) => x === 'generating').length;
      const failed = ps.items.filter((x) => x === 'failed' || x === 'rejected').length;
      const ready = ps.items.filter((x) => x === 'ready' || x === 'approved').length;
      const milestones =
        key === 'delivery'
          ? [{ label: 'הסרטון אושר ע"י הלקוח', done: ps.approved }]
          : [
              { label: `${MADE[key] ?? 'נוצרו'} (${ready}/${total})`, done: total > 0 && ready === total },
              { label: key === 'images' ? 'התמונות אושרו' : key === 'editing' ? 'הסרטון אושר' : 'השלב אושר', done: ps.approved },
            ];
      if (ps.approved) {
        set(key, { status: 'completed', detail: key === 'delivery' ? 'הסרטון נמסר ואושר ע"י הלקוח' : `אושר (${total} פריטים)`, milestones });
      } else if (!prevDone) {
        set(key, { status: 'not_started', detail: 'ממתין לאישור השלב הקודם', milestones });
      } else if (key === 'delivery') {
        set(key, { status: 'waiting_client', detail: 'הסרטון הסופי מוכן — שלח ללקוח וסמן את אישורו', milestones });
        actions.push({ kind: 'approval', stage: key, label: 'שלח את הסרטון ללקוח וסמן את אישורו', tab: TAB[key] });
      } else if (generating) {
        set(key, { status: paused ? 'in_progress' : 'in_progress', detail: `${paused ? 'מושהה · ' : ''}נוצרים ${generating} פריטים · ${ready}/${total} מוכנים`, milestones });
      } else if (failed && created === total) {
        set(key, { status: 'needs_revision', detail: `${failed} פריטים נכשלו או נדחו — צור אותם מחדש`, milestones });
        actions.push({ kind: 'fix', stage: key, label: `${LABEL[key]}: צור מחדש ${failed} פריטים`, tab: TAB[key] });
      } else if (total > 0 && ready === total) {
        set(key, { status: 'waiting_internal', detail: `כל ${total} הפריטים מוכנים — בדוק ואשר`, milestones });
        actions.push({ kind: 'approval', stage: key, label: `בדוק ואשר את ${LABEL[key]}`, tab: TAB[key] });
      } else if (key === 'images' && prod?.generator === 'higgsfield' && created === 0 && shots.length > 0 && shots.every((s) => !!s.previewAssetId)) {
        // התמונות כבר על השוטים בסטורי בורד: הצעד הוא לאשר אותן ולהנפיש, לא לייצר הכל מחדש
        set(key, { status: 'waiting_internal', detail: `${total} תמונות כבר בסטורי בורד — אשר אותן ועבור להנפשה`, milestones });
        actions.push({ kind: 'approval', stage: key, label: 'אשר סטורי בורד קיים ועבור להנפשה', tab: TAB[key] });
      } else {
        const external = prod?.generator === 'higgsfield' && (key === 'images' || key === 'animation');
        const blockedKie = !external && !prod?.kieConfigured && key !== 'editing' && key !== 'audio';
        set(key, {
          status: 'not_started',
          detail: external
            ? 'Higgsfield — Claude מייצר ומעלה, או העלאה ידנית'
            : blockedKie
              ? 'חבר KIE כדי להפעיל את השלב'
              : `מוכן להפעלה · עלות משוערת ~$${ps.pendingUsd}`,
          milestones,
        });
        actions.push({
          kind: 'task',
          stage: key,
          label: external
            ? `Higgsfield: לייצר ולהעלות את ${LABEL[key]}`
            : blockedKie
              ? 'חבר מפתח KIE כדי ליצור תמונות, וידאו וסאונד'
              : key === 'editing'
                ? 'הרכב את הסרטון הסופי (ללא עלות)'
                : `הפעל את ${LABEL[key]} (~$${ps.pendingUsd})`,
          tab: TAB[key],
        });
      }
      // יש כבר תוצרים בשלב — הפרויקט נפתח כאן גם אם השלב הקודם עוד לא אושר
      if (created > 0) stages[key].worked = true;
      prevDone = ps.approved;
    }
    if (!prod) {
      for (const def of ALL_STAGES.filter((d) => ['images', 'animation', 'audio', 'editing', 'delivery'].includes(d.key))) {
        set(def.key, { status: 'not_started', detail: 'ממתין לשלבים הקודמים', milestones: [{ label: 'השלב הושלם', done: false }] });
      }
    }
  }

  /* חסמים ידניים חוסמים את השלב שלהם */
  for (const b of blockers) {
    if (b.source === 'manual') {
      const st = stages[b.stage];
      st.status = 'blocked';
      st.blockedReason = b.reason;
      st.detail = `חסום: ${b.reason}`;
    }
    derivedBlockers.unshift({ stage: b.stage, reason: b.reason, source: b.source, id: b.id });
  }
  if (project.pipelineState === 'stopped') {
    derivedBlockers.unshift({ stage: 'brief', reason: 'ה-Pipeline נעצר ידנית', source: 'pipeline' });
  }
  if (paused) {
    actions.unshift({ kind: 'task', stage: 'brief', label: 'ה-Pipeline מושהה — הפעל מחדש כדי שמשימות ירוצו', tab: 'overview' });
  }

  // נמסר ללקוח (גם מחוץ למערכת): כל השלבים הושלמו, ואין פעולות פתוחות
  const rev = input.openRevision ?? null;

  // הפרויקט התקדם מחוץ למערכת (עריכה בסשן / CapCut): השלבים שלפני השלב שסומן הושלמו בפועל,
  // גם אם במערכת הם לא אושרו — והפעולות הפתוחות שלהם כבר לא רלוונטיות
  const ext = project.settings.externalStage;
  const extIdx = ext ? ALL_STAGES.findIndex((d) => d.key === ext) : -1;
  if (extIdx >= 0 && !project.deliveredAt && !rev) {
    const before = new Set(ALL_STAGES.slice(0, extIdx).map((d) => d.key));
    for (const key of before) {
      const st = stages[key];
      if (st.status !== 'completed') {
        st.status = 'completed';
        st.blockedReason = null;
        st.detail = 'נעשה מחוץ למערכת';
      }
      st.milestones = st.milestones.map((m) => ({ ...m, done: true }));
    }
    const here = stages[ext as StageKey];
    if (here.status === 'not_started' || here.status === 'waiting_internal') {
      here.status = 'in_progress';
      here.blockedReason = null;
      here.detail = ext === 'delivery' ? 'העריכה הושלמה מחוץ למערכת · תיקוני לקוח אחרונים לפני מסירה' : 'בעבודה מחוץ למערכת';
    }
    here.worked = true;
    for (let i = actions.length - 1; i >= 0; i--) if (before.has(actions[i].stage)) actions.splice(i, 1);
    for (let i = derivedBlockers.length - 1; i >= 0; i--) if (before.has(derivedBlockers[i].stage) && derivedBlockers[i].source !== 'manual') derivedBlockers.splice(i, 1);
    if (ext === 'delivery') {
      for (let i = actions.length - 1; i >= 0; i--) if (actions[i].stage === 'delivery') actions.splice(i, 1);
      actions.push({ kind: 'approval', stage: 'delivery', label: 'לסיים את תיקוני הלקוח ולסמן "נסגר ואושר"', tab: 'overview' });
    }
  }
  if (project.deliveredAt || rev) {
    for (const d of ALL_STAGES) {
      const st = stages[d.key];
      if (st.status !== 'completed') {
        st.status = 'completed';
        st.blockedReason = null;
        st.detail = 'נמסר ללקוח (ההפקה נעשתה מחוץ למערכת)';
      }
      st.milestones = st.milestones.map((m) => ({ ...m, done: true }));
    }
    actions.length = 0;
    // פרויקט שנמסר — חסמים ישנים (משימה שנכשלה בדרך) כבר לא רלוונטיים
    derivedBlockers.length = 0;
    // סבב תיקונים פתוח: הכל כבר נעשה, חוץ מהמסירה המתוקנת
    if (rev) {
      const d = stages.delivery;
      d.status = 'in_progress';
      d.detail = `סבב תיקונים ${rev.number}: ${rev.done}/${rev.total} הערות טופלו`;
      d.milestones = d.milestones.map((m) => ({ ...m, done: false }));
      actions.push({ kind: 'fix', stage: 'delivery', label: `סבב תיקונים ${rev.number}: ${rev.total - rev.done} הערות פתוחות`, tab: 'overview' });
    }
  }

  // שישה שלבים מוצגים: התמונות בתוך הסטורי בורד, הסרטון הערוך בתוך המסירה, רפרנסים לא שלב (stages.ts)
  const shown: Partial<Record<StageKey, StageState>> = {
    storyboard: fold(stages.storyboard, stages.images, 'storyboard', stages.references),
    delivery: fold(stages.editing, stages.delivery, 'delivery'),
  };
  const ordered = STAGES.map((d) => shown[d.key] ?? stages[d.key]);
  const all = ordered.flatMap((s) => s.milestones);
  const progress = all.length ? Math.round((all.filter((m) => m.done).length / all.length) * 100) : 0;
  const currentIdx = ordered.findIndex((s) => s.status !== 'completed');
  const current = currentIdx === -1 ? ordered[ordered.length - 1] : ordered[currentIdx];

  let overallStatus: Status;
  if (currentIdx === -1) overallStatus = 'completed';
  else if (project.pipelineState === 'stopped' || ordered.some((s) => s.status === 'blocked')) overallStatus = 'blocked';
  else if (current.status === 'not_started') overallStatus = currentIdx === 0 ? 'not_started' : 'in_progress';
  else overallStatus = current.status;

  const stageOrder = (k: StageKey) => STAGE_KEYS.indexOf(k);
  actions.sort((a, b) => stageOrder(a.stage) - stageOrder(b.stage));
  let nextAction: ActionItem | null =
    actions.find((a) => a.kind === 'fix') ?? actions.find((a) => stageHome(a.stage) === current.key) ?? actions[0] ?? null;


  return {
    stages: ordered,
    currentStage: current.key,
    overallStatus,
    progress,
    nextAction,
    myActions: actions,
    blockers: derivedBlockers,
    pipelineState: project.pipelineState,
    deliveredAt: project.deliveredAt ?? null,
    briefValidation: bv,
    lastActivityAt: input.lastActivityAt,
  };
}

export const TAB_FOR_STAGE = TAB;
