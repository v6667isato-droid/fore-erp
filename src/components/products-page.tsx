"use client";

import { useCallback, useEffect, useState, useMemo, Fragment } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { cn } from "@/lib/utils";
import { CustomCasesPanel } from "@/components/products/custom-cases-panel";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { SeriesRow, VariantRow } from "@/types/products";
import { isLegacyVariant } from "@/types/products";
import { appendArmHeight, armHeightCm } from "@/lib/product-arm-height";
import {
  TABLE_PRODUCT_SERIES,
  TABLE_PRODUCT_VARIANTS,
  SERIES_SELECT,
  SERIES_SELECT_NO_WEBSITE,
  VARIANT_SELECT,
  SERIES_SELECT_MINIMAL,
  VARIANT_SELECT_MINIMAL,
  SERIES_CONTENT_COLUMNS,
  SMALLWOOD_CATEGORY,
} from "@/lib/products-db";
import { Package, ChevronDown, ChevronRight, Plus, Eye, Pencil, Trash2, Download, Copy, FileText, Settings2, ClipboardList, X } from "lucide-react";
import * as RadixDialog from "@radix-ui/react-dialog";
import { AddSeriesDialog } from "@/components/products/add-series-dialog";
import { AddVariantDialog } from "@/components/products/add-variant-dialog";
import { EditSeriesDialog } from "@/components/products/edit-series-dialog";
import { EditSeriesContentDialog } from "@/components/products/edit-series-content-dialog";
import { EditVariantDialog } from "@/components/products/edit-variant-dialog";
import { ViewSeriesDialog } from "@/components/products/view-series-dialog";
import { ViewVariantDialog } from "@/components/products/view-variant-dialog";
import { EditSeriesChannelDiscountDialog } from "@/components/products/edit-series-channel-discount-dialog";
import { SeriesOptionsDialog } from "@/components/products/series-options-dialog";
import type { ChannelOption } from "@/components/products/edit-series-channel-discount-dialog";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { MobileSortBar } from "@/components/ui/mobile-sort-bar";
import { toast } from "sonner";
import { exportProductsCsv } from "@/components/products/export-products-csv";
import { PriceListExportDialog } from "@/components/products/price-list-export-dialog";
import { BomEditor } from "@/components/inventory/bom-editor";
import { MaterialSwatchesPanel } from "@/components/products/material-swatches-panel";

/** 支援 name 或 series_name 欄位（Supabase 表可能用其中一種） */
function mapSeries(r: Record<string, unknown>): SeriesRow {
  const nameVal = r.name ?? r.series_name;
  return {
    id: String(r.id),
    name: String(nameVal ?? ""),
    category: String(r.category ?? ""),
    notes: r.notes != null ? String(r.notes) : null,
    production_time: r.production_time != null ? String(r.production_time) : null,
    code_rule: r.code_rule != null ? String(r.code_rule) : null,
    design_concept: r.design_concept != null ? String(r.design_concept) : null,
    faq_scripts: r.faq_scripts != null ? String(r.faq_scripts) : null,
    social_media_copy: r.social_media_copy != null ? String(r.social_media_copy) : null,
    website_article: r.website_article != null ? String(r.website_article) : null,
    customization_rules: r.customization_rules != null ? String(r.customization_rules) : null,
    image_url: r.image_url != null ? String(r.image_url) : null,
    size_chart_urls: Array.isArray(r.size_chart_urls)
      ? (r.size_chart_urls as unknown[]).map((u) => String(u)).filter(Boolean)
      : [],
    detail_image_urls: Array.isArray(r.detail_image_urls)
      ? (r.detail_image_urls as unknown[]).map((u) => String(u)).filter(Boolean)
      : [],
    show_price_on_sheet: r.show_price_on_sheet === true,
    name_en: r.name_en != null ? String(r.name_en) : null,
    design_concept_en: r.design_concept_en != null ? String(r.design_concept_en) : null,
    customization_rules_en: r.customization_rules_en != null ? String(r.customization_rules_en) : null,
    sheet_hero_image_url: r.sheet_hero_image_url != null ? String(r.sheet_hero_image_url) : null,
    sheet_design_concept: r.sheet_design_concept != null ? String(r.sheet_design_concept) : null,
    sheet_customization_rules:
      r.sheet_customization_rules != null ? String(r.sheet_customization_rules) : null,
  };
}

type SeriesDiscount = {
  channel_id: string;
  discount_percent: number;
};

function mapVariant(r: Record<string, unknown>): VariantRow {
  return {
    id: String(r.id),
    series_id: String(r.series_id ?? ""),
    product_code: String(r.product_code ?? ""),
    wood_type: String(r.wood_type ?? ""),
    dimension_w: r.dimension_w != null ? Number(r.dimension_w) : null,
    dimension_d: r.dimension_d != null ? Number(r.dimension_d) : null,
    dimension_h: r.dimension_h != null ? Number(r.dimension_h) : null,
    seat_height_cm: r.seat_height_cm != null ? Number(r.seat_height_cm) : null,
    arm_height_cm: armHeightCm(r.arm_height_cm),
    base_price: r.base_price != null ? Number(r.base_price) : null,
    desktop_area: r.desktop_area != null ? Number(r.desktop_area) : null,
    spec1: r.spec1 != null ? String(r.spec1) : null,
    image_url: r.image_url != null ? String(r.image_url) : null,
    has_photo: r.has_photo === true,
    is_custom_order: r.is_custom_order === true,
    show_on_sheet: r.show_on_sheet === true,
    show_on_price_list: r.show_on_price_list === true,
    dimension_drawing_url: r.dimension_drawing_url != null ? String(r.dimension_drawing_url) : null,
    wood_value_id: r.wood_value_id != null ? String(r.wood_value_id) : null,
    size_value_id: r.size_value_id != null ? String(r.size_value_id) : null,
    cushion_value_id: r.cushion_value_id != null ? String(r.cushion_value_id) : null,
    config_value_id: r.config_value_id != null ? String(r.config_value_id) : null,
  };
}

/** 交期（product_series.production_time，以週為單位的文字）顯示：未填為「—」 */
function formatLeadTime(v: string | null | undefined): string {
  const text = v?.trim() ?? "";
  if (!text) return "—";
  // 已自帶單位（週／天／日／月）的自由文字原樣顯示，其餘補「週」
  return /[週天日月]/.test(text) ? text : `${text} 週`;
}

/** 交期排序值：取開頭數字，未填或非數字排最後 */
function leadTimeSortValue(v: string | null | undefined): number {
  const m = /\d+(?:\.\d+)?/.exec(v?.trim() ?? "");
  return m ? Number(m[0]) : Number.POSITIVE_INFINITY;
}

function formatDim(v: VariantRow): string {
  const w = v.dimension_w != null ? v.dimension_w : "";
  const d = v.dimension_d != null ? v.dimension_d : "";
  const h = v.dimension_h != null ? v.dimension_h : "";
  const parts = [w, d, h].filter((x) => x !== "");
  let base =
    parts.length === 0 ? "—" : `W:${parts[0]} x D:${parts[1] ?? "—"} x H:${parts[2] ?? "—"}`;
  const sh = v.seat_height_cm != null ? Number(v.seat_height_cm) : NaN;
  if (Number.isFinite(sh)) {
    base = base === "—" ? `座高 ${sh} cm` : `${base} · 座高 ${sh} cm`;
  }
  // 扶手高度未填寫者完全不出現
  return appendArmHeight(base, v.arm_height_cm) ?? base;
}

