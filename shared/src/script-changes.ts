/**
 * "מה השתנה בתסריט" (אוהד 20.12): בכל גרסה רואים בתוך תיבות התסריט מה השתנה מאז מה שנשלח ללקוח,
 * בקריינות, בטקסט על המסך ובוויזואל. הכול מחושב מהגרסאות השמורות — בלי להקליד או להדביק כלום.
 */
import type { Scene, ScriptContent } from './script.js';

export type ChangeField = 'narration' | 'onScreenText' | 'visualAction' | 'estDurationSec' | 'notes' | 'storyRole';
export const CHANGE_FIELDS: ChangeField[] = ['narration', 'onScreenText', 'visualAction', 'estDurationSec', 'notes', 'storyRole'];
/** השדות שנספרים בסיכום; משך, הערות ותפקיד מסומנים בתיבה אבל לא מנפחים את המספר */
export const MAIN_CHANGE_FIELDS = ['narration', 'onScreenText', 'visualAction'] as const;

export interface DiffPart {
  text: string;
  changed: boolean;
}
export interface FieldChange {
  before: string;
  after: string;
  /** הנוסח הקודם: changed = מילים שירדו */
  beforeParts: DiffPart[];
  /** הנוסח החדש: changed = מילים שנוספו */
  afterParts: DiffPart[];
}
export interface SceneChange {
  status: 'added' | 'removed' | 'changed' | 'same';
  /** מיקום בגרסה החדשה / בגרסה הקודמת (מ-0); null כשהסצנה לא קיימת שם */
  index: number | null;
  beforeIndex: number | null;
  before?: Scene;
  after?: Scene;
  fields: Partial<Record<ChangeField, FieldChange>>;
}
export interface ScriptChanges {
  scenes: SceneChange[];
  title: FieldChange | null;
  logline: FieldChange | null;
  counts: Record<(typeof MAIN_CHANGE_FIELDS)[number], number> & { added: number; removed: number };
  /** כמה תיבות השתנו (קריינות + טקסט + ויזואל) ועוד סצנות שנוספו או ירדו */
  total: number;
  any: boolean;
}

const norm = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const words = (s: string) => norm(s).split(' ').filter(Boolean);

/** השוואה מילה במילה (LCS) */
export function wordDiff(before: string, after: string): { beforeParts: DiffPart[]; afterParts: DiffPart[] } {
  const split = (s: string) => s.match(/\S+\s*/g) ?? [];
  const a = split(before.trim());
  const b = split(after.trim());
  const ka = a.map((x) => x.trim());
  const kb = b.map((x) => x.trim());
  const L: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) L[i][j] = ka[i] === kb[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const beforeParts: DiffPart[] = [];
  const afterParts: DiffPart[] = [];
  const push = (arr: DiffPart[], text: string, changed: boolean) => {
    const last = arr[arr.length - 1];
    if (last && last.changed === changed) last.text += text;
    else arr.push({ text, changed });
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && ka[i] === kb[j]) {
      push(beforeParts, a[i++], false);
      push(afterParts, b[j++], false);
    } else if (j >= b.length || (i < a.length && L[i + 1][j] >= L[i][j + 1])) push(beforeParts, a[i++], true);
    else push(afterParts, b[j++], true);
  }
  return { beforeParts, afterParts };
}

function fieldChange(before: unknown, after: unknown): FieldChange | null {
  if (norm(before) === norm(after)) return null;
  const b = String(before ?? '').trim();
  const a = String(after ?? '').trim();
  return { before: b, after: a, ...wordDiff(b, a) };
}

function similarity(a: Scene, b: Scene) {
  const bag = (s: Scene) => words(`${s.narration} ${s.onScreenText} ${s.visualAction}`);
  const x = bag(a);
  const y = bag(b);
  if (!x.length && !y.length) return 1;
  const left = new Map<string, number>();
  for (const w of x) left.set(w, (left.get(w) ?? 0) + 1);
  let hit = 0;
  for (const w of y) {
    const n = left.get(w) ?? 0;
    if (n > 0) {
      hit++;
      left.set(w, n - 1);
    }
  }
  return (2 * hit) / (x.length + y.length);
}

/** מתאים סצנה לסצנה לפי התוכן, כדי שסצנה שנוספה באמצע לא תסמן את כל מה שאחריה כ"השתנה" */
function align(a: Scene[], b: Scene[]): Array<[number | null, number | null]> {
  const score = (i: number, j: number) => similarity(a[i], b[j]) + (a[i].storyRole === b[j].storyRole ? 0.1 : 0) + (i === j ? 0.05 : 0) + 0.01;
  const S: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) S[i][j] = Math.max(score(i, j) + S[i + 1][j + 1], S[i + 1][j], S[i][j + 1]);
  const out: Array<[number | null, number | null]> = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (S[i][j] === score(i, j) + S[i + 1][j + 1]) out.push([i++, j++]);
    else if (S[i][j] === S[i + 1][j]) out.push([i++, null]);
    else out.push([null, j++]);
  }
  while (i < a.length) out.push([i++, null]);
  while (j < b.length) out.push([null, j++]);
  return out;
}

