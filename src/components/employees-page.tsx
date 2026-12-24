"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { getSupabaseSession, isAuthSessionMissingError, supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ClipboardList, Eye, Pencil, Trash2, TrendingUp, X } from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";
import { cn, formatDate } from "@/lib/utils";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { toast } from "sonner";
import {
  annualLeavePartsToDecimal,
  compLeavePartsToTotalHours,
  formatHoursAsDayHour,
  formatSignedDayDecimalAsDayHour,
  hoursToDayHourParts,
  splitRemainingDaysToDayHour,
} from "@/lib/employee-leave-time";
import { seniorityFromHire } from "@/lib/employee-seniority";
import { WORK_ORDER_STAGES } from "@/lib/work-order-stages";
import { NumericInput } from "@/components/ui/numeric-input";
import { LeaveBalanceAdjustBox } from "@/components/leave-balance-adjust-box";
import { SalaryAdjustDialog } from "@/components/salary-adjust-dialog";
import { toNumericText } from "@/lib/numeric-input";

type Role = "admin" | "staff" | null;

interface EmployeeRow {
  id: string;
  name: string;
  /** 英文名（english_name） */
  english_name: string | null;
  email: string | null;
  primary_role: string | null;
  secondary_role: string | null;
  phone: string | null;
  emergency_contact: string | null;
  // UI 上仍叫「到職日」，實際資料庫欄位為 hire_date
  start_date: string | null;
  /** UI 端顯示用（在職 / 離職 / 留停），實際資料庫欄位為 boolean */
  employment_status: string | null;
  monthly_wage: number | null;
  labor_insured_salary: number | null;
  labor_self: number | null;
  labor_employer: number | null;
  pension_employer: number | null;
  health_self: number | null;
  health_employer: number | null;
  /** 健保投保人數（含自己） */
  health_insured_persons: number | null;
  /** 休息日加班「每日」基準金額（資料庫維護或計算欄位 overtime_rate） */
  overtime_rate: number | null;
  /** 特休剩餘天數（annual_leave_remaining） */
  annual_leave_remaining: number | null;
  /** 補休剩餘總時數（comp_leave_remaining，8 小時 = 1 日） */
  comp_leave_remaining: number | null;
  /** 事假請假天數（personal_leave_days） */
  personal_leave_days: number | null;
  /** 病假請假天數（sick_leave_days） */
  sick_leave_days: number | null;
  /** 匯款銀行 */
  remittance_bank: string | null;
  /** 匯款帳號 */
  remittance_account: string | null;
  /** 薪資入帳通知信；空白則用 email */
  payroll_notification_email: string | null;
  /** 持股數（share_count） */
  share_count: number | null;
  /** 留職停薪月份（unpaid_leave_months，YYYY-MM） */
  unpaid_leave_months: string[] | null;
}

const YM_RE = /^(\d{4})-(\d{2})$/;

function parseYearMonth(ym: string): { y: number; m: number } | null {
  const match = YM_RE.exec(ym.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const mo = Number(match[2]);
  if (mo < 1 || mo > 12) return null;
  return { y, m: mo };
}

function formatYearMonthLabel(ym: string): string {
  const parsed = parseYearMonth(ym);
  if (!parsed) return ym;
  return `${parsed.y}年${parsed.m}月`;
}

function sortYearMonths(months: string[]): string[] {
  return [...months].sort((a, b) => a.localeCompare(b));
}

function normalizeUnpaidLeaveMonths(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    const ym = String(item).trim();
    if (parseYearMonth(ym)) out.push(ym);
  }
  return sortYearMonths([...new Set(out)]);
}

// 對應資料庫 employees 表實際欄位
const EMP_SELECT_ADMIN =
  "id, name, english_name, email, primary_role, secondary_role, phone, emergency_contact, hire_date, employment_status, monthly_wage, annual_leave_remaining, comp_leave_remaining, personal_leave_days, sick_leave_days, labor_insurance_bracket, labor_employee_burden, labor_employer_burden, labor_pension_employer, health_employee_burden, health_employer_burden, health_employee_burden_number, overtime_rate, remittance_bank, remittance_account, payroll_notification_email, share_count, unpaid_leave_months";

/** 尚未套用 unpaid_leave_months migration 時退回 */
const EMP_SELECT_ADMIN_NO_UNPAID_LEAVE =
  "id, name, email, primary_role, secondary_role, phone, emergency_contact, hire_date, employment_status, monthly_wage, annual_leave_remaining, comp_leave_remaining, personal_leave_days, sick_leave_days, labor_insurance_bracket, labor_employee_burden, labor_employer_burden, labor_pension_employer, health_employee_burden, health_employer_burden, health_employee_burden_number, overtime_rate, remittance_bank, remittance_account, payroll_notification_email, share_count";

/** 尚未套用 share_count migration 時退回 */
const EMP_SELECT_ADMIN_NO_SHARE =
  "id, name, email, primary_role, secondary_role, phone, emergency_contact, hire_date, employment_status, monthly_wage, annual_leave_remaining, comp_leave_remaining, personal_leave_days, sick_leave_days, labor_insurance_bracket, labor_employee_burden, labor_employer_burden, labor_pension_employer, health_employee_burden, health_employer_burden, health_employee_burden_number, overtime_rate, remittance_bank, remittance_account, payroll_notification_email";

/** 尚未套用 remittance／payroll_notification_email migration 時退回 */
const EMP_SELECT_ADMIN_NO_REMITTANCE =
  "id, name, email, primary_role, secondary_role, phone, emergency_contact, hire_date, employment_status, monthly_wage, annual_leave_remaining, comp_leave_remaining, personal_leave_days, sick_leave_days, labor_insurance_bracket, labor_employee_burden, labor_employer_burden, labor_pension_employer, health_employee_burden, health_employer_burden, health_employee_burden_number, overtime_rate";

function isEmployeesMissingColumnError(message: string): boolean {
  return /could not find|column .* does not exist|schema cache/i.test(message);
}

const EMP_SELECT_STAFF =
  "id, name, english_name, email, primary_role, secondary_role, hire_date, employment_status";

function mapEmployee(r: Record<string, unknown>): EmployeeRow {
  const rawStatus = (r as Record<string, unknown>).employment_status;
  let status: string | null = null;
  if (typeof rawStatus === "boolean") {
    status = rawStatus ? "在職" : "離職";
  } else if (rawStatus != null) {
    status = String(rawStatus);
  }

  return {
    id: String(r.id),
    name: String(r.name ?? ""),
    english_name: r.english_name != null ? String(r.english_name) : null,
    email: r.email != null ? String(r.email) : null,
    primary_role: r.primary_role != null ? String(r.primary_role) : null,
    secondary_role: r.secondary_role != null ? String(r.secondary_role) : null,
    phone: r.phone != null ? String(r.phone) : null,
    emergency_contact:
      r.emergency_contact != null ? String(r.emergency_contact) : null,
    // 資料庫欄位名稱為 hire_date
    start_date: (r as Record<string, unknown>).hire_date != null ? String((r as Record<string, unknown>).hire_date) : null,
    employment_status: status,
    monthly_wage:
      (r as Record<string, unknown>).monthly_wage != null
        ? Number((r as Record<string, unknown>).monthly_wage as number)
        : null,
    labor_insured_salary:
      (r as Record<string, unknown>).labor_insurance_bracket != null
        ? Number((r as Record<string, unknown>).labor_insurance_bracket as number)
        : null,
    labor_self:
      (r as Record<string, unknown>).labor_employee_burden != null
        ? Number((r as Record<string, unknown>).labor_employee_burden as number)
        : null,
    labor_employer:
      (r as Record<string, unknown>).labor_employer_burden != null
        ? Number((r as Record<string, unknown>).labor_employer_burden as number)
        : null,
    pension_employer:
      (r as Record<string, unknown>).labor_pension_employer != null
        ? Number((r as Record<string, unknown>).labor_pension_employer as number)
        : null,
    health_self:
      (r as Record<string, unknown>).health_employee_burden != null
        ? Number((r as Record<string, unknown>).health_employee_burden as number)
        : null,
    health_employer:
      (r as Record<string, unknown>).health_employer_burden != null
        ? Number((r as Record<string, unknown>).health_employer_burden as number)
        : null,
    health_insured_persons:
      (r as Record<string, unknown>).health_employee_burden_number != null
        ? Number((r as Record<string, unknown>).health_employee_burden_number as number)
        : null,
    overtime_rate:
      (r as Record<string, unknown>).overtime_rate != null
        ? Number((r as Record<string, unknown>).overtime_rate as number)
        : null,
    annual_leave_remaining:
      (r as Record<string, unknown>).annual_leave_remaining != null
        ? Number((r as Record<string, unknown>).annual_leave_remaining as number)
        : null,
    comp_leave_remaining:
      (r as Record<string, unknown>).comp_leave_remaining != null
        ? Number((r as Record<string, unknown>).comp_leave_remaining as number)
        : null,
    personal_leave_days:
      (r as Record<string, unknown>).personal_leave_days != null
        ? Number((r as Record<string, unknown>).personal_leave_days as number)
        : null,
    sick_leave_days:
      (r as Record<string, unknown>).sick_leave_days != null
        ? Number((r as Record<string, unknown>).sick_leave_days as number)
        : null,
    remittance_bank:
      (r as Record<string, unknown>).remittance_bank != null
        ? String((r as Record<string, unknown>).remittance_bank)
        : null,
    remittance_account:
      (r as Record<string, unknown>).remittance_account != null
        ? String((r as Record<string, unknown>).remittance_account)
        : null,
    payroll_notification_email:
      (r as Record<string, unknown>).payroll_notification_email != null
        ? String((r as Record<string, unknown>).payroll_notification_email)
        : null,
    share_count:
      (r as Record<string, unknown>).share_count != null
        ? Number((r as Record<string, unknown>).share_count as number)
        : null,
    unpaid_leave_months: normalizeUnpaidLeaveMonths(
      (r as Record<string, unknown>).unpaid_leave_months,
    ),
  };
}

