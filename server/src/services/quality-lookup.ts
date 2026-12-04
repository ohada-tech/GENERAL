/** דוחות איכות לפי מה שנבדק בפועל (טביעת אצבע), ולא לפי "הדוח האחרון": דוח ישן לא מאשר תוכן חדש */
import type { QualityIssue, QualityReport, QualitySubject, QualityVerdict } from '@apos/shared';
import type { Ctx } from '../context.js';
import { parse } from '../db/db.js';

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

/** כל הדוחות על אותו תוכן בדיוק, מהחדש לישן. subjectId = רק של הפריט הזה */
export function reportsOf(ctx: Ctx, projectId: string, subject: QualitySubject, artifact: string, subjectId?: string): QualityReport[] {
  if (!artifact) return [];
  const rows = (
    subjectId === undefined
      ? ctx.db.prepare('SELECT * FROM quality_reports WHERE project_id = ? AND subject = ? AND artifact = ? ORDER BY created_at DESC, rowid DESC LIMIT 20').all(projectId, subject, artifact)
      : ctx.db
          .prepare('SELECT * FROM quality_reports WHERE project_id = ? AND subject = ? AND artifact = ? AND subject_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20')
          .all(projectId, subject, artifact, subjectId)
  ) as Row[];
  return rows.map(map);
}
