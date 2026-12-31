import { STAGES, type DashboardData } from '@apos/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { thumbUrl, useApi } from '../lib/api';
import { isDone, nextOf } from '../lib/decisions';
import { Icon } from './Icon';
import { coverSrc, hueOf } from './ProjectHero';

interface Entry {
  id: string;
  title: string;
  sub?: string;
  group: string;
  icon?: string;
  cover?: { src: string | null; hue: number; logo?: boolean };
  words: string;
  run: () => void;
}

const EXTRA: Array<[string, string, string]> = [
  ['overview', 'סקירה', 'grid'],
  ['review', 'חדר תיקונים', 'clapper'],
  ['motion', 'פרומפטי הנפשה', 'wand'],
  ['cut', 'חדר עריכה', 'scissors'],
  ['voiceover', 'קריינות ElevenLabs', 'mic'],
  ['autopilot', 'טייס אוטומטי', 'target'],
  ['jobs', 'משימות והרצות', 'tasks'],
  ['activity', 'היסטוריה', 'history'],
  ['time', 'זמן עבודה', 'timer'],
  ['settings', 'הגדרות', 'sliders'],
];
const RECENT = 'apos-recent-projects';
export const recentProjects = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(RECENT) ?? '[]') as string[];
  } catch {
    return [];
  }
};
/** נקרא בכניסה לפרויקט: האחרונים שהיית בהם ראשונים בחיפוש */
export function rememberProject(id: string) {
  try {
    localStorage.setItem(RECENT, JSON.stringify([id, ...recentProjects().filter((x) => x !== id)].slice(0, 8)));
  } catch {
    /* מצב פרטי */
  }
}