/** 工坊負責項目（employee_duties）：工序站別／產品系列／自訂項目 */
type DutyKind = "stage" | "series" | "custom";

interface EmployeeDuty {
  kind: DutyKind;
  stage: string | null;
  series_id: string | null;
  label: string | null;
}

interface SeriesOption {
  id: string;
  name: string;
}

const EMPTY_DUTIES: EmployeeDuty[] = [];

/** 可指派的工序站別（排除排程／出貨類狀態） */
const DUTY_STAGE_OPTIONS = WORK_ORDER_STAGES.filter(
  (s) => !["待排程", "待出貨", "已出貨", "暫停"].includes(s),
);

function dutyKey(d: EmployeeDuty): string {
  return `${d.kind}|${d.stage ?? ""}|${d.series_id ?? ""}|${d.label ?? ""}`;
}

function dutyText(
  d: EmployeeDuty,
  seriesNameById: Map<string, string>,
): string {
  if (d.kind === "stage") return d.stage ?? "";
  if (d.kind === "series")
    return d.series_id
      ? (seriesNameById.get(d.series_id) ?? "（產品系列）")
      : "";
  return d.label ?? "";
}

function dutyBadgeClassName(kind: DutyKind): string {
  switch (kind) {
    case "stage":
      return "bg-sky-100 text-sky-900 border-sky-200";
    case "series":
      return "bg-amber-100 text-amber-900 border-amber-200";
    default:
      return "bg-muted text-foreground border-border";
  }
}

/** 以「先清後寫」方式儲存某員工的負責項目；回傳錯誤訊息（成功為 null） */
async function saveEmployeeDuties(
  employeeId: string,
  duties: EmployeeDuty[],
): Promise<string | null> {
  const del = await supabase
    .from("employee_duties")
    .delete()
    .eq("employee_id", employeeId);
  if (del.error) return del.error.message;
  if (duties.length === 0) return null;
  const rows = duties.map((d, i) => ({
    employee_id: employeeId,
    kind: d.kind,
    stage: d.kind === "stage" ? d.stage : null,
    series_id: d.kind === "series" ? d.series_id : null,
    label: d.kind === "custom" ? d.label : null,
    sort_order: i,
  }));
  const ins = await supabase.from("employee_duties").insert(rows);
  return ins.error ? ins.error.message : null;
}

