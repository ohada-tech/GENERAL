import { describe, expect, it } from 'vitest';
import { scriptApprovalInfo } from '@apos/shared';

const v = (id: string, status: string, content: unknown = id) => ({ id, label: id, status, content });
const a = (subjectId: string, kind: string, createdAt: string, by = 'אוהד', note = '', decision = 'approved') => ({ subjectId, kind, decision, by, note, createdAt });

describe('scriptApprovalInfo', () => {
  it('לקוח גובר על פנימי, והשם נקי מהרישום', () => {
    const x = v('1', 'client_approved');
    const r = scriptApprovalInfo(x, [x], [a('1', 'client', '2026-10-21', 'ליאור (נרשם ע"י אוהד) (נרשם ע"י אוהד)'), a('1', 'internal', '2026-10-22')]);
    expect(r).toMatchObject({ kind: 'client', at: '2026-10-21', by: 'ליאור', imported: false });
  });
  it('אושר פנימית כמה פעמים: האישור האחרון', () => {
    const x = v('1', 'internal_approved');
    expect(scriptApprovalInfo(x, [x], [a('1', 'internal', '2026-12-20'), a('1', 'internal', '2026-12-21')])).toMatchObject({ kind: 'internal', at: '2026-12-21' });
  });
  it('טיוטה או גרסה שחזרה לתיקון: בלי תאריך, גם אם אושרה פעם', () => {
    for (const s of ['draft', 'changes_requested']) expect(scriptApprovalInfo(v('1', s), [], [a('1', 'internal', '2026-12-20')])).toBeNull();
  });
  it('עותק זהה של גרסה שהלקוח אישר: תאריך הלקוח; תוכן שונה: פנימי', () => {
    const old = v('10', 'client_approved', 'same');
    const ap = [a('10', 'client', '2026-11-03', 'דנה'), a('10.2', 'internal', '2026-11-04')];
    const copy = v('10.2', 'internal_approved', 'same');
    expect(scriptApprovalInfo(copy, [copy, old], ap)).toMatchObject({ kind: 'client', at: '2026-11-03', viaLabel: '10' });
    const changed = v('10.2', 'internal_approved', 'other');
    expect(scriptApprovalInfo(changed, [changed, old], ap)).toMatchObject({ kind: 'internal', at: '2026-11-04' });
  });
  it('יובא אחרי אישור: מסומן', () => {
    const x = v('1', 'client_approved');
    expect(scriptApprovalInfo(x, [x], [a('1', 'client', '2026-10-14', 'עמית', 'יובא')])?.imported).toBe(true);
  });
});
