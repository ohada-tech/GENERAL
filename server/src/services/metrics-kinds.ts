/**
 * סוגי ההתערבות של הבעלים, ומאיפה כל אחת נגזרת: בקשה ביומן הפעולות, או אירוע ישן (מלפני שהיה יומן).
 * בלי מסד נתונים — רק מיפוי. הסדר הוא גם סדר העדיפות כשלחיצה אחת רשמה כמה אירועים.
 */
export const ACTION_LABELS = {
  answer: 'תשובות לטייס',
  fix: 'בקשות תיקון',
  paid: 'הרצה בקרדיטים',
  approve: 'אישורים',
  pick: 'בחירת טייק',
  script: 'עריכת תסריט ידנית',
  storyboard: 'עריכת סטורי בורד ידנית',
  brief: 'שינוי באפיון אחרי שהושלם',
  client: 'העברת הערות לקוח',
  revision: 'סבבי תיקונים',
  deliver: 'סימון מסירה',
  send: 'שליחה ללקוח',
  external: 'בוצע מחוץ למערכת',
  upload: 'העלאת קבצים',
  refs: 'רפרנסים',
  run: 'הפעלת יצירה',
  note: 'הערות',
  settings: 'הגדרות הפרויקט',
  ops: 'תפעול',
  other: 'אחר',
} as const;
export type ActionKind = keyof typeof ACTION_LABELS;

const RANK = new Map((Object.keys(ACTION_LABELS) as ActionKind[]).map((k, i) => [k, i]));
export const rankOf = (k: ActionKind) => RANK.get(k)!;

/** שמירה חוזרת של אותו דבר תוך כמה דקות היא עריכה אחת */
export const EDIT_KINDS: ReadonlySet<ActionKind> = new Set(['script', 'storyboard', 'brief', 'client', 'revision', 'settings']);
/** פעולות שהערה של אדם יכולה להגיע מהן — לפיהן יודעים מי כתב אותה */
export const NOTE_KINDS: ReadonlySet<ActionKind> = new Set(['fix', 'note', 'revision', 'client', 'run']);

/* ---------- יומן הפעולות: בקשה ← סוג ---------- */

/** הנתיבים בלי /api/. עם שיטה לפניהם = רק השיטה הזו. null = לא התערבות (בדיקה, תצוגה, דיווח של כלי) */
const ROUTES: Array<[ActionKind | null, string[]]> = [
  [
    null,
    [
      'DELETE projects/:id',
      'projects/:id/brief/complete',
      'projects/:id/brief/questions',
      'projects/:id/progress',
      'projects/:id/script/preview',
      'projects/:id/scripts/parse-file',
      'projects/:id/logo/auto',
      'projects/:id/time',
      'projects/:id/time/start',
      'projects/:id/edit/lint',
      // הפעלת הטייס היא הלחיצה האחת; תשובה לטייס נספרת מטבלת ההחלטות
      'projects/:id/autopilot',
      'projects/:id/autopilot/start',
      'projects/:id/autopilot/answer',
    ],
  ],
  [
    'approve',
    [
      'scripts/:vid/approve-internal',
      'scripts/:vid/approve-to-storyboard',
      'scripts/:vid/choose-final',
      'scripts/:vid/client-approval',
      'projects/:id/storyboard/approve',
      'projects/:id/storyboard/approve-rest',
      'shots/:sid/approve',
      'projects/:id/shots/approve-all',
      'projects/:id/production/:stage/approve',
      'projects/:id/production/:stage/approve-qa-passed',
      'projects/:id/production/images/approve-existing',
      'media/:mid/approve',
    ],
  ],
  ['pick', ['media/:mid/pick']],
  [
    'fix',
    [
      'scripts/:vid/improve',
      'scripts/:vid/rewrite',
      'scripts/:vid/revise',
      'scripts/:vid/request-changes',
      'shots/:sid/request-revision',
      'projects/:id/shots/apply-fixes',
      'projects/:id/shots/fix-and-regenerate',
      'projects/:id/production/:stage/fix-qa',
      'media/:mid/fix',
      'media/:mid/regenerate',
    ],
  ],
  ['script', ['projects/:id/scripts', 'PUT scripts/:vid', 'DELETE scripts/:vid', 'scripts/:vid/restore']],
  ['storyboard', ['projects/:id/storyboard/reopen', 'projects/:id/storyboard/import','projects/:id/shots', 'PATCH shots/:sid', 'DELETE shots/:sid', 'shots/:sid/move', 'media/:mid/new-shot']],
  ['brief', ['projects/:id/brief', 'projects/:id/brief/autofill', 'projects/:id/brief/reopen']],
  ['client', ['projects/:id/feedback/import', 'projects/:id/calls', 'calls/:cid/feedback', 'PUT feedback/:fid', 'feedback/:fid/apply']],
  ['revision', ['projects/:id/revisions', 'projects/:id/review/send', 'revisions/:rid/close', 'revisions/:rid/items', 'revisions/:rid/items/:i']],
  ['note', ['projects/:id/review/notes', 'review-notes/:nid', 'projects/:id/comments']],
  ['deliver', ['projects/:id/delivered']],
  ['send', ['scripts/:vid/share']],
  ['external', ['projects/:id/production/:stage/done-externally']],
  ['upload', ['projects/:id/assets', 'projects/:id/media/upload', 'projects/:id/media/from-url']],
  ['refs', ['shots/:sid/references', 'references/:rid']],
  [
    'run',
    [
      'projects/:id/next',
      'projects/:id/concepts',
      'projects/:id/scripts/generate',
      'projects/:id/storyboard/generate',
      'projects/:id/voiceover/generate',
      'projects/:id/voiceover/auto',
      'projects/:id/agent',
      'projects/:id/production/:stage/start',
      'projects/:id/edit',
      'media/:mid/variants',
    ],
  ],
  ['paid', ['projects/:id/production/:stage/hf-run']],
  ['settings', ['PATCH projects/:id', 'projects/:id/logo/hide']],
  [
    'ops',
    [
      'projects/:id/pipeline',
      'projects/:id/blockers',
      'blockers/:bid/resolve',
      'jobs/:jid/cancel',
      'jobs/:jid/retry',
      'agent/:tid/cancel',
      'edit/:rid/cancel',
      'projects/:id/production/:stage/reopen',
      'media/:mid/unapprove',
      'share/:token',
    ],
  ],
];
const BY_ROUTE = new Map(ROUTES.flatMap(([kind, list]) => list.map((r) => [r, kind] as const)));

