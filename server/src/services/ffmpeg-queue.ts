/** ffmpeg כבד אחד בכל רגע (512MB לכל המערכת): קליפ של ההרכבה וקליפ תצוגה של חדר העריכה לא מקודדים יחד */
let tail: Promise<unknown> = Promise.resolve();

export function oneFfmpeg<T>(job: () => Promise<T>): Promise<T> {
  const next = tail.then(job, job);
  tail = next.catch(() => undefined);
  return next;
}
