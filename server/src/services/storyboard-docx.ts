/**
 * סטורי בורד כקובץ Word להצגה ללקוח: לכל שוט — תמונה, מה קורה בו, קריינות, ועמודה ריקה להערות הלקוח.
 * נפתח גם ב-Google Docs (קובץ → פתח). בלי מידע פנימי: בלי פרומפטים, מודלים, עדשות או הערות הפקה.
 */
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  ImageRun,
  Packer,
  PageNumber,
  PageOrientation,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} from 'docx';
import type { Shot } from '@apos/shared';
import type { BrandImage } from './branding.js';

const FONT = 'Arial';
const INK = '1A1A1F';
const MUTED = '6B6B78';
const ACCENT = '7A5CFA';
const HEAD_BG = 'F1EEFF';
const NOTE_BG = 'FFFDF3';
const LINE = 'D9D6E6';

export interface StoryboardDocShot {
  shot: Shot;
  image: BrandImage | null;
}

const L_HE = {
  title: 'סטורי בורד', project: 'פרויקט', client: 'לקוח', version: 'גרסה', date: 'תאריך', shots: 'שוטים', length: 'אורך משוער', seconds: 'שניות',
  image: 'תמונה', what: 'מה קורה בשוט', narration: 'קריינות', notes: 'הערות הלקוח', sec: 'שנ׳', noImage: 'תמונה תתווסף בהמשך',
  howTo: 'לכל שוט: התמונה, מה קורה בו והקריינות שלו, ומקום להערה בעמודה "הערות הלקוח" — אפשר לכתוב ישירות בקובץ (גם ב-Google Docs) ולשלוח אלינו בחזרה.',
  general: 'הערות כלליות ואישור', name: 'שם', approved: 'מאושר', changes: 'נדרשים שינויים', page: 'עמוד',
};
const L_EN: typeof L_HE = {
  title: 'Storyboard', project: 'Project', client: 'Client', version: 'Version', date: 'Date', shots: 'Shots', length: 'Est. length', seconds: 'seconds',
  image: 'Frame', what: 'What happens', narration: 'Narration', notes: 'Client notes', sec: 'Sec', noImage: 'Frame coming soon',
  howTo: 'Each shot has a notes column — write directly in the file (Word or Google Docs) and send it back to us.',
  general: 'General notes & approval', name: 'Name', approved: 'Approved', changes: 'Changes needed', page: 'Page',
};

/** רוחב התמונה בתא (פיקסלים) וגובה מקסימלי — שורה קומפקטית, 3 שוטים לעמוד לרוחב, בלי גלילה מיותרת */
const IMG_W = 230;
const IMG_MAX_H = 185;

export function imageFit(width: number, height: number) {
  if (!width || !height) return { width: IMG_W, height: Math.round((IMG_W * 9) / 16) };
  let w = IMG_W;
  let h = Math.round((w * height) / width);
  if (h > IMG_MAX_H) {
    h = IMG_MAX_H;
    w = Math.round((h * width) / height);
  }
  return { width: w, height: h };
}

