import { DNA_CHECK_LABELS, DNA_DOC_KEYS, DNA_STAGE_LABELS, DNA_STATUS_LABELS, DNA_STRENGTH_LABELS, type DnaDocKey, type DnaOverview, type DnaRule } from '@apos/shared';
import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Empty, ErrorBox, InlineError, Loading, Tag } from '../components/ui';
import { api, useAction } from '../lib/api';
import { useServerApi } from '../lib/autopilot';
import { fmtRelative } from '../lib/format';

/* ה-DNA הקריאטיבי: הכללים שהטייס כותב ובודק לפיהם, לפי היקף (סטודיו / סוג סרטון / לקוח), והמסמכים. כל התוכן מהשרת */

const DOC_LABELS: Record<DnaDocKey, string> = {
  persona: 'פרסונה: מי המנהל הקריאטיבי',
  genres: 'סוגי סרטונים',
  pronunciation: 'הגייה בקריינות',
  policy: 'גבולות',
  conflicts: 'סתירות',
  defaults: 'ברירות מחדל לשאלות המקדימות',
  edit: 'מדידות העריכה',
};

type ScopeKind = 'studio' | 'genre' | 'client' | 'project';
const KIND_ORDER: ScopeKind[] = ['studio', 'genre', 'client', 'project'];
const kindOf = (scope: string): ScopeKind => (scope.startsWith('genre:') ? 'genre' : scope.startsWith('client:') ? 'client' : scope.startsWith('project:') ? 'project' : 'studio');
/** תווית ההיקף כמו שהיא מגיעה מהשרת, בלי הקידומת הטכנית */
const scopeLabel = (scope: string) => {
  const k = kindOf(scope);
  const rest = scope.slice(scope.indexOf(':') + 1);
  return k === 'studio' ? 'הסטודיו: תמיד' : k === 'genre' ? `סוג סרטון: ${rest}` : k === 'client' ? `לקוח: ${rest}` : `פרויקט: ${rest}`;
};
const STATUS_ORDER: Record<DnaRule['status'], number> = { candidate: 0, active: 1, off: 2 };
const STATUS_TONE: Record<DnaRule['status'], string> = { candidate: 'warn', active: 'ok', off: 'planned' };

