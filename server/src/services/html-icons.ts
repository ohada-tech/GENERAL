/** אייקונים לעמודי HTML שהלקוח רואה — אותו סט כמו במערכת (Lucide, ISC; web/src/components/Icon.tsx) */
const svg = (d: string) =>
  `<svg class="ic" width="1.15em" height="1.15em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-.2em">${d}</svg>`;

export const HTML_ICON = {
  check: svg('<path d="M20 6 9 17l-5-5" />'),
  download: svg('<path d="M12 15V3" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" />'),
  pen: svg('<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" /><path d="m15 5 4 4" />'),
};
