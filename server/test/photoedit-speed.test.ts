import { describe, expect, it } from 'vitest';
import { cloneLayer, makeGroup, makeRaster, makeShape, makeText, defaultTextStyle, type Doc, type Layer } from '../../web/src/photoedit/model.js';
import { sameTree } from '../../web/src/photoedit/same-tree.js';
import { opaqueRect } from '../../web/src/photoedit/render.js';
import { serialize, serializeBlob } from '../../web/src/photoedit/io.js';

/** קנבס מדומה: מספיק לקידוד, ונבדל מכל קנבס אחר לפי זהות */
const canvas = (data: string) => ({ width: 4, height: 4, addEventListener: () => undefined, toBlob: (cb: (b: Blob) => void) => cb(new Blob([data])) }) as never;

const tree = () => {
  const c = canvas('A');
  const shape = makeShape('rect', 10, 10, 50, 40, { type: 'solid', color: '#ff0000', color2: '#000000', angle: 0 }, { on: false, color: '#000000', width: 2 });
  const g = makeGroup([makeRaster('תמונה', c, 5, 5), makeText('שלום', defaultTextStyle(), 0, 0, null), shape]);
  g.artboard = { x: 0, y: 0, w: 100, h: 100, bg: '#ffffff' };
  return g;
};

describe('PHOTOEDIT artboard cache: when is a kept picture still right', () => {
  it('accepts an untouched copy, whatever is renamed, locked or folded', () => {
    const a = tree(), b = cloneLayer(a) as typeof a;
    expect(sameTree(a, b)).toBe(true);
    b.name = 'שם אחר';
    b.open = false;
    b.children[0].locked = true;
    expect(sameTree(a, b)).toBe(true);
  });

  it('notices every change that is drawn', () => {
    const edits: Array<(l: ReturnType<typeof tree>) => void> = [
      (g) => { (g.children[0] as { t: { x: number } }).t.x += 1; },
      (g) => { g.children[1].opacity = 0.5; },
      (g) => { g.children[1].visible = false; },
      (g) => { (g.children[1] as { text: string }).text = 'שלום!'; },
      (g) => { (g.children[1] as { style: { size: number } }).style.size = 71; },
      (g) => { g.children[2].fx.shadow.on = true; },
      (g) => { g.children[2].clip = true; },
      (g) => { g.children[2].blend = 'multiply'; },
      (g) => { g.children[2].fillOpacity = 0.4; },
      (g) => { g.children.reverse(); },
      (g) => { g.children.pop(); },
      (g) => { g.artboard!.bg = '#000000'; },
      // ציור מחליף קנבס, אף פעם לא משנה את הקיים
      (g) => { (g.children[0] as { canvas: unknown }).canvas = canvas('A'); },
      (g) => { g.children[0].mask = { canvas: canvas('M'), enabled: true }; },
    ];
    for (const edit of edits) {
      const a = tree(), b = cloneLayer(a) as typeof a;
      edit(b);
      expect(sameTree(a, b), edit.toString()).toBe(false);
      expect(sameTree(b, a), edit.toString()).toBe(false);
    }
  });

  it('never trusts a layer with a Puppet mesh, which is edited in place', () => {
    const l = { ...tree().children[0], mesh: { dst: [{ x: 1, y: 1 }] } };
    expect(sameTree(l, { ...l })).toBe(false);
  });
});

describe('PHOTOEDIT image bounds', () => {
  const slow = (d: Uint8ClampedArray, w: number, h: number, min: number) => {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > min) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  };
  it('finds the same box as a full scan', () => {
    let s = 7;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 300; n++) {
      const w = 1 + Math.floor(rnd() * 9), h = 1 + Math.floor(rnd() * 9), d = new Uint8ClampedArray(w * h * 4);
      const fill = rnd();
      for (let i = 3; i < d.length; i += 4) if (rnd() < fill * 0.4) d[i] = Math.floor(rnd() * 6);
      for (const min of [0, 2]) expect(opaqueRect(d, w, h, min)).toEqual(slow(d, w, h, min));
    }
  });
});

describe('PHOTOEDIT saving', () => {
  it('the fast save writes byte for byte the same file', async () => {
    // FileReader לא קיים ב-Node
    (globalThis as Record<string, unknown>).FileReader = class {
      result = '';
      onload = () => {};
      readAsDataURL(b: Blob) { void b.text().then((t) => { this.result = `data:image/png;base64,${t}`; this.onload(); }); }
    };
    const shared = canvas('LOGO=='), g = tree();
    const masked: Layer = { ...makeRaster('לוגו', shared, 1, 1), mask: { canvas: canvas('MASK+/'), enabled: true, feather: 3 } };
    const doc = {
      id: 'd1', name: 'מסמך "עם" @@מרכאות:0@@', width: 100, height: 100, dpi: 72, guides: { v: [], h: [] }, fonts: [], projectId: null, serverId: null, selection: null,
      layers: [g, masked, makeRaster('שוב אותו לוגו', shared, 2, 2)], channels: [{ id: 'c1', name: 'Alpha', canvas: canvas('CH') }], paths: [],
    } as unknown as Doc;
    const plain = JSON.stringify(await serialize(doc));
    expect(await (await serializeBlob(doc)).text()).toBe(plain);
    // שמירה שנייה, כשהכול כבר במטמון
    expect(await (await serializeBlob(doc)).text()).toBe(plain);
    expect(plain.match(/LOGO==/g)).toHaveLength(2);
  });
});