export async function storyboardDocx(input: {
  shots: StoryboardDocShot[];
  projectName: string;
  clientName: string;
  version: number;
  createdAt: string;
  english?: boolean;
  studio?: string;
  brand?: 'genesis' | 'studio';
  ownerName?: string;
}): Promise<Buffer> {
  const ltr = !!input.english;
  const L = ltr ? L_EN : L_HE;
  const align = ltr ? AlignmentType.LEFT : AlignmentType.RIGHT;
  const run = (text: string, o: { bold?: boolean; size?: number; color?: string; italics?: boolean } = {}) =>
    new TextRun({ text, font: FONT, rightToLeft: !ltr, bold: o.bold, italics: o.italics, size: o.size ?? 22, color: o.color ?? INK });
  const para = (children: TextRun[] | ImageRun[], o: { after?: number; before?: number; center?: boolean; line?: number } = {}) =>
    new Paragraph({
      bidirectional: !ltr,
      alignment: o.center ? AlignmentType.CENTER : align,
      spacing: { after: o.after ?? 80, before: o.before ?? 0, line: o.line ?? 300 },
      children,
    });
  // בתוך הטבלה: בלי רווח בין שורות ופסקאות — שהשוטים יישבו צמוד אחד לשני
  const lines = (text: string, o: { size?: number; color?: string; bold?: boolean } = {}) => {
    const ls = (text || '').split(/\r?\n/).filter((t) => t.trim());
    return (ls.length ? ls : ['—']).map((t) => para([run(t, o)], { after: 0, line: 250 }));
  };
  const border = { style: BorderStyle.SINGLE, size: 4, color: LINE };
  const cell = (children: Paragraph[], widthPct: number, o: { head?: boolean; note?: boolean } = {}) =>
    new TableCell({
      children,
      width: { size: widthPct, type: WidthType.PERCENTAGE },
      verticalAlign: o.head ? VerticalAlign.CENTER : VerticalAlign.TOP,
      margins: { top: 50, bottom: 50, left: 100, right: 100 },
      shading: o.head ? { type: ShadingType.CLEAR, fill: HEAD_BG, color: 'auto' } : o.note ? { type: ShadingType.CLEAR, fill: NOTE_BG, color: 'auto' } : undefined,
    });
  const fmtDate = (iso: string) =>
    new Date(iso).toLocaleDateString(ltr ? 'en-GB' : 'he-IL', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jerusalem' });

  const total = input.shots.reduce((s, x) => s + (x.shot.durationSec || 0), 0);
  const maker = input.brand === 'genesis' ? `Genesis · ${input.ownerName || 'Ohad Alfi'}` : (input.studio ?? 'Ohad Alfi · AI Production Studio');

  const header = [
    para([run(maker, { size: 18, color: MUTED })], { after: 80 }),
    para([run(`${L.title} — ${input.projectName}`, { bold: true, size: 36 })], { after: 80 }),
    para(
      [
        ...(input.clientName ? [run(`${L.client}: `, { bold: true, size: 20 }), run(input.clientName, { size: 20 }), run('   ·   ', { size: 20 })] : []),
        run(`${L.version}: `, { bold: true, size: 20 }),
        run(`v${input.version}`, { size: 20 }),
        run(`   ·   ${L.date}: `, { bold: true, size: 20 }),
        run(fmtDate(input.createdAt), { size: 20 }),
        run(`   ·   ${L.shots}: `, { bold: true, size: 20 }),
        run(String(input.shots.length), { size: 20 }),
        ...(total ? [run(`   ·   ${L.length}: `, { bold: true, size: 20 }), run(`${Math.round(total)} ${L.seconds}`, { size: 20 })] : []),
      ],
      { after: 120 },
    ),
    para([run(L.howTo, { size: 18, color: MUTED, italics: true })], { after: 120 }),
  ];

  // סדר העמודות (מימין לשמאל בעברית): # · תמונה · מה קורה · קריינות · הערות הלקוח
  const W = { n: 6, image: 27, what: 24, narration: 21, notes: 22 };
  const head = (t: string) => [para([run(t, { bold: true, size: 20, color: ACCENT })], { after: 0 })];
  const headRow = new TableRow({
    tableHeader: true,
    children: [
      cell(head('#'), W.n, { head: true }),
      cell(head(L.image), W.image, { head: true }),
      cell(head(L.what), W.what, { head: true }),
      cell(head(L.narration), W.narration, { head: true }),
      cell(head(L.notes), W.notes, { head: true }),
    ],
  });

  const rows = input.shots.map(({ shot: s, image }) => {
    const pic = image
      ? para([new ImageRun({ type: image.type, data: image.data, transformation: imageFit(image.width, image.height) })], { center: true, after: 0, line: 240 })
      : para([run(L.noImage, { size: 18, color: MUTED, italics: true })], { center: true, after: 0 });
    const what = lines(s.action, { size: 20 });
    const narration = s.narration.trim() ? lines(s.narration, { size: 21, bold: true }) : [para([run('—', { size: 20, color: MUTED })], { after: 0 })];
    return new TableRow({
      cantSplit: true,
      children: [
        cell(
          [
            para([run(String(s.number), { bold: true, size: 26 })], { after: 0, line: 250 }),
            ...(s.durationSec ? [para([run(`${s.durationSec} ${L.sec}`, { size: 16, color: MUTED })], { after: 0, line: 250 })] : []),
          ],
          W.n,
        ),
        cell([pic], W.image),
        cell(what, W.what),
        cell(narration, W.narration),
        // ריק בכוונה — הלקוח כותב כאן. השורה כבר בגובה התמונה, אז אין צורך בשורות ריקות נוספות
        cell([para([run(' ')], { after: 0 })], W.notes, { note: true }),
      ],
    });
  });

  const table = new Table({
    rows: [headRow, ...rows],
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    visuallyRightToLeft: !ltr,
    borders: { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border },
  });

  const approval = [
    para([run(L.general, { bold: true, size: 24 })], { before: 400, after: 160 }),
    para([run('______________________________________________________________________', { size: 20, color: MUTED })], { after: 200 }),
    para([run('______________________________________________________________________', { size: 20, color: MUTED })], { after: 280 }),
    para([run(`${L.name}: ____________________     ${L.date}: ____________     `, { size: 20, color: MUTED }), run(`☐ ${L.approved}   ☐ ${L.changes}`, { size: 20 })]),
  ];

  const doc = new Document({
    creator: input.brand === 'genesis' ? 'Genesis' : maker,
    title: `${input.projectName} — ${L.title} v${input.version}`,
    styles: { default: { document: { run: { font: FONT, rightToLeft: !ltr } } } },
    sections: [
      {
        // לרוחב (A4 שוכב) — חמש עמודות עם תמונה גדולה מספיק לראות את השוט
        properties: { page: { size: { orientation: PageOrientation.LANDSCAPE }, margin: { top: 600, bottom: 600, left: 700, right: 700, footer: 300 } } },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                bidirectional: !ltr,
                alignment: AlignmentType.CENTER,
                children: [
                  run(`${input.projectName} · ${L.title} v${input.version} · ${L.page} `, { size: 16, color: MUTED }),
                  new TextRun({ children: [PageNumber.CURRENT], size: 16, color: MUTED, font: FONT }),
                ],
              }),
            ],
          }),
        },
        children: [...header, table, ...approval],
      },
    ],
  });
  return Packer.toBuffer(doc);
}
