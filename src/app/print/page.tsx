"use client";

import Link from "next/link";

export default function PrintIndexPage() {
  return (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center p-6 text-center">
      <h1 className="text-xl font-semibold text-foreground mb-2">列印頁面</h1>
      <p className="text-muted-foreground mb-6 max-w-sm">
        訂單與報價單請到「訂單管理」的列表，點選該筆訂單的下載按鈕，會直接產生 PDF。
      </p>
      <Link
        href="/print/shipping-marks"
        className="mb-3 inline-flex text-sm font-medium text-primary hover:underline"
      >
        物流警示標（小心輕放／易碎品／此處朝上・約半張 A4）
      </Link>
      <Link
        href="/print/chair-production"
        className="mb-3 inline-flex text-sm font-medium text-primary hover:underline"
      >
        椅子工單（CH03／CH03A・未出貨・A4 直式）
      </Link>
      <Link
        href="/print/price-list"
        className="mb-4 inline-flex text-sm font-medium text-primary hover:underline"
      >
        產品價目表（建議售價・可選類別・含圖列印）
      </Link>
      <Link
        href="/"
        className="text-sm font-medium text-primary hover:underline"
      >
        ← 返回首頁
      </Link>
    </div>
  );
}
