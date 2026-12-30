import { Document, Image, Link, Page, StyleSheet, Text, View } from "@react-pdf/renderer";
import type { ReactNode } from "react";
import { formatPdfAmount, formatPdfDate } from "./format";
import type { OrderPdfAssets, OrderPdfData, OrderPdfKind } from "./types";

/** 版面以 A4 直式的 pt 為單位固定寫死，任何裝置產生的結果都相同 */
const MM = 72 / 25.4;
const CONTENT_WIDTH = (210 - 20) * MM;
const EXPLANATION_MAX_HEIGHT = 390;

const GRAY = {
  50: "#f9fafb",
  200: "#e5e7eb",
  300: "#d1d5db",
  500: "#6b7280",
  600: "#4b5563",
  700: "#374151",
  900: "#111827",
};

const s = StyleSheet.create({
  page: {
    paddingTop: 12 * MM,
    paddingBottom: 16 * MM,
    paddingHorizontal: 10 * MM,
    color: GRAY[700],
  },
  // 行高不能設在 page：react-pdf 4.9 會讓動態產生的頁碼消失。
  // 字級要一起設，行高才會以 10pt 計算
  body: { fontSize: 10, lineHeight: 1.5 },
  bold: { fontWeight: 700, color: GRAY[900] },
  row: { flexDirection: "row" },
  box: { borderWidth: 0.75, borderColor: GRAY[200], borderRadius: 5, padding: 11 },
  link: { color: GRAY[900], textDecoration: "underline" },
  label: { color: GRAY[500] },
  th: { fontSize: 8.5, fontWeight: 700, paddingHorizontal: 3 },
  td: { fontSize: 8.5, paddingHorizontal: 3 },
  right: { textAlign: "right" },
  amountRow: { flexDirection: "row", justifyContent: "space-between", marginBottom: 4 },
  thumb: { width: 42, height: 42, borderRadius: 3, borderWidth: 0.75, borderColor: GRAY[200] },
  statement: { fontSize: 8.5, color: GRAY[600], marginTop: 6 },
  pageNumber: {
    position: "absolute",
    bottom: 7 * MM,
    left: 10 * MM,
    right: 10 * MM,
    fontSize: 7.5,
    color: GRAY[500],
    textAlign: "right",
  },
});

const COLUMNS = [
  { title: "圖片", width: 50 },
  { title: "報價品項", width: 104 },
  { title: "木種", width: 58 },
  { title: "尺寸(cm)", width: 126 },
  { title: "規格", width: 68 },
  { title: "數量", width: 28, right: true },
  { title: "單價", width: 50, right: true },
  { title: "小計", width: CONTENT_WIDTH - 484, right: true },
];

const COMMON_STATEMENTS = [
  "頂級塗料與安全認證：本工坊使用日本大谷塗料，具日本食器使用標準(F4星)，通過嚴格環保與安全標準檢驗，確保甲醛與揮發性有機物逸散速率符合高標準，敬請安心使用。",
  "實木傢俱日常保養：請避免將傢俱長時間曝曬於陽光下，或讓冷氣出風口直接吹拂傢俱，以免造成漆面損傷或木材變形。放置高溫容器時請搭配杯墊或墊板；日常清潔以微濕布輕拭即可。",
  "天然實木特性聲明：實木傢俱具有自然生長紋理，包含木紋走向、色澤深淺差異與細微木結等皆屬正常現象，並非產品瑕疵或結構問題。",
  "運費說明：配送地區為一般台灣本島西部縣市，若為東部、外島及偏遠山區，則運費將視實際情況另行調整與報價。",
];

const ORDER_STATEMENTS = [
  "每件 FØRE Furniture 作品均為您的空間量身打造。為確保高品質木料與製作排程的優先權，需於支付訂金並確認設計圖後正式啟動。",
  "由於訂製家具具備唯一性與不可逆之生產特質，合約生效後若因個人因素異動或取消，已繳納之訂金將用於補償已投入之木材採購、設計研擬與行政成本，恕不予退還。",
  "為追求結構的極致穩固與精準度，圖面核對完成即視為「最終製作規格」。",
  "進入正式生產排程後，恕不接受品項、尺寸或細節變更。若因不可抗力或特殊需求需進行重大變動，客戶需負擔已產生之全額材料損失與延伸工時費用，且交期將依實際進度重新調整。",
];

