const HAN = "\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Bopomofo}";
const OPEN = "（「『《〈【〔(\\[";
/** 開括號跟著後面的字、標點跟著前面的字，避免標點落在行首或開括號落在行尾 */
const SEGMENT = new RegExp(
  `[${OPEN}]*(?:[${HAN}][^${HAN}${OPEN}]*|[^${HAN}${OPEN}]+)|[${OPEN}]+`,
  "gu"
);

/** 把一串不含空白的文字切成可換行的小段：中文逐字、英數整串，過長的英數（網址等）才強制切開 */
export function splitForLineBreak(word: string): string[] {
  return (word.match(SEGMENT) ?? [word]).flatMap((part) => part.match(/[^]{1,18}/gu) ?? [part]);
}