function useCurrentUserRole() {
  const [role, setRole] = useState<Role>(null);
  const [name, setName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const {
          data: { session },
          error,
        } = await getSupabaseSession();
        if (!cancelled && error && !isAuthSessionMissingError(error)) {
          console.error("[employees-page] getSession:", error);
        }
        const user = session?.user ?? null;
        // 若尚未登入，暫時以 staff 權限顯示（僅基本欄位）
        if (!user) {
          if (!cancelled) {
            setRole("staff");
            setName(null);
            setLoading(false);
          }
          return;
        }
        // user_profiles 以 user_id 連到 auth.users.id（沒有 id 欄位，不要再用 id 重查）
        const { data: profile, error: pErr } = await supabase
          .from("user_profiles")
          .select("full_name, role")
          .eq("user_id", user.id)
          .single();

        if (!cancelled) {
          if (!pErr && profile) {
            const raw = ((profile.role as string) ?? "").trim().toLowerCase();
            // 只要不是明確標示為 staff，其餘有值的角色一律視為 admin
            const appRole: Role =
              raw === "staff" || raw === ""
                ? "staff"
                : "admin";
            console.log("user_profiles.role =", profile.role, "mapped to", appRole);
            setRole(appRole);
            setName((profile.full_name as string) ?? user.email ?? "User");
          } else {
            setRole("staff");
            setName(user.email ?? "User");
          }
          setLoading(false);
        }
      } catch {
        if (!cancelled) {
          setRole(null);
          setName(null);
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return { role, name, loading };
}

type TabKey = "basic" | "salary" | "remittance";

interface EmployeeFormProps {
  initial: Partial<EmployeeRow>;
  /** 工坊負責項目初始值 */
  initialDuties: EmployeeDuty[];
  seriesOptions: SeriesOption[];
  isAdmin: boolean;
  mode: "create" | "edit";
  // payload 直接對應資料庫欄位（如 hire_date、labor_insurance_bracket...）
  onSubmit: (
    payload: Record<string, unknown>,
    duties: EmployeeDuty[],
  ) => Promise<void>;
  onCancel: () => void;
}

function EmployeeForm({
  initial,
  initialDuties,
  seriesOptions,
  isAdmin,
  mode,
  onSubmit,
  onCancel,
}: EmployeeFormProps) {
  const [tab, setTab] = useState<TabKey>("basic");
  const [values, setValues] = useState<Partial<EmployeeRow>>(initial);
  const [duties, setDuties] = useState<EmployeeDuty[]>(initialDuties);
  const [dutyCustomInput, setDutyCustomInput] = useState("");
  const [annualLeaveDaysInput, setAnnualLeaveDaysInput] = useState("");
  const [annualLeaveHoursInput, setAnnualLeaveHoursInput] = useState("");
  const [compLeaveDaysInput, setCompLeaveDaysInput] = useState("");
  const [compLeaveHoursInput, setCompLeaveHoursInput] = useState("");
  const [unpaidLeaveMonthPicker, setUnpaidLeaveMonthPicker] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const firstRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDuties(initialDuties);
    setDutyCustomInput("");
  }, [initialDuties]);

  useEffect(() => {
    setValues(initial);
    setError(null);
    setTab("basic");
    setUnpaidLeaveMonthPicker("");
    const r = initial.annual_leave_remaining;
    if (r == null || !Number.isFinite(Number(r))) {
      setAnnualLeaveDaysInput("");
      setAnnualLeaveHoursInput("");
    } else {
      // 透支（負值）時日、小時都帶負號，例：−1.5 日 → −1 日 −4 小時；避免開啟編輯後存檔被歸零
      const n = Number(r);
      const sign = n < 0 ? -1 : 1;
      const { days, hours } = splitRemainingDaysToDayHour(Math.abs(n));
      setAnnualLeaveDaysInput(String(sign * days));
      setAnnualLeaveHoursInput(String(sign * hours));
    }
    const cr = initial.comp_leave_remaining;
    if (cr == null || !Number.isFinite(Number(cr))) {
      setCompLeaveDaysInput("");
      setCompLeaveHoursInput("");
    } else {
      // 透支（負值）時日、小時都帶負號，例：−12h → −1 日 −4 小時；避免開啟編輯後存檔被歸零
      const n = Number(cr);
      const sign = n < 0 ? -1 : 1;
      const { days, hours } = hoursToDayHourParts(Math.abs(n));
      setCompLeaveDaysInput(String(sign * days));
      setCompLeaveHoursInput(String(sign * hours));
    }
  }, [initial, mode]);

  useEffect(() => {
    if (firstRef.current) {
      setTimeout(() => firstRef.current?.focus(), 0);
    }
  }, [tab]);

  function setField<K extends keyof EmployeeRow>(key: K, val: EmployeeRow[K]) {
    setValues((prev) => ({ ...prev, [key]: val }));
  }

  const seriesNameById = useMemo(
    () => new Map(seriesOptions.map((s) => [s.id, s.name])),
    [seriesOptions],
  );

  function addDuty(duty: EmployeeDuty) {
    setDuties((prev) => {
      if (prev.some((d) => dutyKey(d) === dutyKey(duty))) return prev;
      return [...prev, duty];
    });
  }

  function removeDuty(key: string) {
    setDuties((prev) => prev.filter((d) => dutyKey(d) !== key));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!values.name?.trim()) {
      setError("請輸入姓名");
      return;
    }
    // 編輯既有員工時餘額唯讀（改用「調整」），只有新增員工時填起始餘額
    if (isAdmin && mode === "create") {
      const alD = annualLeaveDaysInput.trim();
      const alH = annualLeaveHoursInput.trim();
      if (alD !== "" && !Number.isFinite(Number(alD))) {
        setError("特休剩餘「日」請輸入有效數字（可含小數）");
        return;
      }
      if (alH !== "" && !Number.isFinite(Number(alH))) {
        setError("特休剩餘「小時」請輸入有效數字（可含小數）");
        return;
      }
      const clD = compLeaveDaysInput.trim();
      const clH = compLeaveHoursInput.trim();
      if (clD !== "" && !Number.isFinite(Number(clD))) {
        setError("補休剩餘「日」請輸入有效數字（可含小數）");
        return;
      }
      if (clH !== "" && !Number.isFinite(Number(clH))) {
        setError("補休剩餘「小時」請輸入有效數字（可含小數）");
        return;
      }
      const unpaidMonths = values.unpaid_leave_months ?? [];
      const invalidMonth = unpaidMonths.find((ym) => !parseYearMonth(ym));
      if (invalidMonth) {
        setError(`留職停薪月份格式不正確：${invalidMonth}`);
        return;
      }
    }
    setSaving(true);
    try {
      // employment_status 轉成 boolean 存進資料庫（在職=true、離職=false）。
      // 「留停」在 boolean 欄位無法單獨儲存，改寫 false（與離職相同）；若欄位為 NOT NULL，不可寫 null。
      let employmentBool = true;
      if (values.employment_status === "在職") employmentBool = true;
      else if (values.employment_status === "離職") employmentBool = false;
      else if (values.employment_status === "留停") employmentBool = false;
      else employmentBool = true;

      const payload: Record<string, unknown> = {
        name: values.name.trim(),
        english_name: values.english_name?.trim() || null,
        email: values.email?.trim() || null,
        primary_role: values.primary_role?.trim() || null,
        secondary_role: values.secondary_role?.trim() || null,
        phone: values.phone?.trim() || null,
        emergency_contact: values.emergency_contact?.trim() || null,
        hire_date: values.start_date || null,
        employment_status: employmentBool,
      };
      if (isAdmin) {
        // 既有員工的月薪改用「調薪」（留紀錄、依生效月份計薪）；新增員工時填起薪
        if (mode === "create") {
          payload.monthly_wage =
            values.monthly_wage != null ? Number(values.monthly_wage) : null;
        }
        payload.labor_insurance_bracket =
          values.labor_insured_salary != null
            ? Number(values.labor_insured_salary)
            : null;
        payload.labor_employee_burden =
          values.labor_self != null ? Number(values.labor_self) : null;
        payload.labor_employer_burden =
          values.labor_employer != null
            ? Number(values.labor_employer)
            : null;
        payload.labor_pension_employer =
          values.pension_employer != null
            ? Number(values.pension_employer)
            : null;
        payload.health_employee_burden =
          values.health_self != null ? Number(values.health_self) : null;
        payload.health_employer_burden =
          values.health_employer != null
            ? Number(values.health_employer)
            : null;
        payload.health_employee_burden_number =
          values.health_insured_persons != null
            ? Number(values.health_insured_persons)
            : null;
        if (mode === "create") {
          payload.annual_leave_remaining = annualLeavePartsToDecimal(
            annualLeaveDaysInput,
            annualLeaveHoursInput,
          );
          payload.comp_leave_remaining =
            compLeavePartsToTotalHours(
              compLeaveDaysInput,
              compLeaveHoursInput,
            ) ?? 0;
        }
        payload.personal_leave_days =
          values.personal_leave_days != null
            ? Number(values.personal_leave_days)
            : 0;
        payload.sick_leave_days =
          values.sick_leave_days != null ? Number(values.sick_leave_days) : 0;
        payload.remittance_bank = values.remittance_bank?.trim() || null;
        payload.remittance_account = values.remittance_account?.trim() || null;
        payload.payroll_notification_email =
          values.payroll_notification_email?.trim() || null;
        payload.share_count =
          values.share_count != null ? Math.max(0, Number(values.share_count)) : 0;
        payload.unpaid_leave_months = sortYearMonths(
          values.unpaid_leave_months ?? [],
        );
      }
      await onSubmit(payload, duties);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="mt-4 flex flex-1 flex-col overflow-hidden"
    >
      <div className="flex border-b border-border bg-muted/20 px-5">
        <button
          type="button"
          onClick={() => setTab("basic")}
          className={cn(
            "flex items-center gap-2 px-4 py-3 text-sm font-medium transition-colors",
            tab === "basic"
              ? "border-b-2 border-primary bg-card text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          基本資料
        </button>
        {isAdmin && (
          <button
            type="button"
            onClick={() => setTab("salary")}
            className={cn(
              "flex items-center gap-2 px-4 py-3 text-sm font-medium transition-colors",
              tab === "salary"
                ? "border-b-2 border-primary bg-card text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            薪資與保險
          </button>
        )}
        {isAdmin && (
          <button
            type="button"
            onClick={() => setTab("remittance")}
            className={cn(
              "flex items-center gap-2 px-4 py-3 text-sm font-medium transition-colors",
              tab === "remittance"
                ? "border-b-2 border-primary bg-card text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            匯款資訊
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {tab === "basic" && (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="emp-name" className="text-xs text-muted-foreground">
                  姓名 *
                </label>
                <input
                  ref={firstRef}
                  id="emp-name"
                  type="text"
                  value={values.name ?? ""}
                  onChange={(e) => setField("name", e.target.value)}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="emp-english-name"
                  className="text-xs text-muted-foreground"
                >
                  英文名
                </label>
                <input
                  id="emp-english-name"
                  type="text"
                  value={values.english_name ?? ""}
                  onChange={(e) => setField("english_name", e.target.value)}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-email"
                className="text-xs text-muted-foreground"
              >
                信箱
              </label>
              <input
                id="emp-email"
                type="email"
                value={values.email ?? ""}
                onChange={(e) => setField("email", e.target.value)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="emp-primary-role"
                  className="text-xs text-muted-foreground"
                >
                  主要角色
                </label>
                <input
                  id="emp-primary-role"
                  type="text"
                  value={values.primary_role ?? ""}
                  onChange={(e) => setField("primary_role", e.target.value)}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="emp-secondary-role"
                  className="text-xs text-muted-foreground"
                >
                  次要角色
                </label>
                <input
                  id="emp-secondary-role"
                  type="text"
                  value={values.secondary_role ?? ""}
                  onChange={(e) => setField("secondary_role", e.target.value)}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="emp-phone"
                  className="text-xs text-muted-foreground"
                >
                  手機
                </label>
                <input
                  id="emp-phone"
                  type="tel"
                  value={values.phone ?? ""}
                  onChange={(e) => setField("phone", e.target.value)}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="emp-emergency"
                  className="text-xs text-muted-foreground"
                >
                  緊急聯絡人
                </label>
                <input
                  id="emp-emergency"
                  type="text"
                  value={values.emergency_contact ?? ""}
                  onChange={(e) =>
                    setField("emergency_contact", e.target.value)
                  }
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="emp-start"
                  className="text-xs text-muted-foreground"
                >
                  到職日
                </label>
                <input
                  id="emp-start"
                  type="date"
                  value={values.start_date ?? ""}
                  onChange={(e) => setField("start_date", e.target.value)}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="emp-status"
                  className="text-xs text-muted-foreground"
                >
                  在職狀態
                </label>
                <select
                  id="emp-status"
                  value={values.employment_status ?? "在職"}
                  onChange={(e) =>
                    setField("employment_status", e.target.value)
                  }
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                >
                  <option value="在職">在職</option>
                  <option value="離職">離職</option>
                  <option value="留停">留停</option>
                </select>
                <p className="text-[10px] leading-snug text-muted-foreground">
                  「留停」會存成離職（布林 false），因資料庫僅支援在職／離職。
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">
                年資（依到職日計算，並扣除留職停薪月份）
              </span>
              <output className="flex h-9 items-center rounded-lg border border-dashed border-border bg-muted/30 px-3 text-sm tabular-nums text-foreground">
                {seniorityFromHire(
                  values.start_date ?? null,
                  new Date(),
                  values.unpaid_leave_months,
                ).label}
              </output>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">
                工坊負責項目
              </span>
              <p className="text-[10px] leading-snug text-muted-foreground">
                可加入工序站別、產品系列或自訂項目（例：噴漆檢查），儲存時一併更新。
              </p>
              {duties.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {duties.map((d) => (
                    <span
                      key={dutyKey(d)}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs",
                        dutyBadgeClassName(d.kind),
                      )}
                    >
                      {dutyText(d, seriesNameById)}
                      <button
                        type="button"
                        className="inline-flex h-4 w-4 items-center justify-center rounded hover:bg-black/10"
                        aria-label={`移除 ${dutyText(d, seriesNameById)}`}
                        onClick={() => removeDuty(dutyKey(d))}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <select
                  aria-label="加入工序站別"
                  value=""
                  onChange={(e) => {
                    const stage = e.target.value;
                    if (!stage) return;
                    addDuty({ kind: "stage", stage, series_id: null, label: null });
                  }}
                  className="h-9 rounded-lg border border-input bg-background px-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                >
                  <option value="">＋ 工序站別…</option>
                  {DUTY_STAGE_OPTIONS.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="加入產品系列"
                  value=""
                  onChange={(e) => {
                    const seriesId = e.target.value;
                    if (!seriesId) return;
                    addDuty({
                      kind: "series",
                      stage: null,
                      series_id: seriesId,
                      label: null,
                    });
                  }}
                  className="h-9 rounded-lg border border-input bg-background px-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                >
                  <option value="">＋ 產品系列…</option>
                  {seriesOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <div className="flex gap-2">
                  <input
                    type="text"
                    aria-label="自訂項目"
                    placeholder="自訂項目"
                    value={dutyCustomInput}
                    onChange={(e) => setDutyCustomInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter") return;
                      e.preventDefault();
                      const label = dutyCustomInput.trim();
                      if (!label) return;
                      addDuty({
                        kind: "custom",
                        stage: null,
                        series_id: null,
                        label,
                      });
                      setDutyCustomInput("");
                    }}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!dutyCustomInput.trim()}
                    onClick={() => {
                      const label = dutyCustomInput.trim();
                      if (!label) return;
                      addDuty({
                        kind: "custom",
                        stage: null,
                        series_id: null,
                        label,
                      });
                      setDutyCustomInput("");
                    }}
                  >
                    加入
                  </Button>
                </div>
              </div>
            </div>
            {isAdmin && (
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="emp-unpaid-leave-month"
                  className="text-xs text-muted-foreground"
                >
                  留職停薪月份
                </label>
                <p className="text-[10px] leading-snug text-muted-foreground">
                  記錄曾留職停薪之月份，可加入多筆（格式 YYYY-MM）。
                </p>
                {(values.unpaid_leave_months?.length ?? 0) > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {values.unpaid_leave_months!.map((ym) => (
                      <span
                        key={ym}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs tabular-nums"
                      >
                        {formatYearMonthLabel(ym)}
                        <button
                          type="button"
                          className="inline-flex h-4 w-4 items-center justify-center rounded hover:bg-accent/60"
                          aria-label={`移除 ${formatYearMonthLabel(ym)}`}
                          onClick={() =>
                            setField(
                              "unpaid_leave_months",
                              (values.unpaid_leave_months ?? []).filter(
                                (item) => item !== ym,
                              ),
                            )
                          }
                        >
                          <X className="h-3 w-3 text-muted-foreground" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    id="emp-unpaid-leave-month"
                    type="month"
                    value={unpaidLeaveMonthPicker}
                    onChange={(e) => setUnpaidLeaveMonthPicker(e.target.value)}
                    className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!unpaidLeaveMonthPicker}
                    onClick={() => {
                      const ym = unpaidLeaveMonthPicker.trim();
                      if (!parseYearMonth(ym)) {
                        setError("請選擇有效月份");
                        return;
                      }
                      const current = values.unpaid_leave_months ?? [];
                      if (current.includes(ym)) {
                        setError("此月份已加入");
                        return;
                      }
                      setError(null);
                      setField(
                        "unpaid_leave_months",
                        sortYearMonths([...current, ym]),
                      );
                      setUnpaidLeaveMonthPicker("");
                    }}
                  >
                    加入月份
                  </Button>
                </div>
              </div>
            )}
          </>
        )}

        {tab === "salary" && isAdmin && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-monthly"
                className="text-xs text-muted-foreground"
              >
                月薪 (monthly_wage)
              </label>
              {mode === "edit" ? (
                <>
                  <NumericInput
                    id="emp-monthly"
                    value={values.monthly_wage ?? ""}
                    onValueChange={() => {}}
                    readOnly
                    className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  <span className="text-[10px] leading-snug text-muted-foreground">
                    調整月薪請用員工列表的「調薪」按鈕（會留下紀錄、依生效月份計薪並通知員工）。
                  </span>
                </>
              ) : (
                <NumericInput
                  id="emp-monthly"
                  value={values.monthly_wage ?? ""}
                  onValueChange={(v) => setField("monthly_wage", v ?? 0)}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-share-count"
                className="text-xs text-muted-foreground"
              >
                股份 (share_count)
              </label>
              <NumericInput
                id="emp-share-count"
                value={values.share_count ?? ""}
                onValueChange={(v) => setField("share_count", v)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            {mode === "edit" && initial.id ? (
              <LeaveBalanceAdjustBox
                employeeId={String(initial.id)}
                annualDays={
                  initial.annual_leave_remaining != null
                    ? Number(initial.annual_leave_remaining)
                    : null
                }
                compHours={
                  initial.comp_leave_remaining != null
                    ? Number(initial.comp_leave_remaining)
                    : null
                }
              />
            ) : (
              <>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">特休剩餘</span>
              <div className="flex h-9 gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <label
                    htmlFor="emp-special-leave-days"
                    className="shrink-0 text-xs text-muted-foreground"
                  >
                    日
                  </label>
                  <NumericInput
                    id="emp-special-leave-days"
                    value={annualLeaveDaysInput}
                    allowDecimal
                    allowNegative
                    onValueChange={(v) => setAnnualLeaveDaysInput(toNumericText(v))}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <label
                    htmlFor="emp-special-leave-hours"
                    className="shrink-0 text-xs text-muted-foreground"
                  >
                    小時
                  </label>
                  <NumericInput
                    id="emp-special-leave-hours"
                    value={annualLeaveHoursInput}
                    allowDecimal
                    allowNegative
                    onValueChange={(v) => setAnnualLeaveHoursInput(toNumericText(v))}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
              </div>
              <p className="text-[10px] leading-snug text-muted-foreground">
                新進員工的起始特休（例：入職約定）；日、小時皆可輸入小數，儲存時合計為「日 + 小時÷8」。
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">
                補休剩餘（comp_leave_remaining，8 小時 = 1 日）
              </span>
              <div className="flex h-9 gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <label
                    htmlFor="emp-comp-leave-days"
                    className="shrink-0 text-xs text-muted-foreground"
                  >
                    日
                  </label>
                  <NumericInput
                    id="emp-comp-leave-days"
                    value={compLeaveDaysInput}
                    allowDecimal
                    allowNegative
                    onValueChange={(v) => setCompLeaveDaysInput(toNumericText(v))}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <label
                    htmlFor="emp-comp-leave-hours"
                    className="shrink-0 text-xs text-muted-foreground"
                  >
                    小時
                  </label>
                  <NumericInput
                    id="emp-comp-leave-hours"
                    value={compLeaveHoursInput}
                    allowDecimal
                    allowNegative
                    onValueChange={(v) => setCompLeaveHoursInput(toNumericText(v))}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
              </div>
              <p className="text-[10px] leading-snug text-muted-foreground">
                新進員工的起始補休；負數＝透支。儲存時合計為「日×8 + 小時」。
              </p>
            </div>
              </>
            )}
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-personal-leave-days"
                className="text-xs text-muted-foreground"
              >
                事假請假天數（personal_leave_days）
              </label>
              <NumericInput
                id="emp-personal-leave-days"
                step={0.5}
                value={
                  values.personal_leave_days != null
                    ? values.personal_leave_days
                    : ""
                }
                allowDecimal
                onValueChange={(v) => setField("personal_leave_days", v)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-sick-leave-days"
                className="text-xs text-muted-foreground"
              >
                病假請假天數（sick_leave_days）
              </label>
              <NumericInput
                id="emp-sick-leave-days"
                step={0.5}
                value={
                  values.sick_leave_days != null ? values.sick_leave_days : ""
                }
                allowDecimal
                onValueChange={(v) => setField("sick_leave_days", v)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="col-span-2 flex flex-col gap-1.5 rounded-lg border border-dashed border-border bg-muted/25 px-3 py-2.5">
              <span className="text-xs text-muted-foreground">
                休息日加班費基準／日（overtime_rate，由資料庫計算或維護）
              </span>
              <output
                id="emp-overtime-rate-display"
                className="text-sm font-semibold tabular-nums text-foreground"
                aria-live="polite"
              >
                {values.overtime_rate != null &&
                Number.isFinite(values.overtime_rate) ? (
                  `NT$ ${Math.round(values.overtime_rate).toLocaleString("zh-TW")}`
                ) : (
                  <span className="font-normal text-muted-foreground">
                    —（儲存月薪後由資料庫更新，或請於 Supabase 檢查欄位／觸發器）
                  </span>
                )}
              </output>
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-labor-salary"
                className="text-xs text-muted-foreground"
              >
                勞保投保薪資
              </label>
              <NumericInput
                id="emp-labor-salary"
                value={values.labor_insured_salary ?? ""}
                onValueChange={(v) => setField("labor_insured_salary", v ?? 0)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-labor-employer"
                className="text-xs text-muted-foreground"
              >
                勞保雇主負擔
              </label>
              <NumericInput
                id="emp-labor-employer"
                value={values.labor_employer ?? ""}
                onValueChange={(v) => setField("labor_employer", v ?? 0)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-health-employer"
                className="text-xs text-muted-foreground"
              >
                健保雇主負擔
              </label>
              <NumericInput
                id="emp-health-employer"
                value={values.health_employer ?? ""}
                onValueChange={(v) => setField("health_employer", v ?? 0)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-pension"
                className="text-xs text-muted-foreground"
              >
                勞退雇主負擔
              </label>
              <NumericInput
                id="emp-pension"
                value={values.pension_employer ?? ""}
                onValueChange={(v) => setField("pension_employer", v ?? 0)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-labor-self"
                className="text-xs text-muted-foreground"
              >
                勞保自付額
              </label>
              <NumericInput
                id="emp-labor-self"
                value={values.labor_self ?? ""}
                onValueChange={(v) => setField("labor_self", v ?? 0)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-health-self"
                className="text-xs text-muted-foreground"
              >
                健保自付額
              </label>
              <NumericInput
                id="emp-health-self"
                value={values.health_self ?? ""}
                onValueChange={(v) => setField("health_self", v ?? 0)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-health-insured-persons"
                className="text-xs text-muted-foreground"
              >
                健保投保人數（含自己）
              </label>
              <NumericInput
                id="emp-health-insured-persons"
                placeholder="例如：1、2、3…"
                value={
                  values.health_insured_persons != null
                    ? values.health_insured_persons
                    : ""
                }
                onValueChange={(v) => setField("health_insured_persons", v)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>
        )}

        {tab === "remittance" && isAdmin && (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              供薪資發放與匯款參考；薪資入帳後會寄信至「薪資通知信箱」（未填則使用基本資料「信箱」）。
            </p>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-remittance-bank"
                className="text-xs text-muted-foreground"
              >
                匯款銀行
              </label>
              <input
                id="emp-remittance-bank"
                type="text"
                autoComplete="off"
                value={values.remittance_bank ?? ""}
                onChange={(e) => setField("remittance_bank", e.target.value || null)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="例：臺灣銀行"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-remittance-account"
                className="text-xs text-muted-foreground"
              >
                匯款帳號
              </label>
              <input
                id="emp-remittance-account"
                type="text"
                autoComplete="off"
                inputMode="numeric"
                value={values.remittance_account ?? ""}
                onChange={(e) => setField("remittance_account", e.target.value || null)}
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="銀行帳號"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="emp-payroll-notify-email"
                className="text-xs text-muted-foreground"
              >
                薪資通知信箱
              </label>
              <input
                id="emp-payroll-notify-email"
                type="email"
                value={values.payroll_notification_email ?? ""}
                onChange={(e) =>
                  setField("payroll_notification_email", e.target.value || null)
                }
                className="h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="空白則使用「基本資料」信箱"
              />
            </div>
          </div>
        )}

        {error && (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="flex justify-end gap-2 border-t border-border p-5 pt-4">
        <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>
          取消
        </Button>
        <Button type="submit" disabled={saving}>
          {saving ? "儲存中…" : "儲存"}
        </Button>
      </div>
    </form>
  );
}

interface AddEmployeeDialogProps {
  onSuccess: () => void;
  isAdmin: boolean;
  seriesOptions: SeriesOption[];
}

function AddEmployeeDialog({
  onSuccess,
  isAdmin,
  seriesOptions,
}: AddEmployeeDialogProps) {
  const [open, setOpen] = useState(false);

  async function handleSubmit(
    payload: Record<string, unknown>,
    duties: EmployeeDuty[],
  ) {
    const { data: created, error } = await supabase
      .from("employees")
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 動態組裝欄位，欄位集合因環境而異
      .insert(payload as any)
      .select("id")
      .single();
    if (error) {
      toast.error(error.message || "新增員工失敗");
      return;
    }
    const newId = (created as { id?: string } | null)?.id;
    if (newId && duties.length > 0) {
      const dutyErr = await saveEmployeeDuties(newId, duties);
      if (dutyErr) {
        toast.error(`員工已新增，但負責項目儲存失敗：${dutyErr}`);
        setOpen(false);
        onSuccess();
        return;
      }
    }
    toast.success("已新增員工");
    setOpen(false);
    onSuccess();
  }

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className="inline-flex h-9 items-center justify-center gap-2 rounded-md border border-input bg-background px-4 text-sm font-medium shadow-sm hover:bg-accent hover:text-accent-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
        >
          <ClipboardList className="h-4 w-4" />
          新增員工
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-xl border border-border bg-card shadow-lg focus:outline-none flex flex-col"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border p-5 pb-0">
            <div>
              <Dialog.Title className="text-base font-semibold text-foreground">
                新增員工
              </Dialog.Title>
              <p className="mt-1 text-sm text-muted-foreground">
                建立一筆員工資料
              </p>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-accent/40 focus:outline-none focus:ring-2 focus:ring-ring"
                aria-label="關閉"
              >
                <X className="h-4 w-4 text-muted-foreground" />
              </button>
            </Dialog.Close>
          </div>
          <EmployeeForm
            initial={{ employment_status: "在職" }}
            initialDuties={EMPTY_DUTIES}
            seriesOptions={seriesOptions}
            isAdmin={isAdmin}
            mode="create"
            onSubmit={handleSubmit}
            onCancel={() => setOpen(false)}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

interface EditEmployeeDialogProps {
  row: EmployeeRow | null;
  duties: EmployeeDuty[];
  seriesOptions: SeriesOption[];
  isAdmin: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

function EditEmployeeDialog({
  row,
  duties,
  seriesOptions,
  isAdmin,
  onClose,
  onSuccess,
}: EditEmployeeDialogProps) {
  const open = row != null;

  async function handleSubmit(
    payload: Record<string, unknown>,
    nextDuties: EmployeeDuty[],
  ) {
    if (!row) return;
    const { error } = await supabase
      .from("employees")
      .update(payload)
      .eq("id", row.id);
    if (error) {
      toast.error(error.message || "更新員工失敗");
      return;
    }
    const dutyErr = await saveEmployeeDuties(row.id, nextDuties);
    if (dutyErr) {
      toast.error(`員工已更新，但負責項目儲存失敗：${dutyErr}`);
      onSuccess();
      onClose();
      return;
    }
    toast.success("已更新員工");
    onSuccess();
    onClose();
  }

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-xl border border-border bg-card shadow-lg focus:outline-none flex flex-col"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border p-5 pb-0">
            <div>
              <Dialog.Title className="text-base font-semibold text-foreground">
                編輯員工
              </Dialog.Title>
              <p className="mt-1 text-sm text-muted-foreground">
                修改員工資料
              </p>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-accent/40 focus:outline-none focus:ring-2 focus:ring-ring"
                aria-label="關閉"
              >
                <X className="h-4 w-4 text-muted-foreground" />
              </button>
            </Dialog.Close>
          </div>
          {row && (
            <EmployeeForm
              initial={row}
              initialDuties={duties}
              seriesOptions={seriesOptions}
              isAdmin={isAdmin}
              mode="edit"
              onSubmit={handleSubmit}
              onCancel={onClose}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

interface ViewEmployeeDialogProps {
  row: EmployeeRow | null;
  duties: EmployeeDuty[];
  seriesNameById: Map<string, string>;
  isAdmin: boolean;
  onClose: () => void;
}

function ViewEmployeeDialog({
  row,
  duties,
  seriesNameById,
  isAdmin,
  onClose,
}: ViewEmployeeDialogProps) {
  const open = row != null;

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-lg focus:outline-none"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {row && (
            <>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <Dialog.Title className="text-base font-semibold text-foreground">
                    員工總覽 — {row.name || "未命名"}
                  </Dialog.Title>
                  <p className="mt-1 text-sm text-muted-foreground">
                    檢視員工的基本資料與聯絡方式
                  </p>
                </div>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-accent/40 focus:outline-none focus:ring-2 focus:ring-ring"
                    aria-label="關閉"
                  >
                    <X className="h-4 w-4 text-muted-foreground" />
                  </button>
                </Dialog.Close>
              </div>

              <div className="mt-4 space-y-5">
                <section className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    基本資料
                  </h3>
                  <div className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">姓名</span>
                      <span className="font-medium text-foreground">
                        {row.name || "—"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">英文名</span>
                      <span className="text-foreground">
                        {row.english_name ?? "—"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">主要角色</span>
                      <span className="text-foreground">
                        {row.primary_role ?? "—"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">次要角色</span>
                      <span className="text-foreground">
                        {row.secondary_role ?? "—"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">在職狀態</span>
                      <span className="text-foreground">
                        {row.employment_status ?? "—"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">到職日</span>
                      <span className="text-foreground">
                        {row.start_date ? formatDate(row.start_date) : "—"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">年資</span>
                      <span className="text-foreground tabular-nums">
                        {seniorityFromHire(
                          row.start_date,
                          new Date(),
                          row.unpaid_leave_months,
                        ).label}
                      </span>
                    </div>
                    {isAdmin && (
                      <div className="flex justify-between gap-4 sm:col-span-2">
                        <span className="shrink-0 text-muted-foreground">
                          留職停薪月份
                        </span>
                        <span className="text-right text-foreground">
                          {row.unpaid_leave_months?.length
                            ? row.unpaid_leave_months
                                .map(formatYearMonthLabel)
                                .join("、")
                            : "—"}
                        </span>
                      </div>
                    )}
                  </div>
                </section>

                <section className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    工坊負責項目
                  </h3>
                  {duties.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {duties.map((d) => (
                        <span
                          key={dutyKey(d)}
                          className={cn(
                            "inline-flex items-center rounded-md border px-2 py-1 text-xs",
                            dutyBadgeClassName(d.kind),
                          )}
                        >
                          {dutyText(d, seriesNameById)}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      尚未設定，可於「編輯員工」加入。
                    </p>
                  )}
                </section>

                <section className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    聯絡方式
                  </h3>
                  <div className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">信箱</span>
                      <span className="text-foreground break-all">
                        {row.email ?? "—"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">手機</span>
                      <span className="text-foreground">
                        {row.phone ?? "—"}
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-muted-foreground">
                        緊急聯絡人與電話
                      </span>
                      <span className="text-foreground">
                        {row.emergency_contact ?? "—"}
                      </span>
                    </div>
                  </div>
                </section>

                {isAdmin && (
                  <section className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      薪資與保險（僅 Admin 可見）
                    </h3>
                    <div className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">月薪</span>
                        <span className="text-foreground tabular-nums">
                          {row.monthly_wage != null
                            ? row.monthly_wage.toLocaleString()
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">股份</span>
                        <span className="text-foreground tabular-nums">
                          {row.share_count != null
                            ? row.share_count.toLocaleString("zh-TW")
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">特休剩餘</span>
                        <span className="text-foreground tabular-nums">
                          {row.annual_leave_remaining != null
                            ? formatSignedDayDecimalAsDayHour(row.annual_leave_remaining)
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">補休剩餘</span>
                        <span className="text-foreground tabular-nums">
                          {formatHoursAsDayHour(row.comp_leave_remaining)}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          事假請假天數
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.personal_leave_days != null
                            ? `${row.personal_leave_days.toLocaleString("zh-TW", { maximumFractionDigits: 1 })} 天`
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          病假請假天數
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.sick_leave_days != null
                            ? `${row.sick_leave_days.toLocaleString("zh-TW", { maximumFractionDigits: 1 })} 天`
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          休息日加班基準／日 (overtime_rate)
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.overtime_rate != null
                            ? `NT$ ${Math.round(row.overtime_rate).toLocaleString("zh-TW")}`
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          勞保投保薪資
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.labor_insured_salary != null
                            ? row.labor_insured_salary.toLocaleString()
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          勞保雇主負擔
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.labor_employer != null
                            ? row.labor_employer.toLocaleString()
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          健保雇主負擔
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.health_employer != null
                            ? row.health_employer.toLocaleString()
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          勞退雇主負擔
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.pension_employer != null
                            ? row.pension_employer.toLocaleString()
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          勞保自付額
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.labor_self != null
                            ? row.labor_self.toLocaleString()
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          健保自付額
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.health_self != null
                            ? row.health_self.toLocaleString()
                            : "—"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-4">
                        <span className="text-muted-foreground">
                          健保投保人數（含自己）
                        </span>
                        <span className="text-foreground tabular-nums">
                          {row.health_insured_persons != null
                            ? row.health_insured_persons.toLocaleString()
                            : "—"}
                        </span>
                      </div>
                    </div>
                  </section>
                )}
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function EmployeesPage() {
  const { role, name: currentUserName, loading: authLoading } =
    useCurrentUserRole();
  const isAdmin = role === "admin";

  const [rows, setRows] = useState<EmployeeRow[]>([]);
  const [dutiesByEmployee, setDutiesByEmployee] = useState<
    Record<string, EmployeeDuty[]>
  >({});
  const [seriesOptions, setSeriesOptions] = useState<SeriesOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterStatus, setFilterStatus] = useState("");
  const [editRow, setEditRow] = useState<EmployeeRow | null>(null);
  const [viewRow, setViewRow] = useState<EmployeeRow | null>(null);
  const [deleteConfirmRow, setDeleteConfirmRow] = useState<EmployeeRow | null>(null);
  /** 調薪對話框（admin） */
  const [salaryRowId, setSalaryRowId] = useState<string | null>(null);

  async function fetchEmployees(currentRole: Role) {
    if (!currentRole) return;
    setLoading(true);
    let select = currentRole === "admin" ? EMP_SELECT_ADMIN : EMP_SELECT_STAFF;
    // 薪資、匯款、聯絡方式等敏感欄位只能透過 employees_admin()（限 admin）讀取
    let { data, error } =
      currentRole === "admin"
        ? await supabase
            .rpc("employees_admin")
            .select(select)
            .is("deleted_at", null)
            .order("hire_date", { ascending: false })
        : await supabase
            .from("employees")
            .select(select)
            .is("deleted_at", null)
            .order("hire_date", { ascending: false });

    if (
      error &&
      currentRole === "admin" &&
      isEmployeesMissingColumnError(error.message)
    ) {
      select = EMP_SELECT_ADMIN_NO_UNPAID_LEAVE;
      const second = await supabase
        .rpc("employees_admin")
        .select(select)
        .is("deleted_at", null)
        .order("hire_date", { ascending: false });
      data = second.data;
      error = second.error;
    }

    if (
      error &&
      currentRole === "admin" &&
      isEmployeesMissingColumnError(error.message)
    ) {
      select = EMP_SELECT_ADMIN_NO_SHARE;
      const third = await supabase
        .rpc("employees_admin")
        .select(select)
        .is("deleted_at", null)
        .order("hire_date", { ascending: false });
      data = third.data;
      error = third.error;
    }

    if (
      error &&
      currentRole === "admin" &&
      isEmployeesMissingColumnError(error.message)
    ) {
      select = EMP_SELECT_ADMIN_NO_REMITTANCE;
      const fourth = await supabase
        .rpc("employees_admin")
        .select(select)
        .is("deleted_at", null)
        .order("hire_date", { ascending: false });
      data = fourth.data;
      error = fourth.error;
    }

    if (error) {
      console.error("employees fetch error:", error.message, error);
      toast.error(error.message || "員工資料讀取失敗");
      setRows([]);
      setLoading(false);
      return;
    }
    const rowsData = ((data ?? []) as unknown) as Record<string, unknown>[];
    setRows(rowsData.map(mapEmployee));
    setLoading(false);
  }

  async function fetchDuties() {
    const { data, error } = await supabase
      .from("employee_duties")
      .select("employee_id, kind, stage, series_id, label")
      .order("sort_order", { ascending: true });
    if (error) {
      console.error("employee_duties fetch error:", error.message);
      return;
    }
    const map: Record<string, EmployeeDuty[]> = {};
    for (const r of data ?? []) {
      const list = (map[r.employee_id] ??= []);
      list.push({
        kind: r.kind as DutyKind,
        stage: r.stage,
        series_id: r.series_id,
        label: r.label,
      });
    }
    setDutiesByEmployee(map);
  }

  async function fetchSeriesOptions() {
    const { data, error } = await supabase
      .from("product_series")
      .select("id, series_name")
      .is("deleted_at", null)
      .order("series_name");
    if (error) {
      console.error("product_series fetch error:", error.message);
      return;
    }
    setSeriesOptions(
      (data ?? []).map((r) => ({ id: r.id, name: r.series_name })),
    );
  }

  useEffect(() => {
    if (!authLoading && role) {
      fetchEmployees(role);
      fetchDuties();
      fetchSeriesOptions();
    }
  }, [authLoading, role]);

  const seriesNameById = useMemo(
    () => new Map(seriesOptions.map((s) => [s.id, s.name])),
    [seriesOptions],
  );

  function refreshAfterSave() {
    fetchEmployees(role);
    fetchDuties();
  }

  const filtered = useMemo(() => {
    let list = rows;
    if (filterStatus)
      list = list.filter((r) => r.employment_status === filterStatus);
    return list;
  }, [rows, filterStatus]);

  function requestDelete(row: EmployeeRow) {
    setDeleteConfirmRow(row);
  }

  function renderDuties(row: EmployeeRow) {
    const duties = dutiesByEmployee[row.id] ?? [];
    if (duties.length === 0) return null;
    return (
      <div className="flex max-w-[18rem] flex-wrap gap-1">
        {duties.map((d) => (
          <span
            key={dutyKey(d)}
            className={cn(
              "inline-flex whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px]",
              dutyBadgeClassName(d.kind),
            )}
          >
            {dutyText(d, seriesNameById)}
          </span>
        ))}
      </div>
    );
  }

  /** 月薪與假別餘額（admin 才顯示） */
  function adminFigures(row: EmployeeRow): { label: string; value: string }[] {
    const days = (v: number | null) =>
      v != null ? v.toLocaleString("zh-TW", { maximumFractionDigits: 1 }) : "—";
    return [
      { label: "月薪", value: row.monthly_wage != null ? row.monthly_wage.toLocaleString() : "—" },
      {
        label: "特休",
        value: row.annual_leave_remaining != null ? formatSignedDayDecimalAsDayHour(row.annual_leave_remaining) : "—",
      },
      {
        label: "補休",
        value: row.comp_leave_remaining != null ? formatHoursAsDayHour(row.comp_leave_remaining) : "—",
      },
      { label: "事假天數", value: days(row.personal_leave_days) },
      { label: "病假天數", value: days(row.sick_leave_days) },
    ];
  }

  function renderRowActions(row: EmployeeRow) {
    return (
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={() => setViewRow(row)}
          aria-label={`總覽 ${row.name}`}
        >
          <Eye className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={() => setEditRow(row)}
          aria-label={`編輯 ${row.name}`}
        >
          <Pencil className="h-4 w-4" />
        </Button>
        {isAdmin ? (
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            type="button"
            onClick={() => setSalaryRowId(row.id)}
            aria-label={`調薪 ${row.name}`}
            title="調薪"
          >
            <TrendingUp className="h-4 w-4" />
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 text-destructive hover:text-destructive"
          type="button"
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); requestDelete(row); }}
          aria-label={`刪除 ${row.name}`}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
    );
  }

  async function performDelete() {
    if (!deleteConfirmRow) return;
    const row = deleteConfirmRow;
    setDeleteConfirmRow(null);
    const { error } = await supabase
      .from("employees")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", row.id);
    if (error) {
      toast.error(error.message || "刪除失敗");
      return;
    }
    toast.success("已刪除員工");
    fetchEmployees(role);
    setEditRow(null);
    setViewRow(null);
  }

  if (authLoading || loading) {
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
        <div className="rounded-xl border border-border bg-card p-8 text-center text-muted-foreground">
          載入員工資料中…
        </div>
      </div>
    );
  }

  if (!role) {
    return (
      <div className="rounded-xl border border-border bg-card p-8 text-center text-muted-foreground">
        無法取得目前登入者的權限，請重新登入。
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-4 rounded-xl border border-border bg-card px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-4">
          <div
            className="flex h-10 w-10 items-center justify-center rounded-lg bg-secondary"
            aria-hidden
          >
            <ClipboardList className="h-5 w-5 text-primary" />
          </div>
          <div>
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
              員工總數
            </p>
            <p className="text-xl font-semibold text-foreground">
              {rows.length}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              目前登入：{currentUserName ?? "—"}（{role}）
            </p>
          </div>
        </div>
        <AddEmployeeDialog
          onSuccess={refreshAfterSave}
          isAdmin={isAdmin}
          seriesOptions={seriesOptions}
        />
      </div>

      <div className="rounded-xl border border-border bg-card overflow-x-auto">
        <div className="flex flex-wrap items-center gap-3 border-b border-border bg-muted/20 px-4 py-3">
          <span className="text-xs font-medium text-muted-foreground shrink-0">
            篩選
          </span>
          <select
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            className="h-8 min-w-[7rem] rounded-md border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            aria-label="依在職狀態篩選"
          >
            <option value="">在職狀態：全部</option>
            <option value="在職">在職</option>
            <option value="離職">離職</option>
            <option value="留停">留停</option>
          </select>
          {filterStatus && (
            <button
              type="button"
              onClick={() => setFilterStatus("")}
              className="text-xs text-muted-foreground hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring rounded px-2 py-1"
            >
              清除篩選
            </button>
          )}
          <span className="text-xs text-muted-foreground ml-auto">
            共 {filtered.length} 筆{filterStatus ? "（已篩選）" : ""}
          </span>
        </div>

        {/* 手機／平板（lg 以下）：卡片清單 */}
        {filtered.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted-foreground lg:hidden">
            {rows.length === 0
              ? "尚無員工資料，請點「新增員工」建立第一筆。"
              : "無符合篩選條件的員工。"}
          </p>
        ) : (
          <div className="grid grid-cols-1 items-start gap-2 p-3 md:grid-cols-2 lg:hidden">
            {filtered.map((row) => {
              const roles = [row.primary_role, row.secondary_role].filter(Boolean).join("／");
              const contact = [row.phone, row.email].filter(Boolean).join("・");
              return (
                <div key={row.id} className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setViewRow(row)}
                      className="min-w-0 break-words text-left text-sm font-medium text-primary hover:underline focus:outline-none focus:ring-2 focus:ring-ring rounded"
                    >
                      {row.name || "—"}
                      {row.english_name && (
                        <span className="ml-1 text-xs font-normal text-muted-foreground">{row.english_name}</span>
                      )}
                    </button>
                    {row.employment_status ? (
                      <span className="shrink-0 rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground">
                        {row.employment_status}
                      </span>
                    ) : null}
                  </div>
                  {roles ? <p className="text-xs text-muted-foreground">{roles}</p> : null}
                  {renderDuties(row)}
                  <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                    {contact ? <p className="break-all tabular-nums">{contact}</p> : null}
                    <p className="tabular-nums">
                      到職 {row.start_date ? formatDate(row.start_date) : "—"}・年資{" "}
                      {seniorityFromHire(row.start_date, new Date(), row.unpaid_leave_months).label}
                    </p>
                  </div>
                  {isAdmin && (
                    <dl className="grid grid-cols-3 gap-x-3 gap-y-1.5 rounded-md bg-muted/30 px-2.5 py-2 text-xs">
                      {adminFigures(row).map((f) => (
                        <div key={f.label} className="min-w-0">
                          <dt className="text-[11px] text-muted-foreground">{f.label}</dt>
                          <dd className="tabular-nums text-foreground">{f.value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <div className="flex justify-end border-t border-border/60 pt-1.5">{renderRowActions(row)}</div>
                </div>
              );
            })}
          </div>
        )}

        {/* 電腦（lg 以上）：表格 */}
        <div className="hidden lg:block">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent border-b border-border">
                <TableHead className="text-xs font-semibold p-2 align-middle">
                  姓名
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 align-middle">
                  主要角色
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 align-middle">
                  次要角色
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 align-middle min-w-[10rem]">
                  工坊負責項目
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 align-middle">
                  信箱
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 align-middle">
                  手機
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 align-middle">
                  到職日
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 align-middle whitespace-nowrap">
                  年資
                </TableHead>
                <TableHead className="text-xs font-semibold p-2 align-middle">
                  在職狀態
                </TableHead>
                {isAdmin && (
                  <>
                    <TableHead className="text-xs font-semibold p-2 align-middle text-right">
                      月薪
                    </TableHead>
                    <TableHead className="text-xs font-semibold p-2 align-middle text-right whitespace-nowrap">
                      特休
                    </TableHead>
                    <TableHead className="text-xs font-semibold p-2 align-middle text-right whitespace-nowrap">
                      補休
                    </TableHead>
                    <TableHead className="text-xs font-semibold p-2 align-middle text-right whitespace-nowrap">
                      事假天數
                    </TableHead>
                    <TableHead className="text-xs font-semibold p-2 align-middle text-right whitespace-nowrap">
                      病假天數
                    </TableHead>
                  </>
                )}
                <TableHead className="text-xs font-semibold p-2 align-middle min-w-[140px]" aria-label="操作">
                  操作
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={isAdmin ? 15 : 10}
                    className="h-24 text-center text-muted-foreground"
                  >
                    {rows.length === 0
                      ? "尚無員工資料，請點「新增員工」建立第一筆。"
                      : "無符合篩選條件的員工。"}
                  </TableCell>
                </TableRow>
              ) : (
                filtered.map((row) => (
                  <TableRow
                    key={row.id}
                    className="border-b border-border hover:bg-muted/30"
                  >
                    <TableCell className="text-sm font-medium p-2">
                      <button
                        type="button"
                        onClick={() => setViewRow(row)}
                        className="text-left text-primary hover:underline focus:outline-none focus:ring-2 focus:ring-ring rounded"
                      >
                        {row.name || "—"}
                        {row.english_name && (
                          <span className="block text-xs font-normal text-muted-foreground">
                            {row.english_name}
                          </span>
                        )}
                      </button>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground p-2">
                      {row.primary_role ?? "—"}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground p-2">
                      {row.secondary_role ?? "—"}
                    </TableCell>
                    <TableCell className="p-2">
                      {renderDuties(row) ?? <span className="text-sm text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground p-2">
                      {row.email ?? "—"}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground p-2">
                      {row.phone ?? "—"}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground p-2 whitespace-nowrap">
                      {row.start_date ? formatDate(row.start_date) : "—"}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground p-2 whitespace-nowrap tabular-nums">
                      {seniorityFromHire(
                        row.start_date,
                        new Date(),
                        row.unpaid_leave_months,
                      ).label}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground p-2">
                      {row.employment_status ?? "—"}
                    </TableCell>
                    {isAdmin &&
                      adminFigures(row).map((f, i) => (
                        <TableCell
                          key={f.label}
                          className={cn(
                            "text-sm text-right p-2 tabular-nums whitespace-nowrap",
                            i > 0 && "text-muted-foreground",
                          )}
                        >
                          {f.value}
                        </TableCell>
                      ))}
                    <TableCell className="p-2">{renderRowActions(row)}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      <EditEmployeeDialog
        row={editRow}
        duties={
          editRow ? (dutiesByEmployee[editRow.id] ?? EMPTY_DUTIES) : EMPTY_DUTIES
        }
        seriesOptions={seriesOptions}
        isAdmin={isAdmin}
        onClose={() => setEditRow(null)}
        onSuccess={refreshAfterSave}
      />
      <ViewEmployeeDialog
        row={viewRow}
        duties={
          viewRow ? (dutiesByEmployee[viewRow.id] ?? EMPTY_DUTIES) : EMPTY_DUTIES
        }
        seriesNameById={seriesNameById}
        isAdmin={isAdmin}
        onClose={() => setViewRow(null)}
      />

      <ConfirmDialog
        open={deleteConfirmRow != null}
        onOpenChange={(open) => !open && setDeleteConfirmRow(null)}
        title="是否確定刪除員工？"
        description={
          deleteConfirmRow ? (
            <>
              <p className="font-medium text-foreground">員工：「{deleteConfirmRow.name || "未命名"}」</p>
              <p className="mt-2 text-muted-foreground">此操作無法復原。</p>
            </>
          ) : null
        }
        confirmLabel="確定刪除"
        onConfirm={performDelete}
        destructive
      />

      {(() => {
        const salaryRow = salaryRowId ? rows.find((r) => r.id === salaryRowId) : undefined;
        if (!isAdmin || !salaryRow) return null;
        return (
          <SalaryAdjustDialog
            key={salaryRow.id}
            target={{
              id: salaryRow.id,
              name: salaryRow.name,
              monthlyWage: salaryRow.monthly_wage,
              laborInsuranceBracket: salaryRow.labor_insured_salary,
              laborEmployeeBurden: salaryRow.labor_self,
              healthEmployeeBurden: salaryRow.health_self,
            }}
            onClose={() => setSalaryRowId(null)}
            onChanged={() => fetchEmployees(role)}
          />
        );
      })()}
    </div>
  );
}

