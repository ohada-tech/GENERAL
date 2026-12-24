import { useNavigate } from 'react-router-dom';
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

/** בפס הפרויקט: מעבר מהיר לפרויקט אחר של אותו לקוח */
export function ProjectSwitcherSelect({ siblings }: { siblings: Sibling[] }) {
  const navigate = useNavigate();
  if (!siblings.length) return null;
  const open = siblings.filter((s) => !s.done);
  const done = siblings.filter((s) => s.done);
  return (
    <select className="psw-select" value="" onChange={(e) => e.target.value && navigate(`/projects/${e.target.value}`)} aria-label="מעבר לפרויקט אחר של הלקוח">
      <option value="">עוד של הלקוח</option>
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
