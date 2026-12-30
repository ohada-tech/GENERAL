/** משימות הרקע של הטייס ושל ה-DNA. כל אחת ממומשת בשירות שלה — כאן רק הרישום. */
import type { JobHandler } from './handlers.js';
import { chooseConcept, extractIntel } from '../services/creative.js';
import { dnaLearnHandler } from '../services/dna-learn.js';
import { preflightGapsHandler } from '../services/preflight.js';
import { scriptCalibrateHandler, scriptQaHandler } from '../services/script-calibrate.js';
import { sfxHandler } from '../services/sfx.js';
import { storyboardQaHandler } from '../services/storyboard-qa.js';
import { onVoiceChecked } from '../services/voice-auto.js';
import { voiceQaHandler } from '../services/voice-qa.js';
import { voSegmentHandler } from '../services/lipsync.js';
import { getProject } from '../db/repo.js';

/** בחירת רעיון כשלב נפרד, לפני התסריט: הבנת המוצר (אם חסרה), 3 כיוונים, ניקוד ובחירה */
const conceptPropose: JobHandler<{ title: string; options: number; belowBar: boolean }> = {
  async run(ctx, job) {
    const avoid = Array.isArray(job.payload.avoid) ? (job.payload.avoid as unknown[]).map(String).slice(0, 12) : [];
    if (!getProject(ctx.db, job.projectId)?.brief.intel) await extractIntel(ctx, job.projectId);
    const c = await chooseConcept(ctx, job.projectId, avoid);
    return { title: c.chosen.title, options: c.options.length, belowBar: c.belowBar };
  },
  persist: (_ctx, _job, r) => r,
};

export const STUDIO_HANDLERS = {
  'dna.learn': dnaLearnHandler,
  'concept.propose': conceptPropose,
  'preflight.gaps': preflightGapsHandler,
  'voice.qa': {
    ...voiceQaHandler,
    persist: (ctx, job, r) => {
      const out = voiceQaHandler.persist(ctx, job, r);
      // "בחר במקומי": הבדיקה ממשיכה לאישור או לטייק נוסף
      onVoiceChecked(ctx, String(job.payload.mediaId ?? ''));
      return out;
    },
  } satisfies typeof voiceQaHandler,
  'script.calibrate': scriptCalibrateHandler,
  'script.qa': scriptQaHandler,
  'storyboard.qa': storyboardQaHandler,
  'sfx.generate': sfxHandler,
  'vo.segment': voSegmentHandler,
};
