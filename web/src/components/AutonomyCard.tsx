import type { AutonomyMetrics } from '@apos/shared';
import { fmtCredits, useServerApi } from '../lib/autopilot';

/**
 * מדדי עצמאות (מודול H): כמה פעמים נכנסת ידנית, כמה תיקונים, זמן ההפקה, כמה עלה וציון האיכות.
 * בלי project — כל הסטודיו (בדשבורד); עם project — הפרויקט הזה (בלשונית הטייס).
 */
export function AutonomyCard({ projectId }: { projectId?: string }) {
  const url = projectId ? `/api/metrics/autonomy?project=${encodeURIComponent(projectId)}` : '/api/metrics/autonomy';
  const { data, error, loading, serverOnly } = useServerApi<AutonomyMetrics>(url, 60_000);
  const title = projectId ? 'מדדי עצמאות בפרויקט' : 'מדדי עצמאות';
  // בדשבורד (בלי פרויקט) לא מציגים כרטיס ריק בענן; בלשונית הטייס ההודעה במקומה
  if (serverOnly)
    return projectId ? (
      <section className="card ap-metrics">
        <h2>{title}</h2>
        <p className="muted small">זמין רק בשרת</p>
      </section>
    ) : null;
  if (loading && !data) return null;
  if (error && !data)
    return (
      <section className="card ap-metrics">
        <h2>{title}</h2>
        <p className="muted small">המדדים לא נטענו: {error}</p>
      </section>
    );
  if (!data) return null;
  const hours = (h: number | null) => (h === null ? 'אין עדיין' : h < 1 ? `${Math.round(h * 60)} דק׳` : `${Math.round(h * 10) / 10} שע׳`);
  const cells: Array<{ label: string; value: string; hint: string }> = [
    { label: 'התערבויות ידניות', value: String(data.interventions), hint: 'פעולות שעשית בעצמך: אישורים, תיקונים, העלאות' },
    {
      label: 'תיקונים',
      value: String(data.corrections),
      hint: `הערות תיקון שלך${data.clientCorrections ? ` · ועוד ${data.clientCorrections} של הלקוח` : ''}${data.selfFixes ? ` · ${data.selfFixes} תוקנו לבד` : ''}`,
    },
    { label: 'זמן הפקה', value: hours(data.leadHours), hint: `מהאפיון לתוצר · ${hours(data.workHours)} עבודה מתועדת` },
    { label: 'עלות', value: fmtCredits(data.credits), hint: 'קרדיטים של היגספילד שיצאו' },
    { label: 'ציון איכות סופי', value: data.qualityScore === null ? 'לא נבדק' : String(Math.round(data.qualityScore)), hint: 'מהבדיקה הסופית של הסרטון' },
  ];
  return (
    <section className="card ap-metrics">
      <div className="row between wrap">
        <h2>{title}</h2>
        {data.stops > 0 && (
          <span className="muted small">
            עצירות שחיכו לך: {data.stops}
            {data.blockedHours ? ` · ${Math.round(data.blockedHours)} שעות חסומות` : ''}
          </span>
        )}
      </div>
      <dl className="ap-metrics-grid">
        {cells.map((c) => (
          <div key={c.label} title={c.hint}>
            <dt>{c.label}</dt>
            <dd>{c.value}</dd>
            <span className="muted small">{c.hint}</span>
          </div>
        ))}
      </dl>
    </section>
  );
}
