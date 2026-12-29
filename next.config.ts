import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

// 只在 `next dev` 時生效（讓本機開發可存取 Cloudflare bindings），build/Vercel 上為 no-op
initOpenNextCloudflareForDev();

const nextConfig: NextConfig = {
  async headers() {
    // PDF 內嵌字型約 4MB（壓縮後），下載一次後長期快取；更換字型時請改檔名
    return [
      {
        source: "/fonts/:file*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
  async redirects() {
    return [
      {
        source: "/employee-portal",
        destination: "/employee/dashboard",
        permanent: true,
      },
      {
        source: "/employee-portal/",
        destination: "/employee/dashboard",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