type SeriesSortKey = "name" | "category" | "leadTime" | "variantCount" | "bomCount";
type VariantSortKey = "product_code" | "wood_type" | "spec1" | "dimension" | "base_price";

const SERIES_SORT_OPTIONS: readonly { key: SeriesSortKey; label: string }[] = [
  { key: "name", label: "系列名稱" },
  { key: "category", label: "類別" },
  { key: "leadTime", label: "交期" },
  { key: "variantCount", label: "規格數" },
  { key: "bomCount", label: "用料表" },
];

const VARIANT_SORT_OPTIONS: readonly { key: VariantSortKey; label: string }[] = [
  { key: "product_code", label: "代碼" },
  { key: "wood_type", label: "木種" },
  { key: "spec1", label: "規格" },
  { key: "dimension", label: "尺寸" },
  { key: "base_price", label: "定價" },
];

function ProductSeriesPanel({
  isAdmin = false,
  smallWood = false,
}: { isAdmin?: boolean; smallWood?: boolean } = {}) {
  const [seriesList, setSeriesList] = useState<SeriesRow[]>([]);
  const [variantsList, setVariantsList] = useState<VariantRow[]>([]);
  const [channels, setChannels] = useState<ChannelOption[]>([]);
  const [seriesDiscounts, setSeriesDiscounts] = useState<Record<string, SeriesDiscount[]>>({});
  /** 各系列的 BOM 線數（一次查完全表 series_id 後彙總，不逐系列查） */
  const [bomCountBySeries, setBomCountBySeries] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [filterCategory, setFilterCategory] = useState("");
  const [viewSeries, setViewSeries] = useState<SeriesRow | null>(null);
  const [editSeries, setEditSeries] = useState<SeriesRow | null>(null);
  const [addVariantSeries, setAddVariantSeries] = useState<SeriesRow | null>(null);
  const [optionsSeries, setOptionsSeries] = useState<SeriesRow | null>(null);
  const [bomSeries, setBomSeries] = useState<SeriesRow | null>(null);
  const [editDiscountSeries, setEditDiscountSeries] = useState<SeriesRow | null>(null);
  const [viewVariant, setViewVariant] = useState<VariantRow | null>(null);
  const [editVariant, setEditVariant] = useState<VariantRow | null>(null);
  const [deleteConfirmSeries, setDeleteConfirmSeries] = useState<SeriesRow | null>(null);
  const [deleteConfirmVariant, setDeleteConfirmVariant] = useState<VariantRow | null>(null);
  const [copyConfirmVariant, setCopyConfirmVariant] = useState<VariantRow | null>(null);
  const [seriesSort, setSeriesSort] = useState<{ key: SeriesSortKey; asc: boolean }>({
    key: "name",
    asc: true,
  });
  const [variantSort, setVariantSort] = useState<{ key: VariantSortKey; asc: boolean }>({
    key: "product_code",
    asc: true,
  });

  const variantsBySeries = useMemo(() => {
    const map: Record<string, VariantRow[]> = {};
    for (const v of variantsList) {
      if (!map[v.series_id]) map[v.series_id] = [];
      map[v.series_id].push(v);
    }
    return map;
  }, [variantsList]);

  const categories = useMemo(() => {
    return [...new Set(seriesList.map((s) => s.category).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }, [seriesList]);

  const channelNameMap = useMemo(() => {
    const m: Record<string, string> = {};
    channels.forEach((c) => {
      m[c.id] = c.name;
    });
    return m;
  }, [channels]);

  const filteredSeries = useMemo(() => {
    if (!filterCategory) return seriesList;
    return seriesList.filter((s) => s.category === filterCategory);
  }, [seriesList, filterCategory]);

  const sortedSeries = useMemo(() => {
    const base = [...filteredSeries];
    base.sort((a, b) => {
      const ascFactor = seriesSort.asc ? 1 : -1;
      switch (seriesSort.key) {
        case "category": {
          const aVal = a.category || "";
          const bVal = b.category || "";
          return ascFactor * aVal.localeCompare(bVal);
        }
        case "leadTime": {
          const aVal = leadTimeSortValue(a.production_time);
          const bVal = leadTimeSortValue(b.production_time);
          return ascFactor * (aVal - bVal);
        }
        case "variantCount": {
          const aCount = (variantsBySeries[a.id] ?? []).length;
          const bCount = (variantsBySeries[b.id] ?? []).length;
          return ascFactor * (aCount - bCount);
        }
        case "bomCount": {
          return ascFactor * ((bomCountBySeries[a.id] ?? 0) - (bomCountBySeries[b.id] ?? 0));
        }
        case "name":
        default: {
          const aVal = a.name || "";
          const bVal = b.name || "";
          return ascFactor * aVal.localeCompare(bVal);
        }
      }
    });
    return base;
  }, [filteredSeries, seriesSort, variantsBySeries, bomCountBySeries]);

  async function fetchData() {
    setLoading(true);
    setLoadError(null);
    let seriesData: Record<string, unknown>[] | null = null;
    let variantsData: Record<string, unknown>[] = [];

    const seriesRes = await supabase.from(TABLE_PRODUCT_SERIES).select(SERIES_SELECT).is("deleted_at", null).order("id", { ascending: true });
    if (seriesRes.error) {
      // 若完整欄位失敗，先嘗試只取基本欄位（仍包含 code_rule），避免因為文案欄位不存在而看不到編碼原則
      const basicRes = await supabase
        .from(TABLE_PRODUCT_SERIES)
        .select("id, name:series_name, category, notes, production_time, code_rule, image_url")
        .is("deleted_at", null).order("id", { ascending: true });
      if (!basicRes.error) {
        seriesData = (basicRes.data ?? []) as unknown as Record<string, unknown>[];
      } else {
        const noWebsite = await supabase
          .from(TABLE_PRODUCT_SERIES)
          .select(SERIES_SELECT_NO_WEBSITE)
          .is("deleted_at", null).order("id", { ascending: true });
        if (!noWebsite.error) {
          seriesData = (noWebsite.data ?? []) as unknown as Record<string, unknown>[];
        }
      }
      if (seriesData === null) {
        const fallback = await supabase
          .from(TABLE_PRODUCT_SERIES)
          .select(SERIES_SELECT_MINIMAL)
          .is("deleted_at", null).order("id", { ascending: true });
        if (!fallback.error) {
          seriesData = (fallback.data ?? []) as unknown as Record<string, unknown>[];
        } else {
          const minimal = await supabase
            .from(TABLE_PRODUCT_SERIES)
            .select("id, name:series_name, category")
            .is("deleted_at", null).order("id", { ascending: true });
          if (!minimal.error) {
            seriesData = (minimal.data ?? []) as unknown as Record<string, unknown>[];
          } else if (/name/i.test(seriesRes.error.message ?? "")) {
            const contentCols = SERIES_CONTENT_COLUMNS.join(", ");
            const bySeriesNameFull = await supabase
              .from(TABLE_PRODUCT_SERIES)
              .select(`id, series_name, category, notes, production_time, code_rule, ${contentCols}, image_url`)
              .is("deleted_at", null).order("id", { ascending: true });
            if (!bySeriesNameFull.error) {
              seriesData = (bySeriesNameFull.data ?? []) as unknown as Record<string, unknown>[];
            } else {
              const bySeriesName = await supabase
                .from(TABLE_PRODUCT_SERIES)
                .select("id, series_name, category")
                .is("deleted_at", null).order("id", { ascending: true });
              if (!bySeriesName.error) {
                seriesData = bySeriesName.data as Record<string, unknown>[];
              } else {
                const altMin = await supabase
                  .from(TABLE_PRODUCT_SERIES)
                  .select("id, series_name")
                  .is("deleted_at", null).order("id", { ascending: true });
                if (!altMin.error) {
                  seriesData = altMin.data as Record<string, unknown>[];
                } else {
                  setLoadError(seriesRes.error.message || "無法讀取 product_series");
                }
              }
            }
          } else {
            setLoadError(seriesRes.error.message || "無法讀取 product_series");
          }
        }
      }
    } else {
      seriesData = (seriesRes.data ?? []) as unknown as Record<string, unknown>[];
    }

    const variantsRes = await supabase.from(TABLE_PRODUCT_VARIANTS).select(VARIANT_SELECT).is("deleted_at", null);
    if (variantsRes.error) {
      const fallback = await supabase.from(TABLE_PRODUCT_VARIANTS).select(VARIANT_SELECT_MINIMAL).is("deleted_at", null);
      variantsData = (fallback.data ?? variantsRes.data ?? []) as Record<string, unknown>[];
    } else {
      variantsData = (variantsRes.data ?? []) as Record<string, unknown>[];
    }

    // 小木器類別獨立分頁：主「產品系列」分頁排除、小木器分頁僅顯示該類別
    const allSeries = (seriesData ?? []).map(mapSeries);
    const isSmallWood = (s: SeriesRow) => s.category.trim() === SMALLWOOD_CATEGORY;
    const scopedSeries = smallWood ? allSeries.filter(isSmallWood) : allSeries.filter((s) => !isSmallWood(s));
    const scopedIds = new Set(scopedSeries.map((s) => s.id));
    setSeriesList(scopedSeries);
    setVariantsList(variantsData.map(mapVariant).filter((v) => scopedIds.has(v.series_id)));
    setLoading(false);
  }

  async function fetchChannels() {
    const { data, error } = await supabase
      .from("channels")
      .select("id, name")
      .order("sort_order", { ascending: true })
      .order("name", { ascending: true });
    if (error) {
      // 通路讀不到時不阻擋產品頁，只在設定折扣時提示
      return;
    }
    setChannels(
      ((data ?? []) as any[]).map((r) => ({
        id: String(r.id),
        name: String(r.name ?? ""),
      }))
    );
  }

  async function fetchSeriesDiscounts() {
    const { data, error } = await supabase
      .from("product_series_channel_discounts")
      .select("series_id, channel_id, discount_percent");
    if (error) {
      // 折扣讀不到不影響主畫面，只是在變價時無法顯示
      return;
    }
    const map: Record<string, SeriesDiscount[]> = {};
    (data ?? []).forEach((row: any) => {
      const sid = String(row.series_id);
      if (!map[sid]) map[sid] = [];
      map[sid].push({
        channel_id: String(row.channel_id),
        discount_percent: Number(row.discount_percent ?? 0),
      });
    });
    setSeriesDiscounts(map);
  }

  /** 只抓 series_id 一欄再彙總；BOM 線總量小，不需要每個系列各發一次 count 查詢 */
  async function fetchBomCounts() {
    const { data, error } = await supabase.from("bom_lines").select("series_id");
    if (error) {
      // 用料表計數讀不到不影響產品列表，展開時仍會各自載入
      return;
    }
    const map: Record<string, number> = {};
    (data ?? []).forEach((row: { series_id: string | null }) => {
      const sid = String(row.series_id ?? "");
      if (!sid) return;
      map[sid] = (map[sid] ?? 0) + 1;
    });
    setBomCountBySeries(map);
  }

  /** 展開區的 BomEditor 增刪線後即時同步列表計數，免得重抓全表 */
  const handleBomCountChange = useCallback((sid: string, count: number) => {
    setBomCountBySeries((prev) => (prev[sid] === count ? prev : { ...prev, [sid]: count }));
  }, []);

  useEffect(() => {
    fetchData();
    fetchChannels();
    fetchSeriesDiscounts();
    fetchBomCounts();
  }, []);

  function toggleExpanded(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function requestDeleteSeries(series: SeriesRow) {
    setDeleteConfirmSeries(series);
  }

  async function performDeleteSeries() {
    if (!deleteConfirmSeries) return;
    const series = deleteConfirmSeries;
    setDeleteConfirmSeries(null);
    const seriesVariants = variantsBySeries[series.id] ?? [];
    for (const v of seriesVariants) {
      const { error: err } = await supabase
        .from(TABLE_PRODUCT_VARIANTS)
        .update({ deleted_at: new Date().toISOString() })
        .eq("id", v.id);
      if (err) {
        toast.error(err.message || "刪除規格時失敗");
        return;
      }
    }
    const { error } = await supabase
      .from(TABLE_PRODUCT_SERIES)
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", series.id);
    if (error) {
      toast.error(error.message || "刪除系列失敗");
      return;
    }
    toast.success("已刪除系列");
    fetchData();
    setViewSeries(null);
    setEditSeries(null);
    setAddVariantSeries(null);
  }

  function requestDeleteVariant(v: VariantRow) {
    setDeleteConfirmVariant(v);
  }

  function sortVariants(variants: VariantRow[]): VariantRow[] {
    const ascFactor = variantSort.asc ? 1 : -1;
    return [...variants].sort((a, b) => {
      switch (variantSort.key) {
        case "wood_type": {
          const aVal = a.wood_type || "";
          const bVal = b.wood_type || "";
          return ascFactor * aVal.localeCompare(bVal);
        }
        case "spec1": {
          const aVal = a.spec1 || "";
          const bVal = b.spec1 || "";
          return ascFactor * aVal.localeCompare(bVal);
        }
        case "dimension": {
          const aDims = [a.dimension_w ?? 0, a.dimension_d ?? 0, a.dimension_h ?? 0];
          const bDims = [b.dimension_w ?? 0, b.dimension_d ?? 0, b.dimension_h ?? 0];
          const aKey = aDims[0] * 1_000_000 + aDims[1] * 1_000 + aDims[2];
          const bKey = bDims[0] * 1_000_000 + bDims[1] * 1_000 + bDims[2];
          return ascFactor * (aKey - bKey);
        }
        case "base_price": {
          const aVal = a.base_price ?? Number.POSITIVE_INFINITY;
          const bVal = b.base_price ?? Number.POSITIVE_INFINITY;
          return ascFactor * (aVal - bVal);
        }
        case "product_code":
        default: {
          const aVal = a.product_code || "";
          const bVal = b.product_code || "";
          return ascFactor * aVal.localeCompare(bVal);
        }
      }
    });
  }

  /** 各通路價（依系列折扣現算）；未填定價回傳 null，未設定折扣回傳空陣列 */
  function channelPriceLines(v: VariantRow): string[] | null {
    if (v.base_price == null) return null;
    const discounts = seriesDiscounts[v.series_id] ?? [];
    return discounts
      .map((d) => {
        const name = channelNameMap[d.channel_id];
        if (!name) return null;
        const price = Math.round(v.base_price! * (1 - d.discount_percent / 100));
        const pct = d.discount_percent;
        const pctText = Number.isFinite(pct) && pct !== 0 ? ` (${pct}%)` : "";
        return `${name}: ${price.toLocaleString()}${pctText}`;
      })
      .filter(Boolean) as string[];
  }

  function renderSeriesThumb(series: SeriesRow, sizeClassName: string) {
    if (!series.image_url) return null;
    return (
      <span className={cn("inline-flex shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted", sizeClassName)}>
        <img src={series.image_url} alt={series.name || "系列主圖"} className="h-full w-full object-cover" />
      </span>
    );
  }

  function renderVariantImage(v: VariantRow, series: SeriesRow) {
    const displayImageUrl = v.image_url ?? series.image_url ?? null;
    return displayImageUrl ? (
      <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted">
        <img src={displayImageUrl} alt={v.product_code || "規格圖片"} className="h-full w-full object-cover" />
      </span>
    ) : (
      <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-dashed border-muted text-[10px] text-muted-foreground">
        無圖
      </span>
    );
  }

  function renderFlagCheckbox(v: VariantRow, field: "show_on_sheet" | "show_on_price_list" | "has_photo") {
    const meta = {
      show_on_sheet: { aria: "顯示於介紹表", title: "顯示於產品介紹表" },
      show_on_price_list: { aria: "顯示於價目表", title: "顯示於價目表" },
      has_photo: { aria: "已有實拍照片", title: "已有實拍照片" },
    }[field];
    return (
      <input
        type="checkbox"
        checked={v[field] === true}
        onChange={() => toggleVariantFlag(v, field)}
        className="h-4 w-4 rounded border-input accent-primary"
        aria-label={`${v.product_code} ${meta.aria}`}
        title={meta.title}
      />
    );
  }

  function renderWarnBadge(text: string) {
    return (
      <span className="rounded-full border border-accent-warn/60 px-1.5 py-0.5 text-[10px] leading-none text-accent-warn whitespace-nowrap">
        {text}
      </span>
    );
  }

  function renderSeriesActions(series: SeriesRow) {
    return (
      <div className="flex items-center justify-end gap-1">
        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setViewSeries(series)} aria-label={`總覽 ${series.name}`}>
          <Eye className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setEditSeries(series)} aria-label={`編輯系列 ${series.name}`}>
          <Pencil className="h-4 w-4" />
        </Button>
        <a
          href={`/print/series/${series.id}`}
          target="_blank"
          rel="noopener noreferrer"
          className={buttonVariants({ variant: "ghost", size: "icon", className: "h-8 w-8" })}
          aria-label={`產品介紹表 PDF ${series.name}`}
          title="產品介紹表 / PDF"
        >
          <FileText className="h-4 w-4" />
        </a>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8 text-destructive hover:text-destructive"
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); requestDeleteSeries(series); }}
          aria-label={`刪除系列 ${series.name}`}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
    );
  }

  /** 展開系列後的工具列：用料表／選項設定／新增規格 */
  function renderSeriesToolbar(series: SeriesRow) {
    return (
      <>
        <Button
          variant="outline"
          className="h-8 px-3 gap-1.5 text-xs"
          onClick={() => setBomSeries(series)}
        >
          <ClipboardList className="h-3.5 w-3.5" />
          用料表{(bomCountBySeries[series.id] ?? 0) > 0 ? `（${bomCountBySeries[series.id]}）` : ""}
        </Button>
        {isAdmin && (
          <Button
            variant="outline"
            className="h-8 px-3 gap-1.5 text-xs"
            onClick={() => setOptionsSeries(series)}
          >
            <Settings2 className="h-3.5 w-3.5" />
            選項設定
          </Button>
        )}
        <Button
          variant="outline"
          className="h-8 px-3 gap-1.5 text-xs"
          onClick={() => setAddVariantSeries(series)}
        >
          <Plus className="h-3.5 w-3.5" />
          新增規格
        </Button>
      </>
    );
  }

  function renderVariantActions(v: VariantRow, size: "sm" | "md" = "sm") {
    const btn = size === "sm" ? "h-7 w-7" : "h-8 w-8";
    const icon = size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4";
    return (
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="icon" className={btn} onClick={() => setViewVariant(v)} aria-label={`檢視 ${v.product_code}`}>
          <Eye className={icon} />
        </Button>
        <Button variant="ghost" size="icon" className={btn} onClick={() => setEditVariant(v)} aria-label={`修改 ${v.product_code}`}>
          <Pencil className={icon} />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={btn}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setCopyConfirmVariant(v);
          }}
          aria-label={`複製 ${v.product_code}`}
        >
          <Copy className={icon} />
        </Button>
        <Button type="button" variant="ghost" size="icon" className={`${btn} text-destructive hover:text-destructive`} onClick={(e) => { e.preventDefault(); e.stopPropagation(); requestDeleteVariant(v); }} aria-label={`刪除 ${v.product_code}`}>
          <Trash2 className={icon} />
        </Button>
      </div>
    );
  }

  function renderLegacyBadge(v: VariantRow) {
    if (!isLegacyVariant(v)) return null;
    return (
      <span
        className="ml-1.5 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-400 align-middle"
        title="非勾選生成的舊規格（未連結選項軸）"
      >
        舊
      </span>
    );
  }

  /** 介紹表／價目表／實拍照勾選快速切換（不開編輯視窗），本地同步不重抓全表 */
  async function toggleVariantFlag(
    v: VariantRow,
    field: "show_on_sheet" | "show_on_price_list" | "has_photo"
  ) {
    const next = !(v[field] === true);
    const { error } = await supabase
      .from(TABLE_PRODUCT_VARIANTS)
      .update({ [field]: next })
      .eq("id", v.id);
    if (error) {
      toast.error(error.message || "更新勾選失敗");
      return;
    }
    setVariantsList((prev) =>
      prev.map((x) => (x.id === v.id ? { ...x, [field]: next } : x))
    );
  }

  async function performDeleteVariant() {
    if (!deleteConfirmVariant) return;
    const v = deleteConfirmVariant;
    setDeleteConfirmVariant(null);
    const { error } = await supabase
      .from(TABLE_PRODUCT_VARIANTS)
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", v.id);
    if (error) {
      toast.error(error.message || "刪除失敗");
      return;
    }
    toast.success("已刪除規格");
    fetchData();
    setViewVariant(null);
    setEditVariant(null);
  }

  async function performCopyVariant() {
    if (!copyConfirmVariant) return;
    const source = copyConfirmVariant;
    setCopyConfirmVariant(null);
    const base = (source.product_code || "規格").trim();
    const payloadBase: Record<string, unknown> = {
      series_id: source.series_id,
      wood_type: source.wood_type?.trim() || null,
      dimension_w: source.dimension_w ?? null,
      dimension_d: source.dimension_d ?? null,
      dimension_h: source.dimension_h ?? null,
      seat_height_cm: source.seat_height_cm ?? null,
      arm_height_cm: source.arm_height_cm ?? null,
      base_price: source.base_price ?? null,
      spec1: source.spec1?.trim() || null,
      image_url: source.image_url?.trim() || null,
    };

    let newId: string | null = null;
    let newCode: string | null = null;
    for (let n = 0; n < 25; n++) {
      const product_code = n === 0 ? `${base} (複製)` : `${base} (複製 ${n + 1})`;
      const { data, error } = await supabase
        .from(TABLE_PRODUCT_VARIANTS)
        .insert({ ...payloadBase, product_code })
        .select("id")
        .single();
      if (!error && data) {
        newId = String((data as { id: string }).id);
        newCode = product_code;
        break;
      }
      if (!/duplicate|23505|unique/i.test(String(error?.message))) {
        toast.error(error?.message || "複製失敗");
        return;
      }
    }
    if (!newId) {
      toast.error("無法產生不重複的產品代碼，請稍後再試或手動新增");
      return;
    }

    const { data: channelPrices } = await supabase
      .from("product_variant_channel_prices")
      .select("channel_id, price")
      .eq("variant_id", source.id);
    if (channelPrices?.length) {
      const rows = (channelPrices as { channel_id: string; price: number }[]).map((p) => ({
        variant_id: newId,
        channel_id: p.channel_id,
        price: p.price,
      }));
      const { error: priceErr } = await supabase.from("product_variant_channel_prices").insert(rows);
      if (priceErr) {
        toast.warning("規格已複製，但部分通路售價未能一併複製");
      }
    }

    toast.success(newCode ? `已複製規格（${newCode}）` : "已複製規格");
    setExpandedIds((prev) => new Set(prev).add(source.series_id));
    fetchData();
  }

  function handleExport() {
    if (!seriesList.length || !variantsList.length) {
      toast.info("目前沒有可匯出的產品規格資料");
      return;
    }
    exportProductsCsv(seriesList, variantsList);
    toast.success("已匯出產品規格 CSV");
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-4">
        <div className="rounded-xl border border-border bg-card px-5 py-4">
          <div className="flex items-center gap-4">
            <div className="h-10 w-10 animate-pulse rounded-lg bg-muted" />
            <div className="space-y-2">
              <div className="h-3 w-24 animate-pulse rounded bg-muted" />
              <div className="h-6 w-16 animate-pulse rounded bg-muted" />
            </div>
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-8 text-center text-muted-foreground">載入產品資料中…</div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-4">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-secondary" aria-hidden>
              <Package className="h-5 w-5 text-primary" />
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">產品資料</p>
              <p className="text-xl font-semibold text-foreground">產品系列</p>
            </div>
          </div>
        </div>
        <div className="rounded-xl border border-destructive/50 bg-destructive/5 p-5 space-y-3">
          <p className="font-medium text-foreground">無法連結到 product_series</p>
          <p className="text-sm text-muted-foreground">請確認 Supabase 已建立資料表 <code className="rounded bg-muted px-1 py-0.5 text-xs">product_series</code>，且專案權限允許讀取。錯誤訊息：</p>
          <p className="text-sm text-destructive break-all">{loadError}</p>
          <Button variant="outline" className="h-8 px-3 text-xs" onClick={fetchData}>
            重新載入
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-4 rounded-xl border border-border bg-card px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-6">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-secondary" aria-hidden>
            <Package className="h-5 w-5 text-primary" />
          </div>
          <div>
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">產品資料</p>
            <p className="text-xl font-semibold text-foreground">{seriesList.length} 種系列 · {variantsList.length} 種規格</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AddSeriesDialog onSuccess={fetchData} defaultCategory={smallWood ? SMALLWOOD_CATEGORY : undefined} />
          {isAdmin && (
            <>
              <PriceListExportDialog
                seriesList={seriesList}
                variantsList={variantsList}
                categories={categories}
              />
              <Button
                variant="outline"
                className="h-8 shrink-0 px-3 text-xs"
                onClick={handleExport}
                disabled={!seriesList.length || !variantsList.length}
                aria-label="匯出產品規格 CSV"
              >
                <Download className="h-4 w-4" />
                匯出 CSV
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card overflow-x-auto">
        <div className="flex flex-wrap items-center gap-3 border-b border-border bg-muted/20 px-4 py-3">
          {!smallWood && (
            <>
              <span className="text-xs font-medium text-muted-foreground shrink-0">篩選類別</span>
              <select
                value={filterCategory}
                onChange={(e) => setFilterCategory(e.target.value)}
                className="h-8 min-w-[7rem] rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                aria-label="依類別篩選"
              >
                <option value="">全部</option>
                {categories.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </>
          )}
          <span className="text-xs text-muted-foreground ml-auto">共 {filteredSeries.length} 個系列</span>
        </div>

        {/* 手機／平板（lg 以下）：系列卡片，展開後規格也以卡片呈現 */}
        <div className="flex flex-col gap-2 p-3 lg:hidden">
          <MobileSortBar
            options={SERIES_SORT_OPTIONS}
            sortKey={seriesSort.key}
            asc={seriesSort.asc}
            onKeyChange={(key) => setSeriesSort({ key, asc: true })}
            onToggleDir={() => setSeriesSort((prev) => ({ ...prev, asc: !prev.asc }))}
          />
          {filteredSeries.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {seriesList.length === 0 ? "尚無產品系列，請點「新增系列」建立。" : "無符合篩選條件的系列。"}
            </p>
          ) : (
            <div className="grid grid-cols-1 items-start gap-2 md:grid-cols-2">
              {sortedSeries.map((series) => {
                const isExpanded = expandedIds.has(series.id);
                const variants = variantsBySeries[series.id] ?? [];
                const bomCount = bomCountBySeries[series.id] ?? 0;
                return (
                  <div
                    key={series.id}
                    className={cn(
                      "flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3",
                      isExpanded && "md:col-span-2"
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setViewSeries(series)}
                      className="flex min-w-0 items-start gap-3 rounded text-left focus:outline-none focus:ring-2 focus:ring-ring"
                    >
                      {renderSeriesThumb(series, "h-12 w-12")}
                      <span className="flex min-w-0 flex-col">
                        <span className="break-words text-sm font-medium text-primary">{series.name || "—"}</span>
                        {series.notes?.trim() && (
                          <span className="mt-0.5 break-words text-[11px] text-muted-foreground">{series.notes}</span>
                        )}
                      </span>
                    </button>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      {series.category ? <span>{series.category}</span> : null}
                      <span>交期 {formatLeadTime(series.production_time)}</span>
                      <span>規格 {variants.length}</span>
                      <span>
                        用料表 {bomCount > 0 ? bomCount : <span className="text-accent-warn">未建</span>}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
                      <Button
                        type="button"
                        variant="outline"
                        className="h-8 gap-1 px-2 text-xs"
                        aria-expanded={isExpanded}
                        onClick={() => toggleExpanded(series.id)}
                      >
                        {isExpanded ? "收合規格" : `規格（${variants.length}）`}
                        <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", isExpanded && "rotate-180")} aria-hidden />
                      </Button>
                      <div className="ml-auto">{renderSeriesActions(series)}</div>
                    </div>
                    {isExpanded && (
                      <div className="flex flex-col gap-2 rounded-md bg-muted/30 p-2">
                        <div className="flex flex-wrap items-center gap-2">{renderSeriesToolbar(series)}</div>
                        {variants.length > 1 && (
                          <MobileSortBar
                            options={VARIANT_SORT_OPTIONS}
                            sortKey={variantSort.key}
                            asc={variantSort.asc}
                            onKeyChange={(key) => setVariantSort({ key, asc: true })}
                            onToggleDir={() => setVariantSort((prev) => ({ ...prev, asc: !prev.asc }))}
                          />
                        )}
                        {variants.length === 0 ? (
                          <p className="py-4 text-center text-sm text-muted-foreground">尚無規格，請點「新增規格」建立。</p>
                        ) : (
                          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                            {sortVariants(variants).map((v) => {
                              const priceLines = channelPriceLines(v);
                              return (
                                <div key={v.id} className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-card p-2.5">
                                  <div className="flex items-start gap-2.5">
                                    {renderVariantImage(v, series)}
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-start justify-between gap-2">
                                        <p className="min-w-0 break-words text-sm font-medium text-foreground">
                                          {v.product_code || "—"}
                                          {renderLegacyBadge(v)}
                                        </p>
                                        <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                                          {v.base_price != null ? `$${v.base_price.toLocaleString()}` : "—"}
                                        </span>
                                      </div>
                                      <p className="break-words text-xs text-muted-foreground">
                                        {[v.wood_type, v.spec1].filter(Boolean).join("・") || "—"}
                                      </p>
                                      <p className="break-words text-xs text-muted-foreground">{formatDim(v)}</p>
                                    </div>
                                  </div>
                                  {priceLines != null && (
                                    <p className="break-words text-[11px] text-muted-foreground">
                                      通路價：{priceLines.length ? priceLines.join("、") : "尚未設定"}
                                    </p>
                                  )}
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border/60 pt-2 text-xs text-foreground">
                                    <span className="inline-flex items-center gap-1">
                                      <label className="inline-flex items-center gap-1.5">
                                        {renderFlagCheckbox(v, "show_on_sheet")}
                                        介紹表
                                      </label>
                                      {v.show_on_sheet === true && !v.dimension_drawing_url?.trim() && renderWarnBadge("缺線圖")}
                                    </span>
                                    <label className="inline-flex items-center gap-1.5">
                                      {renderFlagCheckbox(v, "show_on_price_list")}
                                      價目表
                                    </label>
                                    <span className="inline-flex items-center gap-1">
                                      <label className="inline-flex items-center gap-1.5">
                                        {renderFlagCheckbox(v, "has_photo")}
                                        實拍照
                                      </label>
                                      {v.has_photo !== true && !v.is_custom_order && renderWarnBadge("缺實拍")}
                                    </span>
                                    <div className="ml-auto">{renderVariantActions(v, "md")}</div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 電腦（lg 以上）：表格 */}
        <div className="hidden lg:block">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent border-b border-border">
                <TableHead className="w-10 p-2" aria-label="展開/收合" />
                <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 hover:text-primary"
                    onClick={() =>
                      setSeriesSort((prev) => ({
                        key: "name",
                        asc: prev.key === "name" ? !prev.asc : true,
                      }))
                    }
                    aria-label={`依系列名稱排序（目前為${seriesSort.key === "name" && !seriesSort.asc ? "降冪" : "升冪"}）`}
                  >
                    <span>系列名稱</span>
                    <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                      {seriesSort.key === "name" ? (seriesSort.asc ? "↑" : "↓") : "–"}
                    </span>
                  </button>
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 hover:text-primary"
                    onClick={() =>
                      setSeriesSort((prev) => ({
                        key: "category",
                        asc: prev.key === "category" ? !prev.asc : true,
                      }))
                    }
                    aria-label={`依類別排序（目前為${
                      seriesSort.key === "category" && !seriesSort.asc ? "降冪" : "升冪"
                    }）`}
                  >
                    <span>類別</span>
                    <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                      {seriesSort.key === "category" ? (seriesSort.asc ? "↑" : "↓") : "–"}
                    </span>
                  </button>
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none whitespace-nowrap">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 hover:text-primary"
                    onClick={() =>
                      setSeriesSort((prev) => ({
                        key: "leadTime",
                        asc: prev.key === "leadTime" ? !prev.asc : true,
                      }))
                    }
                    aria-label={`依交期排序（目前為${
                      seriesSort.key === "leadTime" && !seriesSort.asc ? "降冪" : "升冪"
                    }）`}
                  >
                    <span>交期</span>
                    <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                      {seriesSort.key === "leadTime" ? (seriesSort.asc ? "↑" : "↓") : "–"}
                    </span>
                  </button>
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 hover:text-primary"
                    onClick={() =>
                      setSeriesSort((prev) => ({
                        key: "variantCount",
                        asc: prev.key === "variantCount" ? !prev.asc : true,
                      }))
                    }
                    aria-label={`依規格數排序（目前為${
                      seriesSort.key === "variantCount" && !seriesSort.asc ? "降冪" : "升冪"
                    }）`}
                  >
                    <span>規格數</span>
                    <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                      {seriesSort.key === "variantCount" ? (seriesSort.asc ? "↑" : "↓") : "–"}
                    </span>
                  </button>
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 hover:text-primary"
                    onClick={() =>
                      setSeriesSort((prev) => ({
                        key: "bomCount",
                        asc: prev.key === "bomCount" ? !prev.asc : true,
                      }))
                    }
                    aria-label={`依用料表線數排序（目前為${
                      seriesSort.key === "bomCount" && !seriesSort.asc ? "降冪" : "升冪"
                    }）`}
                  >
                    <span>用料表</span>
                    <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                      {seriesSort.key === "bomCount" ? (seriesSort.asc ? "↑" : "↓") : "–"}
                    </span>
                  </button>
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 min-w-[200px] text-right" aria-label="操作">
                  操作
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredSeries.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                    <span>{seriesList.length === 0 ? "尚無產品系列，請點「新增系列」建立。" : "無符合篩選條件的系列。"}</span>
                  </TableCell>
                </TableRow>
              ) : (
                sortedSeries.map((series) => {
                  const isExpanded = expandedIds.has(series.id);
                  const variants = variantsBySeries[series.id] ?? [];
                  const bomCount = bomCountBySeries[series.id] ?? 0;
                  return (
                    <Fragment key={series.id}>
                      <TableRow className="border-b border-border hover:bg-muted/30">
                        <TableCell className="w-10 p-2 align-middle">
                          <button
                            type="button"
                            onClick={() => toggleExpanded(series.id)}
                            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted focus:outline-none focus:ring-2 focus:ring-ring"
                            aria-label={isExpanded ? "收合" : "展開"}
                          >
                            {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                          </button>
                        </TableCell>
                        <TableCell className="text-sm font-medium p-2">
                          <button
                            type="button"
                            onClick={() => setViewSeries(series)}
                            className="flex items-center gap-2 text-left text-primary hover:underline focus:outline-none focus:ring-2 focus:ring-ring rounded"
                          >
                            {renderSeriesThumb(series, "h-9 w-9")}
                            <span className="flex flex-col">
                              <span>{series.name || "—"}</span>
                              {series.notes?.trim() && (
                                <span className="mt-0.5 text-[11px] text-muted-foreground">
                                  {series.notes}
                                </span>
                              )}
                            </span>
                          </button>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground p-2">{series.category || "—"}</TableCell>
                        <TableCell className="text-sm text-muted-foreground p-2 whitespace-nowrap">{formatLeadTime(series.production_time)}</TableCell>
                        <TableCell className="text-sm text-muted-foreground p-2">{variants.length}</TableCell>
                        <TableCell className="text-sm p-2">
                          {bomCount > 0 ? (
                            <span className="text-muted-foreground">{bomCount}</span>
                          ) : (
                            <span className="text-accent-warn">未建</span>
                          )}
                        </TableCell>
                        <TableCell className="p-2 text-right">{renderSeriesActions(series)}</TableCell>
                      </TableRow>
                      <TableRow className="border-b border-border bg-muted/10 hover:bg-muted/10">
                        <TableCell colSpan={7} className="p-0 align-top">
                          <div
                            className="w-0 min-w-full overflow-hidden transition-[max-height] duration-300 ease-out"
                            style={{ maxHeight: isExpanded ? "80vh" : 0 }}
                          >
                            <div className="bg-muted/20 px-4 pb-4 pt-2 max-h-[70vh] overflow-y-auto">
                              <div className="flex flex-wrap items-center justify-end gap-2 mb-2">
                                {renderSeriesToolbar(series)}
                              </div>
                              <div className="rounded-lg border border-border bg-card overflow-x-auto">
                                <Table>
                                  <TableHeader>
                                    <TableRow className="hover:bg-transparent border-b border-border">
                                      <TableHead className="text-xs font-semibold p-2 w-16">
                                        圖片
                                      </TableHead>
                                      <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                                        <button
                                          type="button"
                                          className="inline-flex items-center gap-1.5 hover:text-primary"
                                          onClick={() =>
                                            setVariantSort((prev) => ({
                                              key: "product_code",
                                              asc: prev.key === "product_code" ? !prev.asc : true,
                                            }))
                                          }
                                          aria-label={`依代碼排序（目前為${
                                            variantSort.key === "product_code" && !variantSort.asc ? "降冪" : "升冪"
                                          }）`}
                                        >
                                          <span>代碼</span>
                                          <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                                            {variantSort.key === "product_code" ? (variantSort.asc ? "↑" : "↓") : "–"}
                                          </span>
                                        </button>
                                      </TableHead>
                                      <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                                        <button
                                          type="button"
                                          className="inline-flex items-center gap-1.5 hover:text-primary"
                                          onClick={() =>
                                            setVariantSort((prev) => ({
                                              key: "wood_type",
                                              asc: prev.key === "wood_type" ? !prev.asc : true,
                                            }))
                                          }
                                          aria-label={`依木種排序（目前為${
                                            variantSort.key === "wood_type" && !variantSort.asc ? "降冪" : "升冪"
                                          }）`}
                                        >
                                          <span>木種</span>
                                          <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                                            {variantSort.key === "wood_type" ? (variantSort.asc ? "↑" : "↓") : "–"}
                                          </span>
                                        </button>
                                      </TableHead>
                                      <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                                        <button
                                          type="button"
                                          className="inline-flex items-center gap-1.5 hover:text-primary"
                                          onClick={() =>
                                            setVariantSort((prev) => ({
                                              key: "spec1",
                                              asc: prev.key === "spec1" ? !prev.asc : true,
                                            }))
                                          }
                                          aria-label={`依規格排序（目前為${
                                            variantSort.key === "spec1" && !variantSort.asc ? "降冪" : "升冪"
                                          }）`}
                                        >
                                          <span>規格</span>
                                          <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                                            {variantSort.key === "spec1" ? (variantSort.asc ? "↑" : "↓") : "–"}
                                          </span>
                                        </button>
                                      </TableHead>
                                      <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                                        <button
                                          type="button"
                                          className="inline-flex items-center gap-1.5 hover:text-primary"
                                          onClick={() =>
                                            setVariantSort((prev) => ({
                                              key: "dimension",
                                              asc: prev.key === "dimension" ? !prev.asc : true,
                                            }))
                                          }
                                          aria-label={`依尺寸排序（目前為${
                                            variantSort.key === "dimension" && !variantSort.asc ? "降冪" : "升冪"
                                          }）`}
                                        >
                                          <span>尺寸</span>
                                          <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                                            {variantSort.key === "dimension" ? (variantSort.asc ? "↑" : "↓") : "–"}
                                          </span>
                                        </button>
                                      </TableHead>
                                      <TableHead className="text-xs font-semibold p-2 cursor-pointer hover:bg-accent/50 select-none">
                                        <button
                                          type="button"
                                          className="inline-flex items-center gap-1.5 hover:text-primary"
                                          onClick={() =>
                                            setVariantSort((prev) => ({
                                              key: "base_price",
                                              asc: prev.key === "base_price" ? !prev.asc : true,
                                            }))
                                          }
                                          aria-label={`依定價排序（目前為${
                                            variantSort.key === "base_price" && !variantSort.asc ? "降冪" : "升冪"
                                          }）`}
                                        >
                                          <span>定價</span>
                                          <span className="inline-flex items-center justify-center h-4 w-4 text-sm leading-none text-muted-foreground">
                                            {variantSort.key === "base_price" ? (variantSort.asc ? "↑" : "↓") : "–"}
                                          </span>
                                        </button>
                                      </TableHead>
                                      <TableHead className="text-xs font-semibold p-2 whitespace-nowrap">介紹表</TableHead>
                                      <TableHead className="text-xs font-semibold p-2 whitespace-nowrap">價目表</TableHead>
                                      <TableHead className="text-xs font-semibold p-2 whitespace-nowrap" title="已有實拍照片（人工標記，盤點缺實拍照的規格）">實拍照</TableHead>
                                      <TableHead className="text-xs font-semibold p-2 min-w-[180px]">通路價格</TableHead>
                                      <TableHead className="text-xs font-semibold p-2 min-w-[120px]">操作</TableHead>
                                    </TableRow>
                                  </TableHeader>
                                  <TableBody>
                                    {variants.length === 0 ? (
                                      <TableRow>
                                        <TableCell colSpan={11} className="h-16 text-center text-sm text-muted-foreground">
                                          尚無規格，請點「新增規格」建立。
                                        </TableCell>
                                      </TableRow>
                                    ) : (
                                      sortVariants(variants).map((v) => {
                                          return (
                                        <TableRow key={v.id} className="border-b border-border last:border-0 hover:bg-muted/30">
                                          <TableCell className="p-2 align-middle">{renderVariantImage(v, series)}</TableCell>
                                          <TableCell className="text-sm p-2">
                                            {v.product_code || "—"}
                                            {renderLegacyBadge(v)}
                                          </TableCell>
                                          <TableCell className="text-sm p-2">{v.wood_type || "—"}</TableCell>
                                          <TableCell className="text-sm p-2">{v.spec1 || "—"}</TableCell>
                                          <TableCell className="text-sm p-2">{formatDim(v)}</TableCell>
                                          <TableCell className="text-sm p-2">{v.base_price != null ? v.base_price.toLocaleString() : "—"}</TableCell>
                                          <TableCell className="p-2">
                                            <div className="flex flex-col items-start gap-1">
                                              {renderFlagCheckbox(v, "show_on_sheet")}
                                              {v.show_on_sheet === true && !v.dimension_drawing_url?.trim() && renderWarnBadge("缺線圖")}
                                            </div>
                                          </TableCell>
                                          <TableCell className="p-2">{renderFlagCheckbox(v, "show_on_price_list")}</TableCell>
                                          <TableCell className="p-2">
                                            <div className="flex flex-col items-start gap-1">
                                              {renderFlagCheckbox(v, "has_photo")}
                                              {v.has_photo !== true && !v.is_custom_order && renderWarnBadge("缺實拍")}
                                            </div>
                                          </TableCell>
                                          <TableCell className="text-xs p-2 text-muted-foreground">
                                            {(() => {
                                              const lines = channelPriceLines(v);
                                              if (lines == null) return "—";
                                              if (!lines.length) return "尚未設定";
                                              return (
                                                <div className="space-y-0.5">
                                                  {lines.map((text) => (
                                                    <div key={text}>{text}</div>
                                                  ))}
                                                </div>
                                              );
                                            })()}
                                          </TableCell>
                                          <TableCell className="p-2">{renderVariantActions(v)}</TableCell>
                                        </TableRow>
                                          );
                                        })
                                    )}
                                  </TableBody>
                                </Table>
                              </div>
                            </div>
                          </div>
                        </TableCell>
                      </TableRow>
                    </Fragment>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      <ViewSeriesDialog open={viewSeries != null} onOpenChange={(open) => !open && setViewSeries(null)} row={viewSeries} variants={viewSeries ? (variantsBySeries[viewSeries.id] ?? []) : []} />
      <EditSeriesDialog open={editSeries != null} onOpenChange={(open) => !open && setEditSeries(null)} row={editSeries} onSuccess={() => { fetchData(); setEditSeries(null); }} />
      <EditSeriesChannelDiscountDialog
        open={editDiscountSeries != null}
        onOpenChange={(open) => !open && setEditDiscountSeries(null)}
        series={editDiscountSeries}
        channels={channels}
        onSuccess={() => {
          setEditDiscountSeries(null);
        }}
      />
      <SeriesOptionsDialog
        open={optionsSeries != null}
        onOpenChange={(open) => !open && setOptionsSeries(null)}
        series={optionsSeries}
      />
      <RadixDialog.Root open={bomSeries != null} onOpenChange={(open) => !open && setBomSeries(null)}>
        <RadixDialog.Portal>
          <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
          <RadixDialog.Content
            className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-4xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-lg focus:outline-none"
            onCloseAutoFocus={(e) => e.preventDefault()}
            aria-describedby="series-bom-desc"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <RadixDialog.Title className="text-base font-semibold text-foreground">用料表</RadixDialog.Title>
                <p id="series-bom-desc" className="mt-1 text-sm text-muted-foreground">
                  系列：{bomSeries?.name || "未命名"}
                </p>
              </div>
              <RadixDialog.Close asChild>
                <button
                  type="button"
                  className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-accent/40 focus:outline-none focus:ring-2 focus:ring-ring"
                  aria-label="關閉"
                >
                  <X className="h-4 w-4 text-muted-foreground" />
                </button>
              </RadixDialog.Close>
            </div>
            {bomSeries && (
              <div className="mt-4">
                <BomEditor
                  seriesId={bomSeries.id}
                  isAdmin={isAdmin}
                  onCountChange={handleBomCountChange}
                />
              </div>
            )}
          </RadixDialog.Content>
        </RadixDialog.Portal>
      </RadixDialog.Root>
      <AddVariantDialog
        open={addVariantSeries != null}
        onOpenChange={(open) => !open && setAddVariantSeries(null)}
        series={addVariantSeries}
        onSuccess={() => {
          fetchData();
          setAddVariantSeries(null);
        }}
      />
      <ViewVariantDialog open={viewVariant != null} onOpenChange={(open) => !open && setViewVariant(null)} row={viewVariant} />
      <EditVariantDialog open={editVariant != null} onOpenChange={(open) => !open && setEditVariant(null)} row={editVariant} onSuccess={() => { fetchData(); setEditVariant(null); }} />

      <ConfirmDialog
        open={deleteConfirmSeries != null}
        onOpenChange={(open) => !open && setDeleteConfirmSeries(null)}
        title="是否確定刪除系列？"
        description={
          deleteConfirmSeries ? (
            <>
              <p className="font-medium text-foreground">系列：「{deleteConfirmSeries.name || "未命名"}」</p>
              {(variantsBySeries[deleteConfirmSeries.id] ?? []).length > 0 && (
                <p className="mt-2 text-muted-foreground">此系列下共有 {(variantsBySeries[deleteConfirmSeries.id] ?? []).length} 筆規格，將一併刪除。</p>
              )}
              <p className="mt-2 text-muted-foreground">此操作無法復原。</p>
            </>
          ) : null
        }
        confirmLabel="確定刪除"
        onConfirm={performDeleteSeries}
        destructive
      />
      <ConfirmDialog
        open={copyConfirmVariant != null}
        onOpenChange={(open) => !open && setCopyConfirmVariant(null)}
        title="是否複製此筆規格？"
        description={
          copyConfirmVariant ? (
            <>
              <p className="font-medium text-foreground">規格：「{copyConfirmVariant.product_code || "未命名"}」</p>
              <p className="mt-2 text-muted-foreground">
                將新增一筆內容相同的規格，產品代碼會自動加上「(複製)」後綴（若已存在則改為「(複製 2)」等），並一併複製已設定的通路售價。不影響原資料。
              </p>
            </>
          ) : null
        }
        confirmLabel="確定複製"
        onConfirm={performCopyVariant}
      />
      <ConfirmDialog
        open={deleteConfirmVariant != null}
        onOpenChange={(open) => !open && setDeleteConfirmVariant(null)}
        title="是否確定刪除規格？"
        description={
          deleteConfirmVariant ? (
            <>
              <p className="font-medium text-foreground">規格：「{deleteConfirmVariant.product_code || "未命名"}」</p>
              <p className="mt-2 text-muted-foreground">此操作無法復原。</p>
            </>
          ) : null
        }
        confirmLabel="確定刪除"
        onConfirm={performDeleteVariant}
        destructive
      />
    </div>
  );
}

export type ProductsTabKey = "series" | "smallwood" | "custom" | "processing" | "swatches";

const PRODUCTS_TABS: { key: ProductsTabKey; label: string }[] = [
  { key: "series", label: "產品系列" },
  { key: "smallwood", label: "小木器" },
  { key: "custom", label: "訂製案例" },
  { key: "processing", label: "加工區" },
  { key: "swatches", label: "材料色樣" },
];

function parseProductsTab(value: string | null): ProductsTabKey {
  return value === "smallwood" || value === "custom" || value === "processing" || value === "swatches"
    ? value
    : "series";
}

/**
 * 產品資料頁：產品系列（原有）、小木器（小木器類別系列獨立分頁）、訂製案例（可發佈官網）、加工區（維修保養，僅內部）。
 * 分頁狀態同步至 ?productsTab=，與 customersTab、procurementTab 慣例一致。
 */
export function ProductsPage({ isAdmin = false }: { isAdmin?: boolean } = {}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab = parseProductsTab(searchParams.get("productsTab"));

  const setTab = useCallback(
    (next: ProductsTabKey) => {
      const nextParams = new URLSearchParams(searchParams.toString());
      nextParams.set("page", "products");
      if (next === "series") nextParams.delete("productsTab");
      else nextParams.set("productsTab", next);
      router.replace(`/?${nextParams.toString()}`);
    },
    [router, searchParams]
  );

  return (
    <div className="flex flex-col gap-5">
      <div
        className="inline-flex self-start rounded-xl border border-border bg-muted/30 p-1 shadow-inner"
        role="tablist"
        aria-label="產品資料分頁"
      >
        {PRODUCTS_TABS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={cn(
              "rounded-lg px-4 py-2 text-sm font-medium transition-colors",
              tab === key
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "series" && <ProductSeriesPanel isAdmin={isAdmin} />}
      {tab === "smallwood" && <ProductSeriesPanel isAdmin={isAdmin} smallWood />}
      {tab === "custom" && <CustomCasesPanel kind="custom" />}
      {tab === "processing" && <CustomCasesPanel kind="processing" />}
      {tab === "swatches" && <MaterialSwatchesPanel isAdmin={isAdmin} />}
    </div>
  );
}