const QUOTATION_NOTES = [
  "本報價單內容如有疑義，請於 3 日內與我們聯繫確認。",
  "本報價單效期為一個月。",
  "為確保設計與實作精準對接，正式設計圖稿將於報價核定並進入訂製程序後開始製作。",
];

/** 標籤＋內容；half＝佔半列，否則整列 */
function Field({ label, value, half }: { label: string; value: string; half?: boolean }) {
  return (
    <View style={[s.row, { width: half ? "50%" : "100%", paddingVertical: 2 }]}>
      <Text style={[s.label, { width: 62 }]}>{label}</Text>
      <Text style={{ flex: 1, color: GRAY[900], paddingRight: 6 }}>{value}</Text>
    </View>
  );
}

function HeaderField({ label, value }: { label: string; value: string }) {
  return (
    <View style={[s.row, { marginTop: 3, fontSize: 9 }]}>
      <Text style={[s.label, { width: 44 }]}>{label}</Text>
      <Text style={{ flex: 1, color: GRAY[900] }}>{value}</Text>
    </View>
  );
}

function Amount({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={[s.amountRow, strong ? s.bold : {}]}>
      <Text>{label}</Text>
      <Text>{value}</Text>
    </View>
  );
}

export function OrderDocument({
  kind,
  data,
  assets,
  fontFamily,
}: {
  kind: OrderPdfKind;
  data: OrderPdfData;
  assets: OrderPdfAssets;
  fontFamily: string | string[];
}) {
  const isQuotation = kind === "quotation";
  const title = isQuotation ? "報價單" : "訂單確認單";
  const showDiscount = data.customerType === "通路" || data.discountAmount > 0;
  const depositPercent =
    data.totalAmount > 0 ? Math.round((data.depositAmount / data.totalAmount) * 100) : 0;
  const hasBothInvoiceFields = Boolean(data.invoiceTitle && data.invoiceTaxId);

  const statements = isQuotation ? COMMON_STATEMENTS : [...COMMON_STATEMENTS, ...ORDER_STATEMENTS];

  const cell = (index: number, content: ReactNode) => (
    <Text
      style={[s.td, { width: COLUMNS[index].width, color: GRAY[900] }, COLUMNS[index].right ? s.right : {}]}
    >
      {content}
    </Text>
  );

  return (
    <Document title={`${title} ${data.orderNumber}`} author="Føre Furniture" language="zh-TW">
      <Page size="A4" style={[s.page, { fontFamily }]}>
        <View style={s.body}>
          <View style={s.row}>
            <View
              style={[
                s.box,
                s.row,
                { flex: 2, backgroundColor: GRAY[50], alignItems: "center", justifyContent: "space-between", marginRight: 14 },
              ]}
            >
              {/* eslint-disable-next-line jsx-a11y/alt-text -- react-pdf 的 Image 沒有 alt */}
              {assets.logo ? <Image src={assets.logo.dataUrl} style={{ height: 68, width: (68 * assets.logo.width) / assets.logo.height }} /> : <View />}
              <View style={{ fontSize: 9, borderLeftWidth: 0.75, borderColor: GRAY[200], paddingLeft: 14 }}>
                <Text>電話：06-2302861</Text>
                <Text>聯絡時間：上班日 9:00 - 17:00</Text>
                <Text>地址：台南市歸仁區丁厝街125號</Text>
                <Text>
                  Line：
                  <Link src="https://line.me/ti/p/~fore.fore" style={s.link}>
                    @fore.fore
                  </Link>
                </Text>
                <Text>
                  Email：
                  <Link src="mailto:forefurniture.studio@gmail.com" style={s.link}>
                    forefurniture.studio@gmail.com
                  </Link>
                </Text>
              </View>
            </View>
            <View style={[s.box, { flex: 1 }]}>
              <Text style={[s.bold, { fontSize: 13.5, lineHeight: 1.5 }]}>{title}</Text>
              <HeaderField label={isQuotation ? "報價單號" : "訂單編號"} value={data.orderNumber} />
              {!isQuotation && data.externalPoNumber ? (
                <HeaderField label="通路單號" value={data.externalPoNumber} />
              ) : null}
              <HeaderField label={isQuotation ? "報價日期" : "訂單日期"} value={formatPdfDate(data.orderDate)} />
              {!isQuotation && data.expectedDeliveryDate ? (
                <HeaderField label="預計交期" value={formatPdfDate(data.expectedDeliveryDate)} />
              ) : null}
            </View>
          </View>

          <View style={[s.box, s.row, { flexWrap: "wrap", marginTop: 14, paddingVertical: 8 }]}>
            <Field label="客戶名稱" value={data.customerName || "—"} />
            <Field half label="寄送聯絡人" value={data.contactName ?? "—"} />
            <Field half label={isQuotation ? "聯絡電話" : "電話"} value={data.contactPhone ?? "—"} />
            {data.invoiceTitle ? (
              <Field half={hasBothInvoiceFields} label="公司抬頭" value={data.invoiceTitle} />
            ) : null}
            {data.invoiceTaxId ? (
              <Field half={hasBothInvoiceFields} label="統一編號" value={data.invoiceTaxId} />
            ) : null}
            <Field label={isQuotation ? "送貨地址" : "地址"} value={data.address ?? "—"} />
            {!isQuotation ? (
              <Field
                label="電梯"
                value={data.hasElevator == null ? "—" : data.hasElevator ? "有電梯" : "無電梯"}
              />
            ) : null}
          </View>

          <Text style={[s.bold, { marginTop: 16, marginBottom: 8 }]}>報價內容</Text>

          <View style={{ marginBottom: 16 }}>
            {/* fixed：明細跨頁時每頁重複表頭 */}
            <View
              fixed
              style={[s.row, { backgroundColor: GRAY[50], borderBottomWidth: 1.5, borderColor: GRAY[300], paddingVertical: 6 }]}
            >
              {COLUMNS.map((c) => (
                <Text key={c.title} style={[s.th, { width: c.width }, c.right ? s.right : {}]}>
                  {c.title}
                </Text>
              ))}
            </View>
            {data.items.length === 0 ? (
              <Text style={{ textAlign: "center", color: GRAY[500], paddingVertical: 20 }}>
                {isQuotation ? "此報價目前尚無明細" : "此訂單目前尚無明細"}
              </Text>
            ) : null}
            {data.items.map((item) => {
              const image = item.imageUrl ? assets.images[item.imageUrl] : null;
              return (
                <View key={item.id} style={{ borderBottomWidth: 0.75, borderColor: GRAY[200], paddingVertical: 6 }}>
                  <View wrap={false} minPresenceAhead={item.notes ? 24 : 0} style={s.row}>
                    <View style={{ width: COLUMNS[0].width, paddingHorizontal: 3 }}>
                      {image ? (
                        // eslint-disable-next-line jsx-a11y/alt-text -- react-pdf 的 Image 沒有 alt
                        <Image src={image.dataUrl} style={[s.thumb, { objectFit: "cover" }]} />
                      ) : (
                        <View style={[s.thumb, { borderStyle: "dashed", backgroundColor: GRAY[50] }]} />
                      )}
                    </View>
                    {cell(1, item.name)}
                    {cell(2, item.woodType ?? "—")}
                    {cell(3, item.dimensionText ?? "—")}
                    {cell(4, item.specText ?? "—")}
                    {cell(5, String(item.quantity))}
                    {cell(6, formatPdfAmount(item.unitPrice))}
                    {cell(7, formatPdfAmount(item.quantity * item.unitPrice))}
                  </View>
                  {item.notes ? (
                    <Text style={{ fontSize: 8, color: GRAY[500], paddingHorizontal: 3, marginTop: 4 }}>
                      備註：{item.notes}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>

          <View wrap={false} style={{ width: 240, alignSelf: "flex-end" }}>
            <Amount label="商品總計" value={formatPdfAmount(data.itemsAmount)} />
            <Amount label="運費" value={formatPdfAmount(data.shippingFee)} />
            {showDiscount ? (
              <Amount
                label="通路 / 專案折扣"
                value={`${isQuotation ? "" : "-"}${formatPdfAmount(data.discountAmount)}`}
              />
            ) : null}
            {data.taxExtraAmount > 0 ? (
              <Amount label="營業稅（5%）" value={formatPdfAmount(data.taxExtraAmount)} />
            ) : null}
            <View style={{ borderTopWidth: 0.75, borderColor: GRAY[200], paddingTop: 5 }}>
              <Amount
                strong
                label={isQuotation ? "報價總金額" : "總金額"}
                value={formatPdfAmount(data.totalAmount)}
              />
            </View>
            {isQuotation ? (
              <Amount
                label={`訂金${depositPercent > 0 ? `（${depositPercent}%）` : ""}`}
                value={formatPdfAmount(data.depositAmount)}
              />
            ) : (
              <>
                <Amount label="已收訂金" value={`-${formatPdfAmount(data.depositAmount)}`} />
                <View style={{ fontSize: 12, lineHeight: 1.5 }}>
                  <Amount
                    strong
                    label="尾款金額"
                    value={formatPdfAmount(Math.max(0, data.totalAmount - data.depositAmount))}
                  />
                </View>
              </>
            )}
          </View>

          <View style={{ borderTopWidth: 0.75, borderColor: GRAY[200], marginTop: 12, paddingTop: 10 }}>
            <Text style={s.bold} minPresenceAhead={30}>
              {isQuotation ? "備註" : "訂單備註"}
            </Text>
            {data.quoteIncludesTax ? <Text>報價含營業稅。</Text> : null}
            {isQuotation ? (
              QUOTATION_NOTES.map((note) => <Text key={note}>{note}</Text>)
            ) : (
              <>
                <Text>尾款金額請於收到商品確認無誤後，一週內匯款至指定帳戶。</Text>
                {data.internalNotes ? <Text>{data.internalNotes}</Text> : null}
              </>
            )}
          </View>

          <View style={{ borderTopWidth: 0.75, borderColor: GRAY[200], marginTop: 16, paddingTop: 14 }}>
            {data.explanationImages.map((img, index) => {
              const image = assets.images[img.url];
              const scale = image
                ? Math.min(CONTENT_WIDTH / image.width, EXPLANATION_MAX_HEIGHT / image.height)
                : 0;
              return (
                <View key={`${index}-${img.url}`} wrap={false} style={{ marginBottom: 14 }}>
                  <Text style={[s.bold, { marginBottom: 5 }]}>{img.title || `訂單說明圖 ${index + 1}`}</Text>
                  <View style={{ backgroundColor: GRAY[50], alignItems: "center" }}>
                    {image ? (
                      // eslint-disable-next-line jsx-a11y/alt-text -- react-pdf 的 Image 沒有 alt
                      <Image src={image.dataUrl} style={{ width: image.width * scale, height: image.height * scale }} />
                    ) : (
                      <Text style={{ color: GRAY[500], paddingVertical: 20 }}>（圖片無法載入）</Text>
                    )}
                  </View>
                </View>
              );
            })}

            <View wrap={false} style={[s.row, { justifyContent: "space-between" }]}>
              <View>
                <Text style={[s.bold, { marginBottom: 4 }]}>匯款帳號資訊</Text>
                <Text>銀行名稱：台灣銀行 安南分行（銀行代碼 004）</Text>
                <Text>戶名：蔡秉學</Text>
                <Text>帳號：137-004-356269</Text>
              </View>
              {/* eslint-disable-next-line jsx-a11y/alt-text -- react-pdf 的 Image 沒有 alt */}
              {assets.stamp ? <Image src={assets.stamp.dataUrl} style={{ width: 96, height: (96 * assets.stamp.height) / assets.stamp.width }} /> : null}
            </View>

            <View style={{ marginTop: 14 }}>
              {statements.map((text, index) => (
                // 標題與第一段綁在一起，避免標題單獨留在頁尾
                <View key={text} wrap={false}>
                  {index === 0 ? <Text style={s.bold}>品質保證與聲明</Text> : null}
                  <Text style={s.statement}>{text}</Text>
                </View>
              ))}
            </View>
          </View>
        </View>

        <Text
          fixed
          style={s.pageNumber}
          render={({ pageNumber, totalPages }) => `${data.orderNumber}　${pageNumber} / ${totalPages}`}
        />
      </Page>
    </Document>
  );
}
