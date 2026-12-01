import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { Actions } from "../../server/src/actions";
import type { ApiResponse } from "./api";
import { api } from "./api";

export const FIELDS = actionFields<typeof Actions>();

export type Card = ApiResponse<typeof api, "listCards">["cards"][number];
export type Offer = ApiResponse<typeof api, "listOffers">["offers"][number];
export type Txn = ApiResponse<typeof api, "listTransactions">["transactions"][number];
export type StatementSummary =
  ApiResponse<typeof api, "listStatements">["statements"][number];
export type StatementDetail = ApiResponse<typeof api, "getStatement">;
export type Summary = ApiResponse<typeof api, "getSummary">;
export type ReceiptResult = ApiResponse<typeof api, "analyzeReceipt">;
export type Recommendation = ApiResponse<typeof api, "recommendCard">;
export type AllOffer =
  ApiResponse<typeof api, "listAllOffers">["offers"][number];
export type OfferMonthTxn = AllOffer["transactions"][number];
export type StatementReminder =
  ApiResponse<typeof api, "getStatementReminders">["reminders"][number];
export type StatementTotalsEntry =
  ApiResponse<typeof api, "listStatements">["statements"][number]["totals"][number];
export type ActualReward =
  ApiResponse<typeof api, "listStatements">["statements"][number]["actualRewards"][number];
export type RewardVerification =
  ApiResponse<typeof api, "listStatements">["statements"][number]["verification"];
export type RewardComparisonEntry = RewardVerification["entries"][number];

/** Reward units the user picks from when entering a statement's
 *  actual rewards — a suggestion list only; any text is accepted so
 *  a bank's own unit name can be typed verbatim. */
export const REWARD_UNITS = [
  "積分",
  "里數",
  "現金回贈",
  "+FUN Dollars",
  "獎賞錢",
  "飛行里數",
] as const;

export function fmtDateZh(dateStr: string): string {
  const [y = "", m = "", d = ""] = dateStr.split("-");
  return `${y} 年 ${Number(m)} 月 ${Number(d)} 日`;
}

export const CATEGORIES = [
  "餐飲",
  "超市及日常購物",
  "網上購物",
  "網上娛樂",
  "時尚服飾",
  "交通",
  "旅遊",
  "海外簽賬",
  "娛樂",
  "醫療",
  "其他",
] as const;

export const PAYMENT_METHODS = [
  { value: "in_store", label: "實體店碌卡" },
  { value: "online", label: "網上付款" },
  { value: "apple_pay", label: "Apple Pay" },
  { value: "overseas", label: "海外實體店" },
  { value: "other", label: "其他" },
] as const;

export const OFFER_METHODS = [
  { value: "any", label: "任何方式" },
  { value: "online", label: "網上付款" },
  { value: "apple_pay", label: "Apple Pay" },
  { value: "in_store", label: "實體店碌卡" },
  { value: "overseas", label: "海外實體店" },
] as const;

export const CURRENCIES = [
  "HKD",
  "JPY",
  "USD",
  "EUR",
  "GBP",
  "TWD",
  "CNY",
  "KRW",
  "SGD",
  "AUD",
  "THB",
];

export const CARD_COLORS = [
  "#0c3b2e",
  "#1e3a5f",
  "#5b2333",
  "#7c2d12",
  "#3b0764",
  "#111827",
  "#065f46",
  "#7f1d1d",
];

export function methodLabel(value: string): string {
  return PAYMENT_METHODS.find((m) => m.value === value)?.label ?? value;
}

export function fmtMoney(amount: number, currency = "HKD"): string {
  const sign = amount < 0 ? "-" : "";
  const abs = Math.abs(amount);
  const formatted = abs.toLocaleString("en-HK", {
    minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return currency === "HKD"
    ? `${sign}$${formatted}`
    : `${sign}${currency} ${formatted}`;
}

export function fmtReward(amount: number, unit: string): string {
  const formatted = Math.abs(amount).toLocaleString("en-HK", {
    minimumFractionDigits: Number.isInteger(Math.abs(amount)) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const sign = amount < 0 ? "-" : "+";
  if (unit === "現金回贈") return `${sign}$${formatted}`;
  return `${sign}${formatted} ${unit}`;
}

export function currentMonth(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function shiftMonth(month: string, delta: number): string {
  const [y = 1970, m = 1] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function monthLabel(month: string): string {
  const [y = "", m = ""] = month.split("-");
  return `${y} 年 ${Number(m)} 月`;
}

/** Months that actually have transactions (newest first), from the
 *  server — the option list for every month filter. Keyed under
 *  ["transactions", …] so the existing transaction invalidations
 *  refresh it too. */
export function useTransactionMonths(): string[] {
  const q = useQuery({
    queryKey: ["transactions", "months"],
    queryFn: () => api.listTransactionMonths({}),
  });
  return q.data?.months ?? [];
}

/**
 * Month filter dropdown shared by the list / summary pages: ""
 * means 全部月份 (no month filtering); otherwise a YYYY-MM month.
 * Options come from the months that actually have transactions.
 */
export function MonthFilter({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (month: string) => void;
}) {
  const months = useTransactionMonths();
  return (
    <div>
      <label className={labelCls} htmlFor={id}>
        月份
      </label>
      <select
        id={id}
        className={inputCls}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">全部月份</option>
        {months.map((m) => (
          <option key={m} value={m}>
            {monthLabel(m)}
          </option>
        ))}
      </select>
    </div>
  );
}

export function todayStr(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export const inputCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)]";
export const labelCls =
  "block text-sm font-medium text-[var(--dim)] mb-1";
export const btnPrimary =
  "rounded-lg bg-[var(--accent)] px-4 py-2 text-base font-bold text-[var(--accent-text)] disabled:opacity-50";
export const btnGhost =
  "rounded-lg border border-[var(--border)] px-3 py-2 text-sm font-medium text-[var(--text)] disabled:opacity-50";
export const btnDanger =
  "rounded-lg border border-[var(--alert)] px-3 py-2 text-sm font-medium text-[var(--alert)] disabled:opacity-50";

/** Ref for a form that opens somewhere other than where its trigger button
 *  sits (e.g. an edit form rendered above a long list). On mount it scrolls
 *  the form into view so pressing 「編輯」 always produces a visible result;
 *  without it the form opens off-screen and the button looks dead. Pair
 *  with a `scroll-mt-*` class so the sticky header does not cover the form. */
export function useRevealOnMount<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);
  return ref;
}
