/** עמוד הלקוח: אוהד בוחר מה הלקוח רואה, ומקבל קישור קבוע אחד לפרויקט. המערכת לא שולחת אותו לבד */
import { useEffect, useState } from 'react';
import { api, useAction, useApi } from '../lib/api';
import { fmtDate, fmtRelative } from '../lib/format';
import { copy as copyText, pageMessage } from './ShareDialog';
import { ConfirmButton, ErrorBox, InlineError, Loading, Modal } from './ui';

type Section = 'video' | 'storyboard' | 'script';
interface Page {
  url: string;
  active: boolean;
  updatedAt: string;
  viewCount: number;
  lastViewedAt: string | null;
  approvals: Partial<Record<Section, { at: string; name: string }>>;
  content: { script: { versionId: string } | null; storyboard: object | null; video: { mediaId: string } | null };
}
interface Admin {
  page: Page | null;
  scripts: Array<{ id: string; label: string; createdAt: string }>;
  sentScriptId: string | null;
  storyboard: { shots: number; withImage: number; changed: boolean } | null;
  videos: Array<{ id: string; number: number; createdAt: string }>;
}
const LABEL: Record<Section, string> = { video: 'הסרטון', storyboard: 'הסטורי בורד', script: 'התסריט' };

export function ClientPageDialog({ projectId, videoName, contactName, onClose }: { projectId: string; videoName: string; contactName: string; onClose: () => void }) {
  const { data, error, reload } = useApi<Admin>(`/api/projects/${projectId}/client-page`);
  const act = useAction();
  const [video, setVideo] = useState('');
  const [script, setScript] = useState('');
  const [board, setBoard] = useState(false);
  const [copied, setCopied] = useState(false);
  const page = data?.page ?? null;
  const c = page?.content;
  // ההודעה נכתבת לפי מה שמפורסם בפועל, ומתחדשת כשהתוכן משתנה
  const [text, setText] = useState('');
  const [msgCopied, setMsgCopied] = useState(false);
  const ready = c && page ? pageMessage(contactName, videoName, { video: !!c.video, storyboard: !!c.storyboard, script: !!c.script }, page.url) : '';
  useEffect(() => setText(ready), [ready]);

  useEffect(() => {
    if (!data) return;
    // בפעם הראשונה מסומן רק התסריט שכבר נשלח ללקוח. סטורי בורד וסרטון אוהד מוסיף בעצמו
    setVideo(data.videos.some((v) => v.id === c?.video?.mediaId) ? c!.video!.mediaId : '');
    setScript(c ? (c.script?.versionId ?? '') : (data.sentScriptId ?? ''));
    setBoard(!!c?.storyboard);
  }, [data]);

  const publish = () =>
    act.run(async () => {
      await api.post(`/api/projects/${projectId}/client-page`, { videoMediaId: video || null, scriptVersionId: script || null, storyboard: board });
      await reload();
    });
  const setActive = (active: boolean) =>
    act.run(async () => {
      await api.post(`/api/projects/${projectId}/client-page/active`, { active });
      await reload();
    });
  const copy = async () => {
    await navigator.clipboard.writeText(page!.url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const dirty = !page || (c?.video?.mediaId ?? '') !== video || (c?.script?.versionId ?? '') !== script || !!c?.storyboard !== board || (board && !!data?.storyboard?.changed);
  const approved = page ? (Object.keys(page.approvals) as Section[]) : [];

  return (
    <Modal title="עמוד ללקוח" onClose={onClose}>
      {error && !data ? (
        <ErrorBox error={error} onRetry={reload} />
      ) : !data ? (
        <Loading />
      ) : (
        <div className="stack cpage">
          <p className="small muted">הלקוח רואה רק מה שמסומן כאן, כמו שהוא ברגע הפרסום. ההערות שלו על הסרטון נכנסות לסבב התיקונים.</p>
          <InlineError error={act.error} onClose={act.clearError} />
          <label className="cpage-row">
            <span>סרטון</span>
            <select value={video} onChange={(e) => setVideo(e.target.value)} disabled={!data.videos.length}>
              <option value="">{data.videos.length ? 'לא להציג' : 'עוד אין סרטון במערכת'}</option>
              {data.videos.map((v) => (
                <option key={v.id} value={v.id}>
                  גרסה {v.number} · {fmtDate(v.createdAt)}
                </option>
              ))}
            </select>
          </label>
          <label className="cpage-row">
            <span>סטורי בורד</span>
            <select value={board ? '1' : ''} onChange={(e) => setBoard(!!e.target.value)} disabled={!data.storyboard}>
              <option value="">{data.storyboard ? 'לא להציג' : 'עוד אין סטורי בורד'}</option>
              {data.storyboard && (
                <option value="1">
                  {data.storyboard.shots} שוטים, {data.storyboard.withImage} עם תמונה
                </option>
              )}
            </select>
          </label>
          <label className="cpage-row">
            <span>תסריט</span>
            <select value={script} onChange={(e) => setScript(e.target.value)} disabled={!data.scripts.length}>
              <option value="">{data.scripts.length ? 'לא להציג' : 'עוד אין תסריט'}</option>
              {data.scripts.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.label} · {fmtDate(v.createdAt)}
                  {v.id === data.sentScriptId ? ' · נשלח ללקוח' : ''}
                </option>
              ))}
            </select>
          </label>
          {board && data.storyboard?.changed && <p className="small muted">הסטורי בורד השתנה מאז הפרסום. הלקוח עדיין רואה את הקודם.</p>}
          {page?.active && (
            <>
              <div className="cpage-link">
                <input readOnly dir="ltr" value={page.url} aria-label="קישור ללקוח" onFocus={(e) => e.target.select()} />
                <button className="btn btn-sm" onClick={() => void copy()}>{copied ? 'הועתק' : 'העתק'}</button>
                <a className="btn btn-sm" href={page.url} target="_blank" rel="noreferrer">פתח</a>
              </div>
              <p className="small muted">
                {page.viewCount ? `נפתח ${page.viewCount === 1 ? 'פעם אחת' : `${page.viewCount} פעמים`}, לאחרונה ${fmtRelative(page.lastViewedAt!)}` : 'עוד לא נפתח'}
                {approved.length > 0 && ` · הלקוח אישר: ${approved.map((s) => LABEL[s]).join(', ')}`}
              </p>
              {!dirty && (
                <>
                  <label className="small muted" htmlFor="cpage-msg">ההודעה לוואטסאפ (אפשר לערוך)</label>
                  <textarea id="cpage-msg" rows={5} value={text} onChange={(e) => setText(e.target.value)} />
                  <div className="row gap-s wrap">
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        if (!(await copyText(text))) return;
                        setMsgCopied(true);
                        setTimeout(() => setMsgCopied(false), 2000);
                      }}
                    >
                      {msgCopied ? 'הועתק' : 'העתק הודעה'}
                    </button>
                    <a className="btn btn-sm" href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer">
                      פתח בוואטסאפ
                    </a>
                  </div>
                </>
              )}
            </>
          )}
          <div className="row gap-s wrap">
            <button className="btn btn-primary" disabled={act.busy || !(video || script || board) || (!dirty && !!page?.active)} onClick={() => void publish()}>
              {!page ? 'צור קישור' : page.active ? (dirty ? 'עדכן ללקוח' : 'הכול מעודכן') : 'הפעל את הקישור'}
            </button>
            {page?.active && (
              <ConfirmButton disabled={act.busy} onConfirm={async () => void (await setActive(false))}>
                סגור את הקישור
              </ConfirmButton>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
