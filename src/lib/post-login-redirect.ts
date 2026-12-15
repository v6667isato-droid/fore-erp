import { supabase } from "@/lib/supabase";

/**
 * 讀取 user_profiles.role，小寫去空白；無資料時為空字串。
 * user_profiles 以 user_id 對應 auth.users，沒有 id 欄位，不要再用 id 重查。
 */
export async function fetchNormalizedUserProfileRole(userId: string): Promise<string> {
  const { data: profile } = await supabase
    .from("user_profiles")
    .select("role")
    .eq("user_id", userId)
    .maybeSingle();

  return ((profile?.role as string) ?? "").trim().toLowerCase();
}

/**
 * 讀取 role＋extra_pages（staff 的額外 ERP 頁面授權）；查法同 fetchNormalizedUserProfileRole。
 */
export async function fetchUserProfileAccess(
  userId: string
): Promise<{ role: string; extraPages: string[] }> {
  const { data: profile } = await supabase
    .from("user_profiles")
    .select("role, extra_pages")
    .eq("user_id", userId)
    .maybeSingle();

  return {
    role: ((profile?.role as string) ?? "").trim().toLowerCase(),
    extraPages: (profile?.extra_pages as string[] | null) ?? [],
  };
}

export function isAdminOrManagerRole(normalizedRole: string): boolean {
  const r = normalizedRole.trim().toLowerCase();
  return r === "admin" || r === "manager";
}

export function isAdminRole(normalizedRole: string): boolean {
  return normalizedRole.trim().toLowerCase() === "admin";
}

/**
 * 登入後導向：admin / manager → ERP 首頁，其餘（含 staff、空值）→ 員工儀表板。
 */
export async function getPathAfterLogin(userId: string): Promise<string> {
  const raw = await fetchNormalizedUserProfileRole(userId);
  if (isAdminOrManagerRole(raw)) {
    return "/";
  }
  return "/employee/dashboard";
}
