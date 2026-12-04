/**
 * תשלום פעם אחת: כל קריאה לספק שעולה כסף (קריינות, מוזיקה, אפקט) נעשית פעם אחת לכל פריט.
 * הקובץ של הספק נשמר לדיסק לפני כל דבר אחר, והרצה חוזרת של אותו פריט (הפעלה מחדש, ניסיון חוזר, משימה שבוטלה) ממשיכה ממנו.
 * לפני הקריאה נרשם סימן ליד הקובץ: אם הקריאה התחילה והקובץ לא הגיע, לא משלמים שוב לבד.
 */
import fs from 'node:fs';
import path from 'node:path';
import { GateError } from '../context.js';
import { MAYBE_CHARGED } from '../providers/elevenlabs.js';
import { ProviderError } from '../providers/types.js';

export interface PaidFile {
  file: string;
  size: number;
  /** הקובץ כבר היה: לא שולם עכשיו כלום */
  reused: boolean;
}

/** קריאות שרצות עכשיו בתהליך הזה: משימה תקועה שחזרה לתור מצטרפת לקריאה הקיימת ולא פותחת אחת נוספת */
const inFlight = new Map<string, Promise<PaidFile>>();

const marker = (file: string) => `${file}.paying`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** יש כבר קובץ ששולם עליו */
export function paidFileReady(file: string): boolean {
  try {
    return fs.existsSync(file) && fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

/** הקריאה לספק התחילה בעבר והקובץ לא הגיע */
export function paymentUnclear(file: string): boolean {
  return !inFlight.has(file) && !paidFileReady(file) && fs.existsSync(marker(file));
}

/** כתיבה אטומית; הכסף כבר שולם, ולכן תקלת דיסק רגעית מקבלת כמה ניסיונות */
async function store(file: string, data: Buffer) {
  const tmp = `${file}.part`;
  for (let i = 0; ; i++) {
    try {
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= 3) throw new ProviderError(`הקובץ שולם אבל לא נשמר בדיסק (${e instanceof Error ? e.message : String(e)}). לא מנסים שוב לבד.`, false, MAYBE_CHARGED);
      await sleep(400 * 2 ** i);
    }
  }
}

async function pay(file: string, what: string, call: () => Promise<Buffer>): Promise<PaidFile> {
  if (fs.existsSync(marker(file))) {
    throw new ProviderError(`הבקשה ל${what} כבר נשלחה פעם אחת והקובץ לא הגיע. אולי כבר חויב, לכן לא משלמים שוב לבד. אפשר ליצור גרסה חדשה.`, false, MAYBE_CHARGED);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // אם אי אפשר לכתוב לדיסק נופלים כאן, לפני שמשלמים
  fs.writeFileSync(marker(file), new Date().toISOString());
  let data: Buffer;
  try {
    data = await call();
  } catch (e) {
    // סירוב ברור (מפתח, מכסה, עומס, בקשה שגויה) — לא חויב, מותר לנסות שוב
    if (e instanceof GateError || (e instanceof ProviderError && e.code !== MAYBE_CHARGED)) {
      fs.rmSync(marker(file), { force: true });
      throw e;
    }
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(`תקלה באמצע ${what}: ${e instanceof Error ? e.message : String(e)}. אולי כבר חויב, לכן לא מנסים שוב לבד.`, false, MAYBE_CHARGED);
  }
  if (!data?.length) throw new ProviderError(`התקבל קובץ ריק עבור ${what}. אולי כבר חויב, לכן לא מנסים שוב לבד.`, false, MAYBE_CHARGED);
  await store(file, data);
  fs.rmSync(marker(file), { force: true });
  return { file, size: data.length, reused: false };
}

/**
 * הקובץ של הספק, בתשלום אחד לכל היותר. onSaved רץ ברגע שהקובץ בטוח בדיסק (רישום במסד).
 * what — שם הפריט להודעות ("הקריינות", "המוזיקה", "האפקט").
 */
export async function payOnce(file: string, what: string, call: () => Promise<Buffer>, onSaved?: () => void): Promise<PaidFile> {
  let out: PaidFile;
  const running = inFlight.get(file);
  if (running) out = { ...(await running), reused: true };
  else if (paidFileReady(file)) {
    fs.rmSync(marker(file), { force: true });
    out = { file, size: fs.statSync(file).size, reused: true };
  } else {
    const p = pay(file, what, call).finally(() => inFlight.delete(file));
    inFlight.set(file, p);
    out = await p;
  }
  onSaved?.();
  return out;
}
