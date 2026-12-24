/**
 * עלות פרויקט בשורה אחת: קרדיטים בהיגספילד ($), טוקנים של Claude Code ו-≈% מהמגבלה השבועית.
 * הנתונים מסונכרנים מהמחשב של אוהד — מוצג גם מתי עודכנו.
 */
import { fmtTokens, weeklyWindow, type PlanUsage, type ProjectUsage } from '@apos/shared';
import { fmtRelative } from '../lib/format';
import claudeLogo from '../assets/brands/claude.webp';
import higgsfieldLogo from '../assets/brands/higgsfield.webp';
import kieLogo from '../assets/brands/kie.webp';

const BRANDS = {
  claude: { src: claudeLogo, name: 'Claude' },
  higgsfield: { src: higgsfieldLogo, name: 'Higgsfield' },
  kie: { src: kieLogo, name: 'KIE' },
} as const;

/** הלוגו של הספק שעליו נוצל הקרדיט */
export function BrandLogo({ brand }: { brand: keyof typeof BRANDS }) {
  const b = BRANDS[brand];
  return <img className="vendor-logo" src={b.src} alt={b.name} title={b.name} width={16} height={16} />;
}

export function UsageLine({ usage, compact }: { usage?: ProjectUsage | null; compact?: boolean }) {
  if (!usage) return null;
  const t = usage.tokens;
  const kie = usage.kieCredits ?? 0;
  const title = [
    `Higgsfield: ${usage.hfCredits} קרדיטים ≈ $${usage.hfUsd}`,
    ...(kie ? [`KIE: ${kie} קרדיטים ≈ $${usage.kieUsd}`] : []),
    `Claude Code: ${t.total.toLocaleString('he-IL')} טוקנים (קלט ${fmtTokens(t.input + t.cacheWrite)} · פלט ${fmtTokens(t.output)} · מטמון ${fmtTokens(t.cacheRead)}) ב-${usage.sessions} סשנים`,
    usage.weekPct !== null ? `≈${usage.weekPct}% מהמגבלה השבועית (${Math.round(usage.weekShare * 100)}% מהשימוש השבוע)` : `${Math.round(usage.weekShare * 100)}% מהשימוש השבוע`,
    `עודכן ${fmtRelative(usage.updatedAt)}`,
  ].join('\n');
  return (
    <div className={`usage-line ${compact ? 'small' : ''}`} title={title} onClick={(e) => e.stopPropagation()}>
      <span>
        <BrandLogo brand="higgsfield" /> {usage.hfCredits.toLocaleString('he-IL')} קרדיטים · ${usage.hfUsd.toLocaleString('he-IL')}
      </span>
      {kie > 0 && (
        <span>
          <BrandLogo brand="kie" /> {kie.toLocaleString('he-IL')} קרדיטים · ${usage.kieUsd.toLocaleString('he-IL')}
        </span>
      )}
      <span>
        <BrandLogo brand="claude" /> {fmtTokens(t.total)} טוקנים
        {usage.weekPct !== null && <> · ≈{usage.weekPct}% שבועי</>}
      </span>
    </div>
  );
}

/** מגבלות החשבון (5 שעות / שבועי) לראש הדשבורד */
export function PlanLine({ plan }: { plan?: PlanUsage | null }) {
  // מדידה בת יותר מיומיים מטעה: עדיף לא להציג
  if (!plan || Date.now() - Date.parse(plan.at) > 2 * 86_400_000) return null;
  const weekly = weeklyWindow(plan);
  const short = plan.windows.find((w) => /5|hour|שעות/i.test(w.label));
  return (
    <div className="usage-line small" title={plan.windows.map((w) => `${w.label}: ${w.percentUsed}%`).join('\n') + `\nנמדד ${fmtRelative(plan.at)}`}>
      <span>
        <BrandLogo brand="claude" /> Claude Code:
      </span>
      {short && <span>{short.percentUsed}% מ-5 שעות</span>}
      {weekly && <span>{weekly.percentUsed}% מהמגבלה השבועית</span>}
      <span className="muted">· {fmtRelative(plan.at)}</span>
    </div>
  );
}
