/**
 * "אשר סטורי בורד קיים": התמונות שכבר בסטורי בורד מאושרות כמו שהן (בלי ליצור מחדש),
 * ובאותו חלון בוחרים איך להנפיש (מסלול, מודל, איכות, חלוקה). הלחיצה על "הנפש" מאשרת ומריצה, ועוברים לשלב ההנפשה.
 */
import type { Media, Shot } from '@apos/shared';
import { useState } from 'react';
import { api, useAction } from '../lib/api';
import { AnimationRunPanel } from './AnimationRunPanel';
import { Icon } from './Icon';
import { InlineError, Modal } from './ui';

export interface BoardImages {
  shots: Shot[];
  /** לכמה שוטים כבר יש תמונה */
  withImage: number;
  /** למה עוד אי אפשר לאשר ('' = אפשר) */
  blocked: string;
}

export function boardImages(shots: Shot[], hasImage: (s: Shot) => boolean, inFix: (s: Shot) => boolean): BoardImages {
  const nums = (list: Shot[]) => list.map((s) => `#${s.number}`).join(', ');
  const missing = shots.filter((s) => !hasImage(s));
  const fixing = shots.filter(inFix);
  const blocked = [missing.length ? `חסרה תמונה: ${nums(missing)}` : '', fixing.length ? `מחכים לתיקון או לתמונה חדשה: ${nums(fixing)}` : ''].filter(Boolean).join(' · ');
  return { shots, withImage: shots.length - missing.length, blocked };
}

export function ApproveBoardButton(props: {
  projectId: string;
  board: BoardImages;
  /** שלב התמונות כבר אושר — הכפתור נעלם, אבל חלון פתוח נשאר (למשל אם ההרצה נכשלה אחרי האישור) */
  approved: boolean;
  /** הרצת תמונות פעילה — האישור יחכה שהיא תסתיים או תיעצר */
  imagesActive: boolean;
  /** הקליפים הקיימים לכל שוט: שוט שכבר הונפש לא רץ שוב */
  clips: Array<{ shotId: string | null; media: Media | null }>;
  defaultRoute: 'unlimited' | 'credits';
  hfActive: boolean;
  agentActive: boolean;
  onChanged: () => Promise<void> | void;
  /** אחרי האישור / ההרצה: מעבר לשלב ההנפשה */
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const act = useAction();
  const { board } = props;
  const blocked = props.imagesActive ? 'יש הרצת תמונות פעילה. עצור אותה או חכה שתסתיים' : board.blocked;
  const approve = () => api.post(`/api/projects/${props.projectId}/production/images/approve-existing`, {});
  const done = async () => {
    await props.onChanged();
    setOpen(false);
    props.onDone();
  };
  const clipOf = new Map(props.clips.map((c) => [c.shotId, c.media]));
  return (
    <>
      {!props.approved && (
        <button className="btn btn-primary" disabled={!!blocked} title={blocked || 'התמונות שבסטורי בורד מאושרות כמו שהן, בלי ליצור אותן שוב, ובוחרים איך להנפיש'} onClick={() => setOpen(true)}>
          <Icon n="check" /> אשר סטורי בורד קיים והמשך להנפשה
        </button>
      )}
      {!props.approved && blocked && <span className="small muted">{blocked}</span>}
      {open && (
        <Modal title="אישור הסטורי בורד ומעבר להנפשה" onClose={() => setOpen(false)} wide>
          <div className="stack">
            <p>
              {board.shots.length} התמונות של הסטורי בורד יאושרו כמו שהן, בלי ליצור אותן שוב. בחר איך להנפיש. הלחיצה על "הנפש" מאשרת ומתחילה להריץ.
            </p>
            <AnimationRunPanel
              projectId={props.projectId}
              items={board.shots.map((s) => ({ shotId: s.id, media: clipOf.get(s.id) ?? null }))}
              shots={board.shots}
              defaultRoute={props.defaultRoute}
              hfActive={props.hfActive}
              agentActive={props.agentActive}
              busy={act.busy || (!!blocked && !props.approved)}
              before={approve}
              onChanged={done}
            />
            <div className="row gap-s wrap">
              <button
                className="btn"
                disabled={act.busy || !!blocked}
                onClick={() =>
                  void act.run(async () => {
                    await approve();
                    await done();
                  })
                }
              >
                רק לאשר, ההנפשה אחר כך
              </button>
            </div>
            <InlineError error={act.error} onClose={act.clearError} />
          </div>
        </Modal>
      )}
    </>
  );
}
