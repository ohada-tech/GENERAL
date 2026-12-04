/**
 * דוחות איכות: כל בדיקה עצמית של המערכת (תסריט, קריינות, סטורי בורד, תמונות, הנפשה, סרטון סופי)
 * נשמרת עם הממצאים — כדי שהתיקון יהיה לפי ממצא, ושאפשר יהיה לראות מה המערכת תפסה לבד.
 */
import { QUALITY_SUBJECTS, type QualityIssue, type QualityReport, type QualitySubject, type QualityVerdict } from '@apos/shared';
import type { Ctx } from '../context.js';
import { GateError } from '../context.js';
import { json, parse, uid } from '../db/db.js';

type Row = {
  id: string;
  project_id: string;
  subject: QualitySubject;
  subject_id: string;
  round: number;
  passed: number;
  verdict: QualityVerdict;
  artifact: string;
  rules_checked: string;
  score: number | null;
  issues: string;
  summary: string;
  by_whom: string;
  created_at: string;
};

const map = (r: Row): QualityReport => ({
  id: r.id,
  projectId: r.project_id,
  subject: r.subject,
  subjectId: r.subject_id,
  round: Number(r.round),
  passed: !!r.passed,
  verdict: r.verdict,
  artifact: r.artifact,
  rulesChecked: parse<string[]>(r.rules_checked, []),
  score: r.score === null || r.score === undefined ? null : Number(r.score),
  issues: parse<QualityIssue[]>(r.issues, []),
  summary: r.summary,
  by: r.by_whom,
  createdAt: r.created_at,
});

const LEVELS = new Set(['edit', 'shot', 'voice', 'music', 'script']);

/** ממצא שהגיע ממודל / עובד מקומי — מנורמל ונחתך, כדי שדוח פגום לא ישבור את הלולאה */
export function cleanIssue(v: unknown): QualityIssue | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const issue = String(o.issue ?? o.note ?? '').trim().slice(0, 500);
  if (!issue) return null;
  const n = Number(o.shotNumber ?? o.shot);
  const at = Number(o.atSec ?? o.at);
  const src = String(o.source ?? 'llm');
  return {
    shotId: typeof o.shotId === 'string' && o.shotId ? o.shotId : null,
    shotNumber: Number.isFinite(n) && n > 0 ? Math.round(n) : null,
    ruleId: typeof o.ruleId === 'string' ? o.ruleId.slice(0, 80) : undefined,
    severity: o.severity === 'warn' ? 'warn' : 'fail',
    issue,
    fix: String(o.fix ?? '').trim().slice(0, 500),
    source: src === 'code' || src === 'vision' || src === 'audio' ? src : 'llm',
    atSec: Number.isFinite(at) && at >= 0 && (o.atSec !== undefined || o.at !== undefined) ? at : null,
    ...(LEVELS.has(String(o.level)) ? { level: String(o.level) as QualityIssue['level'] } : {}),
    ...(typeof o.mediaId === 'string' && o.mediaId ? { mediaId: o.mediaId } : {}),
  };
}

/** טביעת אצבע קצרה של תוכן שנבדק (FNV-1a) — דוח שייך רק לתוכן הזה */
export function artifactOf(...parts: Array<string | number | null | undefined>): string {
  let h = 0x811c9dc5;
  for (const c of parts.map((p) => String(p ?? '')).join('\u0001')) {
    h ^= c.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function saveQualityReport(
  ctx: Ctx,
  input: {
    projectId: string;
    subject: QualitySubject;
    subjectId?: string;
    passed: boolean;
    /** ברירת מחדל לפי passed; unsure לעולם לא נשמר כעובר */
    verdict?: QualityVerdict;
    artifact?: string;
    rulesChecked?: string[];
    score?: number | null;
    issues?: QualityIssue[];
    summary?: string;
    by: string;
    /** סבב מפורש (למשל סבב הבדיקה הסופית); בלי = הסבב הבא אחרי האחרון */
    round?: number;
  },
): QualityReport {
  const verdict: QualityVerdict = input.verdict ?? (input.passed ? 'pass' : 'fail');
  if (!QUALITY_SUBJECTS.includes(input.subject)) throw new GateError('סוג בדיקה לא מוכר', 400);
  const last = ctx.db
    .prepare('SELECT MAX(round) AS r FROM quality_reports WHERE project_id = ? AND subject = ? AND subject_id = ?')
    .get(input.projectId, input.subject, input.subjectId ?? '') as { r: number | null };
  const id = uid();
  ctx.db
    .prepare(
      `INSERT INTO quality_reports (id, project_id, subject, subject_id, round, passed, verdict, artifact, rules_checked, score, issues, summary, by_whom, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.projectId,
      input.subject,
      input.subjectId ?? '',
      input.round !== undefined && Number.isInteger(input.round) && input.round > 0 ? input.round : Number(last?.r ?? 0) + 1,
      verdict === 'pass' ? 1 : 0,
      verdict,
      input.artifact ?? '',
      json((input.rulesChecked ?? []).slice(0, 200)),
      input.score ?? null,
      json((input.issues ?? []).slice(0, 80)),
      String(input.summary ?? '').slice(0, 1500),
      input.by.slice(0, 60),
      ctx.now().toISOString(),
    );
  return map(ctx.db.prepare('SELECT * FROM quality_reports WHERE id = ?').get(id) as Row);
}

export function latestQuality(ctx: Ctx, projectId: string, subject: QualitySubject, subjectId?: string): QualityReport | null {
  const r = (
    subjectId === undefined
      ? ctx.db.prepare('SELECT * FROM quality_reports WHERE project_id = ? AND subject = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(projectId, subject)
      : ctx.db.prepare('SELECT * FROM quality_reports WHERE project_id = ? AND subject = ? AND subject_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(projectId, subject, subjectId)
  ) as Row | undefined;
  return r ? map(r) : null;
}

export function listQuality(ctx: Ctx, projectId: string, limit = 40): QualityReport[] {
  return (ctx.db.prepare('SELECT * FROM quality_reports WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(projectId, limit) as Row[]).map(map);
}

export function countQuality(ctx: Ctx, projectId: string, subject: QualitySubject, subjectId: string): number {
  const r = ctx.db.prepare('SELECT COUNT(*) AS n FROM quality_reports WHERE project_id = ? AND subject = ? AND subject_id = ?').get(projectId, subject, subjectId) as { n: number };
  return Number(r.n);
}