/** מה הבקשה עשתה; null = לא התערבות */
export function routeKind(method: string, route: string): ActionKind | null {
  const path = route.replace(/^\/api\//, '');
  for (const key of [`${method} ${path}`, path]) if (BY_ROUTE.has(key)) return BY_ROUTE.get(key) ?? null;
  // שאלות מקדימות וה-DNA הן הכנה ולמידה, לא התערבות בהפקה; שאר פקודות הטייס (השהיה, עצירה, דילוג) הן תפעול
  if (/^projects\/:id\/(preflight|dna)/.test(path)) return null;
  if (path.startsWith('projects/:id/autopilot/')) return 'ops';
  // נתיב חדש של פרויקט שעוד לא מופה: נספר ונראה, לא נעלם
  return path.startsWith('projects/:id/') ? 'other' : null;
}

/* ---------- אירועים ישנים: אירוע ← סוג ---------- */

const EVENTS: Record<string, ActionKind> = {
  'script.internal_approved': 'approve',
  'script.client_approved': 'approve',
  'shot.approved': 'approve',
  'storyboard.approved': 'approve',
  'stage.approved': 'approve',
  'script.changes_requested': 'fix',
  'shot.revision_requested': 'fix',
  'media.redo_requested': 'fix',
  'media.regenerate': 'fix',
  'script.version_saved': 'script',
  'script.version_updated': 'script',
  'script.version_deleted': 'script',
  'script.version_restored': 'script',
  'shot.added': 'storyboard',
  'shot.deleted': 'storyboard',
  'shot.moved': 'storyboard',
  'shot.hidden': 'storyboard',
  'shot.unhidden': 'storyboard',
  'storyboard.reopened': 'storyboard',
  'brief.updated': 'brief',
  'brief.reopened': 'brief',
  'asset.uploaded': 'upload',
  'reference.added': 'refs',
  'reference.updated': 'refs',
  'reference.approved': 'refs',
  'reference.rejected': 'refs',
  'reference.candidate': 'refs',
  'reference.deleted': 'refs',
  'voiceover.requested': 'run',
  'stage.started': 'run',
  'stage.awaiting_external': 'run',
  'stage.done_externally': 'external',
  'stage.reopened': 'ops',
  'job.cancelled': 'ops',
  'blocker.added': 'ops',
  'blocker.resolved': 'ops',
  'pipeline.pause': 'ops',
  'pipeline.resume': 'ops',
  'pipeline.stop': 'ops',
  'project.updated': 'settings',
  'comment.added': 'note',
  'script.shared': 'send',
};
const JOBS: Record<string, ActionKind> = { 'script.revise': 'fix', 'shot.revise': 'fix', 'script.generate': 'run', 'storyboard.generate': 'run' };

type Payload = Record<string, any>;

/** עדכון שוט ששינה תוכן. שמירה בלי שינוי היא לא עריכה, והחלפת תמונת תצוגה היא העלאה */
export function shotEdit(p: Payload): 'content' | 'preview' | null {
  const fields: string[] = Array.isArray(p.changed) ? p.changed : Array.isArray(p.fields) ? p.fields : [];
  if (!fields.length) return null;
  return fields.every((f) => f === 'previewAssetId') ? 'preview' : 'content';
}

function progressKind(p: Payload): ActionKind | null {
  if (p.attention) return null;
  if (p.revision) return 'revision';
  if (p.batch) return p.fixing ? 'fix' : null;
  // status = דיווח של העובד; בלי status = הבקשה עצמה
  if (p.hfRun) return p.status ? null : 'paid';
  if (p.agentTask) return p.status ? null : 'run';
  return typeof p.delivered === 'boolean' ? 'deliver' : null;
}

/** סוג הפעולה של אירוע שנרשם בשם הבעלים; null = לא פעולה (טקסט חופשי, דיווח, תוצר של מכונה) */
export function eventKind(type: string, p: Payload): ActionKind | null {
  if (type === 'media.approved') return p.mediaId ? 'pick' : 'approve';
  if (type === 'media.ready') return p.source === 'manual' ? 'upload' : null;
  if (type === 'job.queued') return JOBS[p.jobType] ?? null;
  if (type === 'project.progress') return progressKind(p);
  if (type === 'shot.updated') {
    const e = shotEdit(p);
    return e === 'content' ? 'storyboard' : e === 'preview' ? 'upload' : null;
  }
  return EVENTS[type] ?? null;
}

/** כל סוגי האירועים שהמדדים קוראים במלואם (job.queued ו-project.progress מסוננים לפי התוכן) */
export const EVENT_TYPES = [...Object.keys(EVENTS), 'media.approved', 'shot.updated', 'shot.revised', 'brief.completed'];
export const JOB_TYPES = Object.keys(JOBS);
