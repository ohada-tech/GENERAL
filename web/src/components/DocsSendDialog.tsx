/**
 * "שלח כ-Docs" (אוהד 23.12): קישור ישיר לתסריט ב-Google Docs + הודעת וואטסאפ מוכנה + סימון "נשלח ללקוח".
 * הקישור נשמר על הגרסה. שום דבר לא מסומן כנשלח עד הלחיצה.
 */
import type { ScriptVersion } from '@apos/shared';
import { useEffect, useState } from 'react';
import { api, useAction } from '../lib/api';
import { copy, message } from './ShareDialog';
import { InlineError, Modal, Tag } from './ui';
import { Icon } from './Icon';

interface DocLink {
  url: string;
  clientNo: number;
}

export function DocsSendDialog({
  version,
  videoName,
  contactName,
  alreadySent,
  onChanged,
  onClose,
}: {
  version: ScriptVersion;
  videoName: string;
  contactName: string;
  /** הגרסה כבר סומנה כנשלחה ב-Google Docs */
  alreadySent: boolean;
  onChanged: () => Promise<void> | void;
  onClose: () => void;
}) {
  const act = useAction();
  const [saved, setSaved] = useState<DocLink | null>(null);
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [sent, setSent] = useState(alreadySent);
  const [copied, setCopied] = useState<'link' | 'msg' | null>(null);

  const take = (l: DocLink | undefined) => {
    if (!l) return;
    setSaved(l);
    setUrl(l.url);
    if (l.url) setText(message(contactName, videoName, l.clientNo, l.url));
  };
  useEffect(() => {
    void act.run(() => api.get<DocLink>(`/api/scripts/${version.id}/doc-link`)).then(take);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version.id]);

  const save = async () => {
    if (!saved || url.trim() === saved.url) return;
    take(await act.run(() => api.post<DocLink>(`/api/scripts/${version.id}/doc-link`, { url })));
  };
  const mark = async () => {
    const r = await act.run(() => api.post(`/api/scripts/${version.id}/sent`, { via: 'gdoc' }));
    if (!r) return;
    setSent(true);
    await onChanged();
  };
  const flash = (k: 'link' | 'msg') => {
    setCopied(k);
    window.setTimeout(() => setCopied(null), 1800);
  };
  const ready = !!saved?.url && url.trim() === saved.url;

  return (
    <Modal title={`שלח כ-Google Docs · v${version.label}`} onClose={onClose}>
      <div className="stack share-dialog">
        <label className="small muted" htmlFor="docs-url">
          הקישור למסמך ב-Google Docs. לוודא שהשיתוף פתוח לכל מי שיש לו את הקישור
        </label>
        <div className="row gap-s">
          <input
            id="docs-url"
            className="grow"
            dir="ltr"
            value={url}
            placeholder="https://docs.google.com/document/d/…"
            onChange={(e) => setUrl(e.target.value)}
            onBlur={() => void save()}
            onKeyDown={(e) => e.key === 'Enter' && void save()}
          />
          {ready ? (
            <button className="btn btn-sm" onClick={async () => (await copy(saved!.url)) && flash('link')}>
              {copied === 'link' ? <>הועתק <Icon n="check" /></> : 'העתק קישור'}
            </button>
          ) : (
            <button className="btn btn-sm" disabled={act.busy || !url.trim()} onClick={() => void save()}>
              שמור קישור
            </button>
          )}
        </div>
        {ready && (
          <>
            <label className="small muted" htmlFor="docs-msg">ההודעה לוואטסאפ (אפשר לערוך)</label>
            <textarea id="docs-msg" rows={5} value={text} onChange={(e) => setText(e.target.value)} />
            <div className="row gap-s wrap">
              <a className="btn btn-primary" href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer">
                פתח בוואטסאפ
              </a>
              <button className="btn" onClick={async () => (await copy(text)) && flash('msg')}>
                {copied === 'msg' ? <>הועתק <Icon n="check" /></> : 'העתק הודעה'}
              </button>
              <a className="btn btn-ghost" href={saved!.url} target="_blank" rel="noopener noreferrer">
                פתח את המסמך
              </a>
            </div>
            <div className="share-status">
              {sent ? (
                <Tag tone="ok">
                  <Icon n="send" /> סומן כנשלח ללקוח
                </Tag>
              ) : (
                <button className="btn btn-sm" disabled={act.busy} onClick={mark}>
                  סמן שנשלח ללקוח
                </button>
              )}
            </div>
          </>
        )}
      </div>
      <InlineError error={act.error} onClose={act.clearError} />
    </Modal>
  );
}
