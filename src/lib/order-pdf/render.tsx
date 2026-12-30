import { Font, pdf } from "@react-pdf/renderer";
import { fontCoverage, mapOrderText, missingGlyphs, normalizePdfText } from "./glyphs";
import { splitForLineBreak } from "./line-break";
import { OrderDocument } from "./order-document";
import type { OrderPdfAssets, OrderPdfData, OrderPdfKind } from "./types";

/**
 * 字型內嵌在 PDF 裡，所以手機、電腦、各瀏覽器產生的版面完全相同。
 * 繁中字型沒有的字（多為簡體）才另外下載 NotoSansSC-Fallback。
 */
const MAIN = "NotoSansTC";
const FALLBACK = "NotoSansSCFallback";

Font.registerHyphenationCallback((word) =>
  splitForLineBreak(word).map((string) => ({ string, hyphen: null }))
);

type Coverage = (codePoint: number) => boolean;
const loaded = new Map<string, Promise<Coverage>>();

function once(family: string, load: () => Promise<Coverage>): Promise<Coverage> {
  let promise = loaded.get(family);
  if (!promise) {
    promise = load().catch((err) => {
      loaded.delete(family); // 網路失敗時下次可重試
      throw err;
    });
    loaded.set(family, promise);
  }
  return promise;
}

async function fetchFont(file: string): Promise<{ src: string; has: Coverage }> {
  const res = await fetch(`/fonts/${file}`);
  if (!res.ok) throw new Error("PDF 字型下載失敗，請檢查網路後再試");
  const buffer = await res.arrayBuffer();
  return { src: URL.createObjectURL(new Blob([buffer])), has: fontCoverage(buffer) };
}

const loadMain = () =>
  once(MAIN, async () => {
    const [regular, bold] = await Promise.all([
      fetchFont("NotoSansTC-Regular.ttf"),
      fetchFont("NotoSansTC-Bold.ttf"),
    ]);
    Font.register({
      family: MAIN,
      fonts: [
        { src: regular.src, fontWeight: 400 },
        { src: bold.src, fontWeight: 700 },
      ],
    });
    return regular.has;
  });

const loadFallback = () =>
  once(FALLBACK, async () => {
    const font = await fetchFont("NotoSansSC-Fallback.ttf");
    Font.register({
      family: FALLBACK,
      fonts: [
        { src: font.src, fontWeight: 400 },
        { src: font.src, fontWeight: 700 },
      ],
    });
    return font.has;
  });

export async function renderOrderPdf(
  kind: OrderPdfKind,
  raw: OrderPdfData,
  assets: OrderPdfAssets
): Promise<{ blob: Blob; unsupported: string[] }> {
  const hasMain = await loadMain();
  let data = mapOrderText(raw, (s) => normalizePdfText(s, hasMain));
  let unsupported = missingGlyphs(data, hasMain);
  let fontFamily: string[] = [MAIN];
  if (unsupported.length > 0) {
    const hasFallback = await loadFallback();
    fontFamily = [MAIN, FALLBACK];
    unsupported = unsupported.filter((ch) => !hasFallback(ch.codePointAt(0)!));
    if (unsupported.length > 0) {
      const bad = new Set(unsupported);
      data = mapOrderText(data, (s) => Array.from(s, (ch) => (bad.has(ch) ? "□" : ch)).join(""));
    }
  }
  const blob = await pdf(
    <OrderDocument kind={kind} data={data} assets={assets} fontFamily={fontFamily} />
  ).toBlob();
  return { blob, unsupported };
}