export function DnaPage() {
  const dna = useServerApi<DnaOverview>('/api/dna');
  const act = useAction();
  const [doc, setDoc] = useState<DnaDocKey>('persona');
  const [filter, setFilter] = useState<'all' | 'candidate'>('all');
  const [q, setQ] = useState('');

  const groups = useMemo(() => {
    const rules = (dna.data?.rules ?? []).filter((r) => (filter === 'all' || r.status === 'candidate') && (!q.trim() || `${r.rule} ${r.why} ${r.area} ${r.scope}`.toLowerCase().includes(q.trim().toLowerCase())));
    const m = new Map<string, DnaRule[]>();
    for (const r of rules) m.set(r.scope, [...(m.get(r.scope) ?? []), r]);
    return [...m.entries()]
      .map(([scope, list]) => ({ scope, list: list.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]) }))
      .sort((a, b) => KIND_ORDER.indexOf(kindOf(a.scope)) - KIND_ORDER.indexOf(kindOf(b.scope)) || a.scope.localeCompare(b.scope));
  }, [dna.data, filter, q]);

  if (dna.serverOnly)
    return (
      <div className="page">
        <h1>ה-DNA הקריאטיבי</h1>
        <p className="muted">זמין רק בשרת</p>
      </div>
    );
  if (dna.loading && !dna.data) return <Loading />;
  if (dna.error && !dna.data) return <ErrorBox error={dna.error} onRetry={dna.reload} />;
  const d = dna.data!;
  const ruleText = new Map(d.rules.map((x) => [x.id, x.rule]));
  const run = async (fn: () => Promise<unknown>) => {
    if (await act.run(fn)) await dna.reload();
  };

  return (
    <div className="page dna-page">
      <div className="page-head">
        <div>
          <h1>ה-DNA הקריאטיבי</h1>
          <p className="muted">
            הכללים שהטייס כותב ובודק לפיהם. מועמד נכנס לתוקף רק כשאתה מאשר אותו. כלל של לקוח חל רק על הלקוח הזה, וכלל של סוג סרטון רק על הסוג. לספר הידע הישן: <Link to="/learning">המוח</Link>
          </p>
        </div>
        <div className="row gap-s wrap">
          <Tag tone="ok">פעילים {d.counts.active}</Tag>
          <Tag tone="warn">מועמדים {d.counts.candidate}</Tag>
          <Tag tone="danger">חוקי ברזל {d.counts.iron}</Tag>
          {d.updatedAt && <span className="muted small">עודכן {fmtRelative(d.updatedAt)}</span>}
        </div>
      </div>
      <InlineError error={act.error} onClose={act.clearError} />

      <ImportCard onDone={dna.reload} />

      <div className="row gap-s">
        <div className="chips">
          <button className={`chip ${filter === 'all' ? 'chip-on' : ''}`} onClick={() => setFilter('all')}>
            כל הכללים
          </button>
          <button className={`chip ${filter === 'candidate' ? 'chip-on' : ''}`} onClick={() => setFilter('candidate')}>
            רק מועמדים לאישור ({d.counts.candidate})
          </button>
        </div>
        <input className="fold-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="חיפוש בכללים" aria-label="חיפוש בכללים" />
      </div>

      {groups.length === 0 ? (
        <Empty title={q.trim() ? 'אין כלל שמתאים לחיפוש' : filter === 'candidate' ? 'אין מועמדים שמחכים לאישור' : 'עדיין אין כללים'}>
          <div className="muted">אפשר לייבא קובץ כללים למעלה, או לחכות שהמערכת תלמד מההערות שלך.</div>
        </Empty>
      ) : (
        groups.map((g) => (
          <details key={`${g.scope}-${filter}-${q ? 1 : 0}`} className="card fold" open={filter === 'candidate' || !!q}>
            <summary>
              <h2>{scopeLabel(g.scope)}</h2> <span className="muted small">{g.list.length} כללים</span>
            </summary>
            <ul className="action-list dna-rules">
              {g.list.map((r) => (
                <RuleRow key={r.id} rule={r} busy={act.busy} run={run} conflictText={r.conflictsWith ? (ruleText.get(r.conflictsWith) ?? '') : ''} />
              ))}
            </ul>
          </details>
        ))
      )}

      <section className="card stack">
        <h2>מסמכים</h2>
        <div className="chips">
          {DNA_DOC_KEYS.map((k) => (
            <button key={k} className={`chip ${doc === k ? 'chip-on' : ''}`} onClick={() => setDoc(k)}>
              {DOC_LABELS[k]}
            </button>
          ))}
        </div>
        <DocEditor key={doc} docKey={doc} onSaved={dna.reload} />
      </section>
    </div>
  );
}

