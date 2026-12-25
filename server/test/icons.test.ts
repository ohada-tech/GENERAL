import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** שפת אייקונים אחת (25.12.2026): שם שלא קיים בסט נעלם בשקט, ואימוג'י בממשק נראה אחרת בכל מחשב */
const WEB = path.resolve(import.meta.dirname, '../../web/src');
const files = (fs.readdirSync(WEB, { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx'));
const set = new Set([...fs.readFileSync(path.join(WEB, 'components/Icon.tsx'), 'utf8').matchAll(/^ {2}(\w+): </gm)].map((m) => m[1]));
const GLYPH = /[\u2190-\u21ff\u2300-\u23ff\u2460-\u24ff\u25a0-\u27bf\u2800-\u28ff\u2b00-\u2bff\u{1f000}-\u{1faff}\u22ee\u22ef]/u;

describe('אייקונים', () => {
  it('כל אייקון שבשימוש קיים בסט', () => {
    const missing = files.flatMap((f) => [...fs.readFileSync(path.join(WEB, f), 'utf8').matchAll(/<Icon n="(\w+)"/g)].filter((m) => !set.has(m[1])).map((m) => `${f}: ${m[1]}`));
    expect(set.size).toBeGreaterThan(60);
    expect(missing).toEqual([]);
  });

  it("אין אימוג'י או תו-סימן כתוב ישירות במסך (חוץ ממקשי מקלדת)", () => {
    const found: string[] = [];
    for (const f of files) {
      const sf = ts.createSourceFile(f, fs.readFileSync(path.join(WEB, f), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const walk = (n: ts.Node) => {
        if (ts.isJsxText(n) && GLYPH.test(n.text)) {
          const tag = ts.isJsxElement(n.parent) ? n.parent.openingElement.tagName.getText(sf) : '';
          if (tag !== 'kbd') found.push(`${f}: ${n.text.trim()}`);
        }
        ts.forEachChild(n, walk);
      };
      walk(sf);
    }
    expect(found).toEqual([]);
  });
});
