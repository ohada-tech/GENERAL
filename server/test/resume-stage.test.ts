import { describe, expect, it } from 'vitest';
import { resumeStage, STAGE_KEYS } from '@apos/shared';

const mk = (m: Record<string, string>) => STAGE_KEYS.map((key) => ({ key, status: m[key] ?? 'not_started' }));

describe('resumeStage — opening a project lands where it stopped', () => {
  it('new project opens on the brief', () => {
    expect(resumeStage(mk({}))).toBe('brief');
  });
  it('script waiting for approval opens on the script', () => {
    expect(resumeStage(mk({ brief: 'completed', script: 'waiting_internal' }))).toBe('script');
  });
  it('an old open stage does not pull it back', () => {
    expect(resumeStage(mk({ brief: 'in_progress', script: 'completed', storyboard: 'waiting_internal', references: 'in_progress', images: 'needs_revision' }))).toBe('images');
  });
  it('optional references do not hide the open storyboard', () => {
    expect(resumeStage(mk({ brief: 'completed', script: 'completed', storyboard: 'waiting_internal', references: 'in_progress' }))).toBe('storyboard');
  });
  it('last started stage completed → the next one', () => {
    expect(resumeStage(mk({ brief: 'completed', script: 'completed', storyboard: 'completed', references: 'completed' }))).toBe('images');
  });
  it('clips already made while images are not approved → animation, not the storyboard', () => {
    const st = mk({ brief: 'completed', script: 'completed', storyboard: 'completed', references: 'completed' }).map((s) =>
      s.key === 'animation' ? { ...s, worked: true } : s,
    );
    expect(resumeStage(st)).toBe('animation');
  });
  it('everything done except an earlier stage → the furthest stage', () => {
    const all = Object.fromEntries(STAGE_KEYS.map((k) => [k, 'completed']));
    expect(resumeStage(mk({ ...all, script: 'waiting_internal' }))).toBe('delivery');
  });
});