function RuleRow({ rule: r, busy, run, conflictText }: { rule: DnaRule; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void>; conflictText: string }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(r.rule);
  const [why, setWhy] = useState(r.why);
  return (
    <li className="stack-xs dna-rule" style={{ opacity: r.status === 'off' ? 0.55 : 1 }}>
      <div className="row gap-s wrap">
        <Tag tone={STATUS_TONE[r.status]}>{DNA_STATUS_LABELS[r.status]}</Tag>
        <Tag tone={r.strength === 'iron' ? 'danger' : 'neutral'}>{DNA_STRENGTH_LABELS[r.strength]}</Tag>
        <span className="muted small">
          {DNA_STAGE_LABELS[r.stage]}
          {r.area && ` · ${r.area}`} · {DNA_CHECK_LABELS[r.checkHow]}
        </span>
        <span className="muted small" title="כמה פעמים הכלל נתמך בהערות ובפרויקטים">
          אישורים וראיות: {r.evidenceCount}
        </span>
        {r.ownerEdited && <Tag tone="manual">נערך בידיך</Tag>}
      </div>
      {editing ? (
        <div className="stack gap-s">
          <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          <input placeholder="למה (לא חובה)" value={why} onChange={(e) => setWhy(e.target.value)} />
          <div className="row gap-s">
            <button
              className="btn btn-sm"
              disabled={busy || text.trim().length < 4}
              onClick={() => run(async () => (await api.patch(`/api/dna/rules/${encodeURIComponent(r.id)}`, { rule: text.trim(), why: why.trim() }), setEditing(false), true))}
            >
              שמור
            </button>
            <button className="btn btn-sm btn-ghost" onClick={() => (setText(r.rule), setWhy(r.why), setEditing(false))}>
              ביטול
            </button>
          </div>
        </div>
      ) : (
        <>
          <span>{r.rule}</span>
          {r.why && <span className="muted small">למה: {r.why}</span>}
          {r.conflictsWith && <span className="small">סותר את הכלל: "{conflictText || 'כלל שנמחק'}". אישור יכבה את הישן אם הוא באותו היקף</span>}
        </>
      )}
      {!editing && (
        <div className="row gap-s">
          {r.status === 'candidate' && (
            <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => run(() => api.post(`/api/dna/rules/${encodeURIComponent(r.id)}/confirm`))}>
              אשר כלל
            </button>
          )}
          <button className="btn btn-sm btn-ghost" onClick={() => setEditing(true)}>
            ערוך
          </button>
          {r.status !== 'candidate' && (
            <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => run(() => api.patch(`/api/dna/rules/${encodeURIComponent(r.id)}`, { status: r.status === 'off' ? 'active' : 'off' }))}>
              {r.status === 'off' ? 'הפעל' : 'כבה'}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function DocEditor({ docKey, onSaved }: { docKey: DnaDocKey; onSaved: () => Promise<void> }) {
  const doc = useServerApi<{ key: string; content: string }>(`/api/dna/docs/${docKey}`);
  const act = useAction();
  const [draft, setDraft] = useState<string | null>(null);
  if (doc.serverOnly) return <p className="muted small">זמין רק בשרת</p>;
  if (doc.loading && !doc.data) return <Loading />;
  if (doc.error && !doc.data) return <ErrorBox error={doc.error} onRetry={doc.reload} />;
  const content = doc.data?.content ?? '';
  const value = draft ?? content;
  const json = docKey === 'genres' || docKey === 'pronunciation' || docKey === 'defaults' || docKey === 'edit';
  const save = async () => {
    const out = await act.run(() => api.put<{ key: string; content: string }>(`/api/dna/docs/${docKey}`, { content: value }));
    if (out) {
      doc.setData(out);
      setDraft(null);
      await onSaved();
    }
  };
  return (
    <div className="stack gap-s">
      {!content && draft === null && <p className="muted small">המסמך ריק.</p>}
      <textarea className={json ? "dna-doc" : undefined} rows={14} dir={json ? 'ltr' : undefined} value={value} onChange={(e) => setDraft(e.target.value)} />
      <div className="row gap-s">
        <button className="btn btn-sm btn-primary" disabled={act.busy || draft === null || draft === content} onClick={save}>
          שמור מסמך
        </button>
        {draft !== null && draft !== content && (
          <button className="btn btn-sm btn-ghost" onClick={() => setDraft(null)}>
            בטל שינויים
          </button>
        )}
        {json && <span className="muted small">מסמך JSON: פריט פגום ידחה את השמירה כולה</span>}
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
    </div>
  );
}

interface ImportResult {
  added: number;
  updated: number;
  kept: number;
  off: number;
  errors: string[];
  docs: string[];
}

function ImportCard({ onDone }: { onDone: () => Promise<void> }) {
  const act = useAction();
  const [result, setResult] = useState<ImportResult | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setResult(null);
    const out = await act.run(async () => {
      let body: unknown;
      try {
        body = JSON.parse(await f.text());
      } catch {
        throw new Error('הקובץ הוא לא JSON תקין');
      }
      return api.post<ImportResult>('/api/dna/import', body);
    });
    if (file.current) file.current.value = '';
    if (out) {
      setResult(out);
      await onDone();
    }
  };
  return (
    <section className="card stack">
      <div className="row between wrap">
        <div>
          <h2>ייבוא וגיבוי</h2>
          <p className="muted small">קובץ JSON עם rules ו-docs. מיזוג לפי מזהה: מה שערכת או כיבית לא נדרס.</p>
        </div>
        <div className="row gap-s">
          <label className={`btn btn-sm ${act.busy ? 'disabled' : ''}`}>
            {act.busy ? 'מייבא…' : 'ייבוא מקובץ'}
            <input ref={file} type="file" accept="application/json,.json" hidden disabled={act.busy} onChange={(e) => onFile(e.target.files?.[0])} />
          </label>
          <a className="btn btn-sm btn-ghost" href="/api/dna/export" download="dna-export.json">
            ייצוא גיבוי
          </a>
        </div>
      </div>
      {result && (
        <div className="stack-xs small">
          <span>
            נוספו {result.added} · עודכנו {result.updated} · נשארו {result.kept} · כבויים שנשארו כבויים {result.off}
            {result.docs.length > 0 && ` · מסמכים: ${result.docs.length}`}
          </span>
          {result.errors.length > 0 && (
            <ul className="action-list">
              {result.errors.map((e) => (
                <li key={e} className="muted">
                  {e}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <InlineError error={act.error} onClose={act.clearError} />
    </section>
  );
}