const clean = (s: string) => s.toLowerCase().replace(/["'׳״.,()—–-]/g, ' ').replace(/\s+/g, ' ').trim();

/** Ctrl+K: פרויקט, שלב או פעולה. "ספוט הנפשה" פותח ישר את ההנפשה של הפרויקט */
export function CommandPalette({ onClose, onNewProject, onTheme }: { onClose: () => void; onNewProject: () => void; onTheme: () => void }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { data } = useApi<DashboardData>('/api/dashboard', { pollMs: 60000 });
  const [q, setQ] = useState('');
  const [on, setOn] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const here = /^\/projects\/([^/]+)/.exec(pathname)?.[1];

  const entries = useMemo(() => {
    const go = (to: string) => () => {
      onClose();
      navigate(to);
    };
    const out: Entry[] = [];
    const recent = recentProjects();
    const rank = (id: string) => (recent.indexOf(id) < 0 ? 99 : recent.indexOf(id));
    const projects = [...(data?.projects ?? [])].sort((a, b) => rank(a.id) - rank(b.id) || Number(isDone(a)) - Number(isDone(b)));
    const tokens = clean(q).split(' ').filter(Boolean);
    const cur = projects.find((p) => p.id === here);
    const stagesOf = (p: (typeof projects)[number], group: string) => {
      for (const s of STAGES)
        out.push({ id: `${p.id}/${s.key}`, group, title: s.label, sub: p.name, icon: 'external', words: clean(`${s.number} ${s.label} ${p.name} ${p.clientName}`), run: go(`/projects/${p.id}/${s.key}`) });
      for (const [k, label, icon] of EXTRA) out.push({ id: `${p.id}/${k}`, group, title: label, sub: p.name, icon, words: clean(`${label} ${p.name} ${p.clientName}`), run: go(`/projects/${p.id}/${k}`) });
    };
    if (cur && tokens.length) stagesOf(cur, 'בפרויקט הזה');
    for (const p of projects)
      out.push({
        id: p.id,
        group: 'פרויקטים',
        title: p.name,
        sub: isDone(p) ? 'נמסר' : (nextOf(p.state)?.label ?? `${p.state.progress}%`),
        cover: { src: coverSrc(p.cover), hue: hueOf(p.id), logo: p.cover?.logo },
        words: clean(`${p.name} ${p.clientName}`),
        run: go(`/projects/${p.id}`),
      });
    const act = (id: string, title: string, icon: string, words: string, run: () => void, sub?: string) => out.push({ id, group: 'פעולות', title, sub, icon, words: clean(`${title} ${words}`), run });
    act('queue', 'תור ההחלטות', 'checkCircle', 'אישור אישורים סקירה מהירה review', go('/review'), 'כל מה שמחכה לך, אחד אחרי השני');
    if (here) act('queue-here', 'סקירה מהירה של הפרויקט', 'eye', 'שוטים אישור review', go(`/review/${here}`));
    act('new', 'פרויקט חדש', 'sparkle', 'צור פתח new', () => (onClose(), onNewProject()));
    act('home', 'היום', 'grid', 'דשבורד בית home', go('/'));
    act('brain', 'המוח', 'brain', 'ידע כללים learning', go('/learning'));
    act('dna', 'ה-DNA הקריאטיבי', 'star', 'dna כללים', go('/dna'));
    act('pe', 'PHOTOEDIT', 'palette', 'photoedit עיצוב מודעה באנר', go('/photoedit'));
    act('theme', 'החלף בהיר / כהה', 'cloud', 'ערכת צבעים theme', () => (onTheme(), onClose()));
    act('news', 'מה חדש במערכת', 'info', 'גרסה', go('/whats-new'));
    if (tokens.length > 1) for (const p of projects) if (p !== cur && tokens.some((t) => clean(`${p.name} ${p.clientName}`).includes(t))) stagesOf(p, 'שלבים');
    if (!tokens.length) return [...out.filter((e) => e.cover).slice(0, 6), ...out.filter((e) => e.group === 'פעולות').slice(0, 5)];
    return out
      .filter((e) => tokens.every((t) => e.words.includes(t)))
      .sort((a, b) => Number(b.words.startsWith(tokens[0])) - Number(a.words.startsWith(tokens[0])))
      .slice(0, 14);
  }, [data, q, here, navigate, onClose, onNewProject, onTheme]);

  // הקבוצות מוצגות ברצף, והחצים עוברים לפי הסדר שעל המסך
  const ordered = useMemo(() => {
    const groups = [...new Set(entries.map((e) => e.group))];
    return groups.flatMap((g) => entries.filter((e) => e.group === g));
  }, [entries]);
  useEffect(() => setOn(0), [q]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [on]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = ordered.length;
      if (n) setOn((x) => (x + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      ordered[on]?.run();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  return (
    <div className="cmdk-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cmdk" role="dialog" aria-modal="true" aria-label="חיפוש ופקודות" onKeyDown={onKey}>
        <div className="cmdk-in">
          <Icon n="search" holo size={20} />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="לאן? פרויקט, שלב או פעולה" role="combobox" aria-expanded="true" aria-controls="cmdk-list" aria-label="חיפוש" />
          <kbd>Esc</kbd>
        </div>
        <div className="cmdk-list" id="cmdk-list" role="listbox" ref={list}>
          {ordered.length === 0 && <div className="cmdk-none">לא מצאתי. אפשר לחפש שם לקוח ושלב, למשל "קאמי הנפשה"</div>}
          {ordered.map((e, i) => (
            <div key={`${e.group}-${e.id}`} role="presentation">
              {ordered[i - 1]?.group !== e.group && <div className="cmdk-group">{e.group}</div>}
              <button type="button" role="option" aria-selected={i === on} className="cmdk-item" onMouseMove={() => on !== i && setOn(i)} onClick={e.run}>
                {e.cover ? (
                  <span className={`cmdk-cover ${e.cover.logo ? 'is-logo' : ''}`} style={{ '--h1': e.cover.hue } as React.CSSProperties}>
                    {e.cover.src && <img src={thumbUrl(e.cover.src)} alt="" loading="lazy" />}
                  </span>
                ) : (
                  <span className="cmdk-ico">
                    <Icon n={e.icon ?? 'dot'} size={17} />
                  </span>
                )}
                <span className="cmdk-title">{e.title}</span>
                {e.sub && <span className="cmdk-sub">{e.sub}</span>}
              </button>
            </div>
          ))}
        </div>
        <div className="cmdk-foot">
          <span><kbd>↑</kbd> <kbd>↓</kbd> בחירה</span>
          <span><kbd>Enter</kbd> פתיחה</span>
          <span>טיפ: שם הלקוח ועוד שם השלב</span>
        </div>
      </div>
    </div>
  );
}