export function scriptChanges(before: ScriptContent, after: ScriptContent): ScriptChanges {
  const counts = { narration: 0, onScreenText: 0, visualAction: 0, added: 0, removed: 0 };
  const scenes = align(before.scenes, after.scenes).map(([i, j]): SceneChange => {
    const b = i === null ? undefined : before.scenes[i];
    const a = j === null ? undefined : after.scenes[j];
    if (!b || !a) {
      counts[a ? 'added' : 'removed']++;
      return { status: a ? 'added' : 'removed', index: j, beforeIndex: i, before: b, after: a, fields: {} };
    }
    const fields: SceneChange['fields'] = {};
    for (const f of CHANGE_FIELDS) {
      const c = fieldChange(b[f], a[f]);
      if (c) fields[f] = c;
    }
    for (const f of MAIN_CHANGE_FIELDS) if (fields[f]) counts[f]++;
    return { status: Object.keys(fields).length ? 'changed' : 'same', index: j, beforeIndex: i, before: b, after: a, fields };
  });
  const title = fieldChange(before.title, after.title);
  const logline = fieldChange(before.logline, after.logline);
  const total = counts.narration + counts.onScreenText + counts.visualAction + counts.added + counts.removed;
  return { scenes, title, logline, counts, total, any: !!title || !!logline || scenes.some((s) => s.status !== 'same') };
}

/** "קריינות 3 · ויזואל 2 · סצנה נוספה" */
export function changesSummary(c: ScriptChanges): string {
  const p: string[] = [];
  if (c.counts.narration) p.push(`קריינות ${c.counts.narration}`);
  if (c.counts.onScreenText) p.push(`טקסט על המסך ${c.counts.onScreenText}`);
  if (c.counts.visualAction) p.push(`ויזואל ${c.counts.visualAction}`);
  if (c.counts.added) p.push(c.counts.added === 1 ? 'סצנה אחת נוספה' : `${c.counts.added} סצנות נוספו`);
  if (c.counts.removed) p.push(c.counts.removed === 1 ? 'סצנה אחת ירדה' : `${c.counts.removed} סצנות ירדו`);
  if (!p.length && c.any) p.push('פרטים קטנים בלבד (משך, הערות או כותרת)');
  return p.join(' · ');
}

export interface VersionLite {
  id: string;
  version: number;
  label: string;
  parentId: string | null;
  createdAt: string;
  content: ScriptContent;
}
export interface SentInfo {
  clientNo: number | null;
  sends: Array<{ at: string }>;
  /** הנוסח כפי שנשלח, אם הגרסה נערכה במקום אחרי השליחה */
  asSent?: ScriptContent | null;
}
export interface ChangeBase {
  kind: 'sent' | 'previous';
  versionId: string;
  label: string;
  clientNo: number | null;
  /** מתי נשלחה (sent) או נוצרה (previous) */
  at: string;
  content: ScriptContent;
}

/**
 * מול מה משווים: `sent` = מה שהלקוח קיבל אחרון לפני הגרסה הזו; `previous` = הגרסה שממנה היא נבנתה.
 * לפי זמן השליחה ולא לפי שושלת, כי גרסת ביניים שנמחקה שוברת את השושלת.
 */
export function changeBases(versions: VersionLite[], sent: Record<string, SentInfo | undefined>, v: VersionLite): { sent: ChangeBase | null; previous: ChangeBase | null } {
  const firstAt = (id: string) => (sent[id]?.sends ?? []).reduce<string | null>((m, s) => (m === null || s.at < m ? s.at : m), null);
  let base: ChangeBase | null = null;
  const own = sent[v.id];
  const ownAt = firstAt(v.id);
  if (own?.asSent && ownAt) base = { kind: 'sent', versionId: v.id, label: v.label, clientNo: own.clientNo, at: ownAt, content: own.asSent };
  else
    for (const o of versions) {
      if (o.id === v.id) continue;
      const at = firstAt(o.id);
      if (!at || at > v.createdAt || (base && base.at >= at)) continue;
      base = { kind: 'sent', versionId: o.id, label: o.label, clientNo: sent[o.id]!.clientNo, at, content: sent[o.id]!.asSent ?? o.content };
    }
  const older = versions.filter((o) => o.version < v.version).sort((a, b) => b.version - a.version);
  const prev = versions.find((o) => o.id === v.parentId) ?? older[0] ?? null;
  const previous: ChangeBase | null = prev && { kind: 'previous', versionId: prev.id, label: prev.label, clientNo: sent[prev.id]?.clientNo ?? null, at: prev.createdAt, content: prev.content };
  return { sent: base, previous };
}
