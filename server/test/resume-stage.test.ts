import { describe, expect, it } from 'vitest';
import { resumeStage, STAGE_BY_KEY, stageHome, STAGE_KEYS, STAGES } from '@apos/shared';

const SHOWN = STAGES.map((s) => s.key);
const mk = (m: Record<string, string>) => SHOWN.map((key) => ({ key, status: m[key] ?? 'not_started' }));

describe('resumeStage — opening a project lands where it stopped', () => {
  it('new project opens on the brief', () => {
    expect(resumeStage(mk({}))).toBe('brief');
  });
  it('script waiting for approval opens on the script', () => {
    expect(resumeStage(mk({ brief: 'completed', script: 'waiting_internal' }))).toBe('script');
  });
  it('an old open stage does not pull it back', () => {
    expect(resumeStage(mk({ brief: 'in_progress', script: 'completed', storyboard: 'waiting_internal', animation: 'needs_revision' }))).toBe('animation');
  });
  it('six stages are shown; references, images and editing live inside them', () => {
    expect(STAGES.map((s) => `${s.number} ${s.label}`)).toEqual(['01 אפיון ובריף', '02 תסריט', '03 סטורי בורד', '04 הנפשה', '05 קריינות', '06 מסירה']);
    expect(STAGE_KEYS.filter((k) => stageHome(k) !== k).map((k) => [k, stageHome(k)])).toEqual([['references', 'storyboard'], ['images', 'storyboard'], ['editing', 'delivery']]);
    expect(STAGE_BY_KEY.editing).toMatchObject({ key: 'editing', number: '06', label: 'מסירה' });
  });
  it('last started stage completed → the next one', () => {
    expect(resumeStage(mk({ brief: 'completed', script: 'completed', storyboard: 'completed' }))).toBe('animation');
  });
  it('clips already made while the storyboard is open → animation, not the storyboard', () => {
    const st = mk({ brief: 'completed', script: 'completed', storyboard: 'in_progress' }).map((s) =>
      s.key === 'animation' ? { ...s, worked: true } : s,
    );
    expect(resumeStage(st)).toBe('animation');
  });
  it('everything done except an earlier stage → the furthest stage', () => {
    const all = Object.fromEntries(STAGE_KEYS.map((k) => [k, 'completed']));
    expect(resumeStage(mk({ ...all, script: 'waiting_internal' }))).toBe('delivery');
  });
});
