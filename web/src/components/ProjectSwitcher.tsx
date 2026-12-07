import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useApi } from '../lib/api';

interface Sibling {
  id: string;
  name: string;
  done: boolean;
  updatedAt: string;
}

/** "Roll Taxi — פרסומת AI לנהגים" → "פרסומת AI לנהגים": הלקוח כבר ידוע, נשאר מה שמבדיל בין הפרויקטים */
function shortName(name: string) {
  const m = name.match(/^[^—·]+?\s[—·]\s(.+)$/);
  return (m?.[1] ?? name).trim();
}

/** פרויקטים אחרים של אותו לקוח. הקישור פותח את הפרויקט בנקודה שבה עצר, כמו מהדשבורד */
export function useSiblings(projectId: string) {
  return useApi<{ projects: Sibling[] }>(`/api/projects/${projectId}/siblings`, { pollMs: 60000 }).data?.projects ?? [];
}

/** שורה בכותרת הפרויקט: הפתוחים גלויים, אלה שנמסרו מאחורי "נמסרו (N)" */
export function ProjectSwitcher({ siblings }: { siblings: Sibling[] }) {
  const [showDone, setShowDone] = useState(false);
  if (!siblings.length) return null;
  const open = siblings.filter((s) => !s.done);
  const done = siblings.filter((s) => s.done);
  const shown = showDone ? [...open, ...done] : open;
  return (
    <div className="psw" dir="rtl">
      <span className="psw-label">עוד של הלקוח:</span>
      {shown.map((s) => (
        <Link key={s.id} to={`/projects/${s.id}`} className={`psw-chip ${s.done ? 'psw-done' : ''}`} title={s.name}>
          {s.done ? '✓ ' : ''}
          {shortName(s.name)}
        </Link>
      ))}
      {done.length > 0 && (
        <button type="button" className="psw-more" onClick={() => setShowDone((v) => !v)}>
          {showDone ? 'הסתר נמסרו' : `נמסרו (${done.length})`}
        </button>
      )}
    </div>
  );
}

/** בפס הדביק: רשימה נפתחת קומפקטית */
export function ProjectSwitcherSelect({ siblings }: { siblings: Sibling[] }) {
  const navigate = useNavigate();
  if (!siblings.length) return null;
  const open = siblings.filter((s) => !s.done);
  const done = siblings.filter((s) => s.done);
  return (
    <select className="psw-select" value="" onChange={(e) => e.target.value && navigate(`/projects/${e.target.value}`)} aria-label="מעבר לפרויקט אחר של הלקוח">
      <option value="">⇄ פרויקט אחר של הלקוח</option>
      {open.map((s) => (
        <option key={s.id} value={s.id}>
          {shortName(s.name)}
        </option>
      ))}
      {done.length > 0 && (
        <optgroup label="נמסרו">
          {done.map((s) => (
            <option key={s.id} value={s.id}>
              {shortName(s.name)}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}
