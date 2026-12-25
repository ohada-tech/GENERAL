import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { APP_VERSION, type DashboardData } from '@apos/shared';
import { WhatsNew } from './pages/WhatsNew';
import { Link, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { BrandLockup } from './components/Brand';
import { ConnectionDot, KeysModal, type Keys, type KeyStatus } from './components/Keys';
import { Login } from './components/Login';
import { NotificationBell } from './components/NotificationBell';
import { UrgentInbox } from './components/UrgentInbox';
import { ThemeToggle } from './components/ThemeToggle';
import { CommandPalette } from './components/CommandPalette';
import { ReviewQueue } from './pages/ReviewQueue';
import { decisionGroups } from './lib/decisions';
import { useTheme } from './lib/theme';
import { TimerWidget } from './components/TimerWidget';
import { Loading, MoreMenu, Tag } from './components/ui';
import { api, isCloud, useApi } from './lib/api';
import { Dashboard, NewProjectModal } from './pages/Dashboard';
import { LessonsPage } from './pages/LessonsPage';
import { DnaPage } from './pages/DnaPage';
import { InstallApp } from './components/InstallApp';
import { DevChat } from './components/DevChat';
import { ProjectPage } from './pages/ProjectPage';
import { Icon, IconDefs } from './components/Icon';

/** PHOTOEDIT — עורך העיצובים הסטטיים; נטען רק כשנכנסים אליו */
const PhotoEditApp = lazy(() => import('./photoedit/ui/PhotoEditApp'));

export interface Health {
  ok: boolean;
  owner: string;
  openai: KeyStatus & { defaultModel: string };
  keys?: Keys;
  /** מנוע ה-AI: openai (שרת, עם מפתחות) או claude (בגרסת הענן של claude.ai, מובנה) */
  engine?: 'openai' | 'claude';
  providers: Array<{ id: string; label: string; configured: boolean; demo: boolean }>;
}

/** שער התחברות: בשרת הענן נדרשת סיסמה; מקומית ובגרסת claude.ai — לא. */
export function App() {
  const me = useApi<{ authRequired: boolean; authenticated: boolean }>(isCloud() ? null : '/api/auth/me');
  const { pathname } = useLocation();
  useEffect(() => {
    const on = () => void me.reload();
    window.addEventListener('apos:unauthorized', on);
    return () => window.removeEventListener('apos:unauthorized', on);
  }, [me.reload]);
  if (!isCloud() && me.loading && !me.data) return <Loading />;
  if (me.data?.authRequired && !me.data.authenticated) return <Login onDone={me.reload} />;
  if (pathname.startsWith('/photoedit')) return <Suspense fallback={<Loading />}><PhotoEditApp /></Suspense>;
  return <Shell canLogout={!!me.data?.authRequired} />;
}

function Shell({ canLogout }: { canLogout: boolean }) {
  const health = useApi<Health>('/api/health', { pollMs: 30000 });
  const [keysOpen, setKeysOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const [creating, setCreating] = useState(false);
  const { pathname } = useLocation();
  const theme = useTheme();
  const dash = useApi<DashboardData>('/api/dashboard', { pollMs: 60000 });
  const waiting = useMemo(() => decisionGroups(dash.data).length, [dash.data]);
  const full = pathname.startsWith('/review');
  const closePalette = useCallback(() => setPalette(false), []);
  // Ctrl+K מכל מקום (לפי המקש הפיזי, גם כשהמקלדת בעברית)
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === 'KeyK') {
        e.preventDefault();
        setPalette((x) => !x);
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
  const logout = async () => {
    await api.post('/api/auth/logout');
    window.dispatchEvent(new Event('apos:unauthorized'));
  };
  return (
    <div className="app">
      <IconDefs />
      {!full && (
      <header className="topbar">
        <Link to="/" className="brand" aria-label="AI Production AP — לדשבורד">
          <BrandLockup />
        </Link>
        <nav className="top-nav" aria-label="ניווט ראשי">
          <NavLink to="/" end>היום</NavLink>
          <NavLink to="/review" className="top-queue">
            <span><span className="tq-long">תור </span>החלטות</span> {waiting > 0 && <span className="top-count">{waiting}</span>}
          </NavLink>
          <NavLink to="/learning">המוח</NavLink>
          <NavLink to="/dna">DNA</NavLink>
          <Link to="/photoedit" title="עורך עיצובים סטטיים: מודעות, באנרים ופוסטים">PHOTOEDIT</Link>
        </nav>
        <button className="top-search" onClick={() => setPalette(true)} aria-label="חיפוש ופקודות" title="חיפוש ופקודות (Ctrl+K)">
          <Icon n="search" /> <span>לאן?</span> <kbd>Ctrl K</kbd>
        </button>
        <div className="topbar-side">
          <TimerWidget />
          {health.error ? (
            <Tag tone="danger">השרת לא זמין</Tag>
          ) : health.data?.engine === 'claude' ? (
            <Tag tone={health.data.openai.verified ? 'auto' : 'warn'} title={health.data.openai.lastError ?? undefined}>
              {health.data.openai.verified ? <>AI מחובר <Icon n="check" /></> : 'AI לא זמין כאן'}
            </Tag>
          ) : (
            <ConnectionDot keys={health.data?.keys} onClick={() => setKeysOpen(true)} />
          )}
          <UrgentInbox />
          <NotificationBell />
          {!isCloud() && <DevChat />}
          <MoreMenu label="תפריט">
            <Link className="btn-link top-more-nav" to="/review">תור החלטות</Link>
            <Link className="btn-link top-more-nav" to="/learning">המוח</Link>
            <Link className="btn-link top-more-nav" to="/dna">DNA</Link>
            <Link className="btn-link top-more-nav" to="/photoedit">PHOTOEDIT</Link>
            <button className="btn-link" onClick={() => setCreating(true)}><Icon n="plus" /> פרויקט חדש</button>
            {!isCloud() && <ThemeToggle theme={theme} />}
            <button className="btn-link" onClick={() => setKeysOpen(true)}>חיבורים ומפתחות</button>
            <Link className="btn-link" to="/whats-new">מה חדש · AP {APP_VERSION}</Link>
            {!isCloud() && <InstallApp />}
            {canLogout && <button className="btn-link" onClick={logout}>יציאה</button>}
          </MoreMenu>
        </div>
      </header>
      )}
      <main className={full ? 'main-full' : 'main'}>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/review" element={<ReviewQueue key="all" />} />
          <Route path="/review/:id" element={<ReviewQueue key={pathname} />} />
          <Route path="/learning" element={<LessonsPage />} />
          <Route path="/dna" element={<DnaPage />} />
          <Route path="/whats-new" element={<WhatsNew />} />
          <Route path="/projects/:id" element={<ProjectPage health={health.data} />} />
          <Route path="/projects/:id/:tab" element={<ProjectPage health={health.data} />} />
          <Route path="*" element={<div className="empty">העמוד לא נמצא. <Link to="/">לדשבורד</Link></div>} />
        </Routes>
      </main>
      {palette && <CommandPalette onClose={closePalette} onNewProject={() => setCreating(true)} onTheme={() => theme.setPref(theme.resolved === 'dark' ? 'light' : 'dark')} />}
      {creating && <NewProjectModal onClose={() => setCreating(false)} />}
      {keysOpen && health.data?.keys && <KeysModal keys={health.data.keys} onClose={() => setKeysOpen(false)} onChanged={health.reload} />}
    </div>
  );
}
