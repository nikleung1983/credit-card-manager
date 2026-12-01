// Actions for the credit-card manager.
//
// Data flow:
//   cards / offers   — user-owned rows; offers also arrive from the
//                      research agent task via saveResearchedOffers.
//   transactions     — the spending ledger. A deterministic reward engine
//                      (recomputeCardRewards) re-scores a card's rows
//                      whenever its offers or transactions change.
//   receipts         — analyzeReceipt OCRs the image with ctx.inference,
//                      then maps whatever card digits the receipt prints
//                      (first-6, last-4, or both) to a stored card:
//                      physical numbers score on both digit groups,
//                      Apple Pay device numbers on the last 4 only
//                      (their leading digits differ from the card's BIN).
//                      Exactly one matching card → trusted outright;
//                      zero or 2+ matches → matchedCardId stays null and
//                      the UI asks the user.
//   statements       — uploadStatement extracts lines (pdftotext via the
//                      privileged handler for PDFs, vision OCR for images)
//                      and auto-matches them against recorded transactions.
//                      A PDF with no usable text layer (a scanned
//                      statement) is rendered page-by-page to images via
//                      the privileged pdftoppm handler and read with the
//                      same vision OCR as photographed pages. The PDF
//                      bytes reach the privileged handlers in ~1.2 MB
//                      base64 chunks (chunkPdfBase64): a single-piece
//                      multi-MB request frame gets dropped by the
//                      privileged channel in production. The parse
//                      pipeline itself is shared with reparseStatement,
//                      which re-runs it over a saved failed statement.

import {
defineAction,
InferenceSchemaError,
z,
type ActionsModule,
type Ctx,
} from "@hatch/space-sdk";
import { Contracts } from "@space/privileged";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

/* ------------------------------ shared bits ------------------------------ */

const dateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式須為 YYYY-MM-DD");
const monthStr = z.string().regex(/^\d{4}-\d{2}$/, "月份格式須為 YYYY-MM");
const last4 = z
  .string()
  .regex(/^\d{4}$/, "請輸入卡號最後 4 位數字");
const first6 = z
  .string()
  .regex(/^\d{6}$/, "請輸入卡號頭 6 位數字");

/** One Apple Pay device account number: each device a card is added to
 *  gets its own number, so a card can carry several of these. Its first6
 *  is always null — an Apple Pay device number's leading digits are
 *  assigned by Apple and differ from the physical card's BIN, so
 *  receipt matching for device numbers uses the last 4 digits only. */
const deviceNumber = z.object({
  last4,
  first6: first6.nullable().default(null),
  /** Which device this number belongs to, e.g. "iPhone 13 mini". */
  label: z.string().trim().max(60).default(""),
});
type DeviceNumber = z.infer<typeof deviceNumber>;

/** Card network from the first digits of the card number (BIN/IIN):
 *  4 = Visa, 51–55 / 2221–2720 = Mastercard, 34/37 = American Express,
 *  62 = UnionPay, 35 = JCB, 300–305 / 36 / 38 = Diners Club.
 *  Returns "" when the prefix is not recognised. */
function detectNetwork(first6: string | null | undefined): string {
  if (!first6) return "";
  const two = Number(first6.slice(0, 2));
  const three = Number(first6.slice(0, 3));
  const four = Number(first6.slice(0, 4));
  if (first6.startsWith("4")) return "Visa";
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720))
    return "Mastercard";
  if (two === 34 || two === 37) return "American Express";
  if (first6.startsWith("62")) return "UnionPay 銀聯";
  if (first6.startsWith("35")) return "JCB";
  if ((three >= 300 && three <= 305) || two === 36 || two === 38)
    return "Diners Club";
  return "";
}

/** Apple Pay device account numbers have their own leading digits
 *  (assigned by Apple, not the physical card's BIN), so a device
 *  number's first6 is meaningless for matching and is always stored
 *  null — device numbers are matched on their last 4 digits only. */
function normalizeDevices(devices: DeviceNumber[]): DeviceNumber[] {
  return devices.map((d) => ({ ...d, first6: null }));
}

function parseDeviceNumbers(s: string): DeviceNumber[] {
  try {
    const v: unknown = JSON.parse(s);
    if (!Array.isArray(v)) return [];
    return v.flatMap((x) => {
      const r = deviceNumber.safeParse(x);
      return r.success ? [r.data] : [];
    });
  } catch {
    return [];
  }
}

const paymentMethodEnum = z.enum([
  "online",
  "apple_pay",
  "in_store",
  "overseas",
  "other",
]);
const offerMethodEnum = z.enum([
  "any",
  "online",
  "apple_pay",
  "in_store",
  "overseas",
]);

/** Attribution + split fields shared by create/update transaction.
 *  owner is free text (自己 / Joe / 屋企 / anything the user types);
 *  splitWith + splitPercent say the partner covers that percentage. */
const ownerSplitFields = {
  owner: z.string().trim().max(60).default("自己"),
  splitWith: z.string().trim().max(60).nullable().optional(),
  splitPercent: z.number().min(0).max(100).nullable().optional(),
};

function normalizeSplit(args: {
  owner: string;
  splitWith?: string | null;
  splitPercent?: number | null;
}): { owner: string; splitWith: string | null; splitPercent: number | null } {
  const splitWith = args.splitWith?.trim() ? args.splitWith.trim() : null;
  return {
    owner: args.owner.trim() || "自己",
    splitWith,
    splitPercent: splitWith ? (args.splitPercent ?? null) : null,
  };
}

/** Foreign-currency fields shared by create/update transaction: the
 *  original amount + currency of a foreign purchase, kept alongside
 *  the recorded (charged / statement) amount. The pair only counts
 *  when BOTH are present — a lone amount or a lone currency is
 *  dropped rather than stored half-empty. Currency codes are stored
 *  upper-case. */
const foreignFields = {
  foreignAmount: z.number().min(-10_000_000).max(10_000_000).nullable().optional(),
  foreignCurrency: z.string().trim().max(8).nullable().optional(),
};

function normalizeForeign(args: {
  foreignAmount?: number | null;
  foreignCurrency?: string | null;
}): { foreignAmount: number | null; foreignCurrency: string | null } {
  const cur = args.foreignCurrency?.trim()
    ? args.foreignCurrency.trim().toUpperCase()
    : null;
  if (cur == null || args.foreignAmount == null) {
    return { foreignAmount: null, foreignCurrency: null };
  }
  return { foreignAmount: args.foreignAmount, foreignCurrency: cur };
}

const offerInput = z.object({
  title: z.string().trim().min(1, "請輸入優惠名稱").max(200),
  description: z.string().max(2000).default(""),
  ratePercent: z.number().min(0).max(100).nullable().optional(),
  pointsPerUnit: z.number().min(0).max(1000).nullable().optional(),
  rewardUnit: z.string().trim().min(1).max(40).default("現金回贈"),
  paymentMethods: z.array(offerMethodEnum).max(5).default(["any"]),
  merchantKeywords: z
    .array(z.string().trim().min(1).max(60))
    .max(20)
    .default([]),
  categories: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  minMonthlySpend: z.number().min(0).max(100_000_000).nullable().optional(),
  monthlyCap: z.number().min(0).max(100_000_000).nullable().optional(),
  /** Shared pool: offers on the same card with the same poolKey share
   *  one monthly gate (poolMinSpend) and one monthly total cap
   *  (poolMonthlyCap), on top of each offer's own monthlyCap. */
  poolKey: z.string().trim().max(60).nullable().optional(),
  poolMinSpend: z.number().min(0).max(100_000_000).nullable().optional(),
  poolMonthlyCap: z.number().min(0).max(100_000_000).nullable().optional(),
  requiresRegistration: z.boolean().default(false),
  validFrom: dateStr.nullable().optional(),
  validTo: dateStr.nullable().optional(),
  sourceUrl: z.string().url().max(1000).nullable().optional(),
  sourceName: z.string().max(200).nullable().optional(),
});

const offerOut = z.object({
  id: z.number(),
  cardId: z.number(),
  title: z.string(),
  description: z.string(),
  ratePercent: z.number().nullable(),
  pointsPerUnit: z.number().nullable(),
  rewardUnit: z.string(),
  paymentMethods: z.array(z.string()),
  merchantKeywords: z.array(z.string()),
  categories: z.array(z.string()),
  minMonthlySpend: z.number().nullable(),
  monthlyCap: z.number().nullable(),
  poolKey: z.string().nullable(),
  poolMinSpend: z.number().nullable(),
  poolMonthlyCap: z.number().nullable(),
  requiresRegistration: z.boolean(),
  registered: z.boolean(),
  registrationRef: z.string().nullable(),
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  sourceName: z.string().nullable(),
  origin: z.string(),
});

type OfferRow = typeof schema.offers.$inferSelect;
type TxnRow = typeof schema.transactions.$inferSelect;
type CardRow = typeof schema.cards.$inferSelect;

function parseArr(s: string): string[] {
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toOfferOut(o: OfferRow): z.infer<typeof offerOut> {
  return {
    id: o.id,
    cardId: o.cardId,
    title: o.title,
    description: o.description,
    ratePercent: o.ratePercent,
    pointsPerUnit: o.pointsPerUnit,
    rewardUnit: o.rewardUnit,
    paymentMethods: parseArr(o.paymentMethods),
    merchantKeywords: parseArr(o.merchantKeywords),
    categories: parseArr(o.categories),
    minMonthlySpend: o.minMonthlySpend,
    monthlyCap: o.monthlyCap,
    poolKey: o.poolKey,
    poolMinSpend: o.poolMinSpend,
    poolMonthlyCap: o.poolMonthlyCap,
    requiresRegistration: o.requiresRegistration,
    registered: o.registered,
    registrationRef: o.registrationRef,
    validFrom: o.validFrom,
    validTo: o.validTo,
    sourceUrl: o.sourceUrl,
    sourceName: o.sourceName,
    origin: o.origin,
  };
}

/** One transaction related to an offer in the queried month: it sits on
 *  the offer's card and matches the offer's conditions (payment method /
 *  merchant keywords / category / validity). `status` says whether this
 *  offer actually paid for it, another offer on the card won it, or no
 *  offer paid (e.g. blocked by registration or the monthly gate). */
const offerMonthTxn = z.object({
  transactionId: z.number(),
  date: z.string(),
  merchant: z.string(),
  amount: z.number(),
  currency: z.string(),
  paymentMethod: z.string(),
  category: z.string(),
  status: z.enum(["earned", "other_offer", "no_reward"]),
  matchedOfferTitle: z.string().nullable(),
  rewardAmount: z.number().nullable(),
  rewardUnit: z.string().nullable(),
  rewardValueHkd: z.number().nullable(),
  rewardNote: z.string().nullable(),
});

const allOfferOut = offerOut.extend({
  cardName: z.string(),
  cardColor: z.string(),
  /** This month's transactions on the card matching this offer's
   *  conditions, newest first. */
  transactions: z.array(offerMonthTxn),
  relatedCount: z.number(),
  /** Sum of the related transactions' HKD amounts. */
  relatedSpendHkd: z.number(),
  /** Reward actually earned from this offer this month, in the offer's
   *  reward unit (sum of the stored per-transaction rewards). */
  earnedRewardAmount: z.number(),
  /** The same, converted to one HKD-equivalent figure. */
  earnedRewardValueHkd: z.number(),
  /** Effective monthly minimum-spend gate (the shared pool gate when
   *  the offer is pooled), null when the offer has no gate. */
  gateThresholdHkd: z.number().nullable(),
  /** The card's total HKD spend this month — what the gate is judged
   *  on. */
  gateProgressHkd: z.number(),
  gateMet: z.boolean().nullable(),
  /** Reward from this offer's shared pool already used this month, in
   *  the pool's reward unit; null when the offer is not pooled or the
   *  pool has no shared cap. */
  poolCapUsed: z.number().nullable(),
});

const listAllOffersResponse = z.object({
  month: z.string(),
  offers: z.array(allOfferOut),
});

const cardOut = z.object({
  id: z.number(),
  name: z.string(),
  bank: z.string(),
  network: z.string(),
  last4: z.string(),
  first6: z.string().nullable(),
  applePayNumbers: z.array(deviceNumber),
  /** Day of month the statement is issued (1–31), learned from
   *  uploaded statements; null = not recorded yet. */
  statementDayOfMonth: z.number().nullable(),
  color: z.string(),
  note: z.string(),
  researchStatus: z.string(),
  researchedAt: z.string().nullable(),
  offerCount: z.number(),
  unregisteredCount: z.number(),
});

function toCardOut(
  c: CardRow,
  offerCount: number,
  unregisteredCount: number,
): z.infer<typeof cardOut> {
  return {
    id: c.id,
    name: c.name,
    bank: c.bank,
    network: detectNetwork(c.first6) || c.network,
    last4: c.last4,
    first6: c.first6,
    applePayNumbers: parseDeviceNumbers(c.applePayNumbers).map((d) => ({
      ...d,
      first6: null,
    })),
    statementDayOfMonth: c.statementDayOfMonth ?? null,
    color: c.color,
    note: c.note,
    researchStatus: c.researchStatus,
    researchedAt: c.researchedAt ? c.researchedAt.toISOString() : null,
    offerCount,
    unregisteredCount,
  };
}

const txnOut = z.object({
  id: z.number(),
  cardId: z.number().nullable(),
  cardName: z.string().nullable(),
  date: z.string(),
  merchant: z.string(),
  amount: z.number(),
  currency: z.string(),
  /** Original foreign-currency amount + currency when the purchase
   *  was made in a foreign currency (e.g. JPY 12,800 billed in HKD);
   *  both null for a plain domestic transaction. */
  foreignAmount: z.number().nullable(),
  foreignCurrency: z.string().nullable(),
  paymentMethod: z.string(),
  category: z.string(),
  /** Whose spending this is (free text, e.g. 自己 / Joe / 屋企). */
  owner: z.string(),
  splitWith: z.string().nullable(),
  /** Partner's percentage share when split; null when not split. */
  splitPercent: z.number().nullable(),
  /** Amount attributed to the owner after the split. */
  ownerShareAmount: z.number(),
  /** Amount attributed to the split partner (0 when not split). */
  splitShareAmount: z.number(),
  /** Whether the money has been claimed back: "unclaimed" | "claimed". */
  claimStatus: z.string(),
  /** ISO timestamp when it was marked claimed; null while unclaimed. */
  claimedAt: z.string().nullable(),
  note: z.string(),
  receiptBlobKey: z.string().nullable(),
  receiptUrl: z.string().nullable(),
  matchedOfferId: z.number().nullable(),
  matchedOfferTitle: z.string().nullable(),
  rewardAmount: z.number().nullable(),
  rewardUnit: z.string().nullable(),
  /** HKD-equivalent value of the reward (miles at HK$0.10 each). */
  rewardValueHkd: z.number().nullable(),
  rewardNote: z.string().nullable(),
  source: z.string(),
  /** The uploaded statement this transaction is reconciled against
   *  (transactions.statement_id), with a display label for it. Null
   *  when the transaction is not on any statement. */
  statementId: z.number().nullable(),
  statementLabel: z.string().nullable(),
});

const okResponse = z.object({ ok: z.boolean() });
type OkResponse = z.infer<typeof okResponse>;

/* ---------------------------- reward engine ------------------------------ */

function offerMatches(
  offer: OfferRow,
  txn: Pick<TxnRow, "date" | "merchant" | "paymentMethod" | "category">,
): boolean {
  if (offer.validFrom && txn.date < offer.validFrom) return false;
  if (offer.validTo && txn.date > offer.validTo) return false;
  const methods = parseArr(offer.paymentMethods);
  if (
    methods.length > 0 &&
    !methods.includes("any") &&
    !methods.includes(txn.paymentMethod)
  ) {
    return false;
  }
  const kws = parseArr(offer.merchantKeywords);
  if (
    kws.length > 0 &&
    !kws.some((k) => txn.merchant.toLowerCase().includes(k.toLowerCase()))
  ) {
    return false;
  }
  const cats = parseArr(offer.categories);
  if (cats.length > 0 && !cats.includes(txn.category)) return false;
  return true;
}

function rawReward(offer: OfferRow, amount: number): number {
  if (offer.ratePercent != null) return (amount * offer.ratePercent) / 100;
  if (offer.pointsPerUnit != null) return amount * offer.pointsPerUnit;
  return 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/* --------------------- statement-cycle reminders ---------------------- */

/** Today as YYYY-MM-DD in the user's timezone (Asia/Hong_Kong). */
function hkTodayStr(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hong_Kong",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function datePartsOf(s: string): { y: number; m: number; d: number } {
  const [y = 1970, m = 1, d = 1] = s.split("-").map(Number);
  return { y, m, d };
}

function daysInMonthOf(y: number, m: number): number {
  return new Date(y, m, 0).getDate();
}

function makeDateStr(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** The date `day` falls on in month (y, m), clamped to the month's
 *  last day (31 → Feb 28/29, Apr 30, …). */
function clampedMonthlyDate(y: number, m: number, day: number): string {
  return makeDateStr(y, m, Math.min(day, daysInMonthOf(y, m)));
}

function addDaysToDateStr(dateStr: string, n: number): string {
  const { y, m, d } = datePartsOf(dateStr);
  const dt = new Date(y, m - 1, d + n);
  return makeDateStr(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
}

function diffDays(fromStr: string, toStr: string): number {
  const a = datePartsOf(fromStr);
  const b = datePartsOf(toStr);
  const ms =
    new Date(b.y, b.m - 1, b.d).getTime() -
    new Date(a.y, a.m - 1, a.d).getTime();
  return Math.round(ms / 86_400_000);
}

/** First monthly occurrence of `day` strictly after `afterStr`. */
function nextMonthlyDateAfter(afterStr: string, day: number): string {
  const { y, m } = datePartsOf(afterStr);
  const cand = clampedMonthlyDate(y, m, day);
  if (cand > afterStr) return cand;
  const nm = m === 12 ? 1 : m + 1;
  const ny = m === 12 ? y + 1 : y;
  return clampedMonthlyDate(ny, nm, day);
}

type StatementReminderStatus =
  | "unknown"
  | "upcoming"
  | "due_soon"
  | "due"
  | "overdue"
  | "checked";

type StatementReminder = {
  cardId: number;
  cardName: string;
  statementDayOfMonth: number | null;
  latestStatementDate: string | null;
  nextStatementDate: string | null;
  checkDate: string | null;
  status: StatementReminderStatus;
  daysUntilCheck: number | null;
  daysOverdue: number | null;
};

type StatementRow = typeof schema.statements.$inferSelect;

function computeStatementReminder(
  card: CardRow,
  stmts: StatementRow[],
  today: string,
): StatementReminder {
  const dated = stmts
    .filter((s) => s.cardId === card.id && s.statementDate)
    .map((s) => s.statementDate as string)
    .sort();
  const latest = dated.length > 0 ? dated[dated.length - 1]! : null;
  // The latest uploaded statement's date is the freshest evidence of
  // the card's statement day, so it wins over the stored day (which
  // may have been recorded from an older statement or typed in by
  // hand before any statement existed). The stored day is only the
  // fallback for cards with no dated statement yet.
  const day = latest
    ? datePartsOf(latest).d
    : card.statementDayOfMonth;
  const base: StatementReminder = {
    cardId: card.id,
    cardName: card.name,
    statementDayOfMonth: day,
    latestStatementDate: latest,
    nextStatementDate: null,
    checkDate: null,
    status: "unknown",
    daysUntilCheck: null,
    daysOverdue: null,
  };
  if (day == null) return base;
  let nextStmt: string;
  if (latest) {
    nextStmt = nextMonthlyDateAfter(latest, day);
  } else {
    const { y, m } = datePartsOf(today);
    const thisMonth = clampedMonthlyDate(y, m, day);
    nextStmt =
      addDaysToDateStr(thisMonth, 2) >= today
        ? thisMonth
        : nextMonthlyDateAfter(today, day);
  }
  const checkDate = addDaysToDateStr(nextStmt, 2);
  const dismissed = card.statementReminderDismissedFor === nextStmt;
  let status: StatementReminderStatus;
  if (dismissed) status = "checked";
  else if (today < nextStmt) status = "upcoming";
  else if (today < checkDate) status = "due_soon";
  else if (today === checkDate) status = "due";
  else status = "overdue";
  return {
    ...base,
    nextStatementDate: nextStmt,
    checkDate,
    status,
    daysUntilCheck: diffDays(today, checkDate),
    daysOverdue:
      status === "overdue" ? diffDays(checkDate, today) : null,
  };
}

/**
 * Re-derive a card's stored statement day-of-month from the LATEST
 * dated statement linked to that card, so the day always follows the
 * most recent statement the user uploaded (自動跟最近一份月結單更新).
 * Leaves the stored day untouched when the card has no dated
 * statement (a hand-set day survives). Returns the resulting day.
 */
async function syncCardStatementDay(
  ctx: Ctx,
  cardId: number,
): Promise<number | null> {
  const db = ctx.db<typeof schema>();
  const stmts = await db
    .select()
    .from(schema.statements)
    .where(eq(schema.statements.cardId, cardId));
  const dated = stmts
    .map((s) => s.statementDate)
    .filter((d): d is string => !!d)
    .sort();
  const latest = dated.length > 0 ? dated[dated.length - 1]! : null;
  if (!latest) {
    const [card] = await db
      .select()
      .from(schema.cards)
      .where(eq(schema.cards.id, cardId));
    return card?.statementDayOfMonth ?? null;
  }
  const day = datePartsOf(latest).d;
  await db
    .update(schema.cards)
    .set({ statementDayOfMonth: day })
    .where(eq(schema.cards.id, cardId));
  return day;
}

const statementReminderOut = z.object({
  cardId: z.number(),
  cardName: z.string(),
  statementDayOfMonth: z.number().nullable(),
  latestStatementDate: z.string().nullable(),
  nextStatementDate: z.string().nullable(),
  checkDate: z.string().nullable(),
  status: z.enum([
    "unknown",
    "upcoming",
    "due_soon",
    "due",
    "overdue",
    "checked",
  ]),
  daysUntilCheck: z.number().nullable(),
  daysOverdue: z.number().nullable(),
});

/** One actual-reward figure as printed on a statement: how much of
 *  one reward unit the bank says it credited for the period, e.g.
 *  { unit: "積分", amount: 12500 }. Used both as the upload /
 *  correction input and as the stored shape on the statement row. */
const actualRewardEntry = z.object({
  unit: z.string().trim().min(1, "請輸入回贈單位").max(40),
  amount: z.number().min(-1_000_000_000).max(1_000_000_000),
});
type ActualReward = z.infer<typeof actualRewardEntry>;

/** Per-unit comparison between the engine's calculated reward (summed
 *  from the transactions linked to a statement) and the actual reward
 *  printed on the statement. diff = actual − calculated. */
const rewardComparisonEntry = z.object({
  unit: z.string(),
  calculatedAmount: z.number(),
  /** HKD-equivalent of the calculated amount (miles × $0.10, points
   *  at the better miles-conversion path). */
  calculatedValueHkd: z.number(),
  actualAmount: z.number().nullable(),
  actualValueHkd: z.number().nullable(),
  diff: z.number().nullable(),
  diffPercent: z.number().nullable(),
  status: z.enum(["match", "mismatch", "missing_actual"]),
});

/** A statement's whole reward verification: one entry per reward unit
 *  seen on either side, plus an overall status. "pending" = the user
 *  has not entered any actual figure yet; "no_rewards" = neither side
 *  has any reward to compare. */
const rewardVerificationOut = z.object({
  status: z.enum(["match", "mismatch", "pending", "no_rewards"]),
  entries: z.array(rewardComparisonEntry),
  /** Transactions linked to this statement (matched / imported
   *  lines) — the calculated side is summed from exactly these. */
  linkedCount: z.number(),
  /** Lines still unmatched: while any remain, the calculated side
   *  is incomplete and a mismatch may just mean missing imports. */
  unmatchedCount: z.number(),
});
type RewardVerification = z.infer<typeof rewardVerificationOut>;

/** The user's valuation for comparing rewards across units: 1 mile =
 *  HK$0.10. BOC 積分 have two conversion paths and the user values
 *  them by the BETTER one: cash via 簽賬得FUN at 250 points = HK$1
 *  (HK$0.004 per point), or miles — 15 points convert to 1 Asia Miles
 *  mile, and at the user's HK$0.10 per mile that is HK$0.10 / 15 ≈
 *  HK$0.00667 per point. The miles path wins, so points are valued at
 *  the miles rate (10X points ≈ 6.7% equivalent, not the 4% cash
 *  rate). Counting points at face value would overstate a
 *  100,000-point reward as $100,000. Cash-like units (現金回贈,
 *  +FUN Dollars, …) count at face value. */
const MILE_VALUE_HKD = 0.1;
/** BOC points → Asia Miles: 15 points = 1 mile. */
const POINTS_PER_MILE = 15;
const POINT_VALUE_CASH_HKD = 1 / 250;
const POINT_VALUE_MILES_HKD = MILE_VALUE_HKD / POINTS_PER_MILE;
const POINT_VALUE_HKD = Math.max(POINT_VALUE_CASH_HKD, POINT_VALUE_MILES_HKD);

function rewardValueHkd(unit: string, amount: number): number {
  if (unit === "里數") return amount * MILE_VALUE_HKD;
  if (unit === "積分") return amount * POINT_VALUE_HKD;
  return amount;
}

function parseActualRewards(s: string | null | undefined): ActualReward[] {
  if (!s) return [];
  try {
    const v: unknown = JSON.parse(s);
    if (!Array.isArray(v)) return [];
    const out: ActualReward[] = [];
    for (const x of v) {
      const r = actualRewardEntry.safeParse(x);
      if (r.success) out.push(r.data);
    }
    return out;
  } catch {
    return [];
  }
}

/** Merge duplicate units (the user may type the same unit twice) by
 *  summing, and drop zero rows the user left blank. */
function normalizeActualRewards(list: ActualReward[]): ActualReward[] {
  const byUnit = new Map<string, number>();
  for (const r of list) {
    const unit = r.unit.trim();
    if (!unit) continue;
    byUnit.set(unit, (byUnit.get(unit) ?? 0) + r.amount);
  }
  return [...byUnit.entries()].map(([unit, amount]) => ({
    unit,
    amount: round2(amount),
  }));
}

/**
 * Compare a statement's actual rewards (what the bank printed) with
 * the calculated rewards (the engine's per-transaction estimates
 * summed over the transactions linked to this statement). A unit
 * counts as "match" when actual and calculated agree to the cent /
 * point after rounding — the engine rounds each transaction to 2
 * decimals, so an exact match is the honest bar; anything else is a
 * mismatch worth the user's attention, with the diff shown.
 */
function buildRewardVerification(
  actual: ActualReward[],
  lines: (typeof schema.statementLines.$inferSelect)[],
  txnById: Map<number, TxnRow>,
): RewardVerification {
  const calculatedByUnit = new Map<string, number>();
  let linkedCount = 0;
  let unmatchedCount = 0;
  for (const l of lines) {
    if (l.status === "unmatched") unmatchedCount += 1;
    if (
      (l.status === "matched" || l.status === "imported") &&
      l.matchedTransactionId != null
    ) {
      linkedCount += 1;
      const t = txnById.get(l.matchedTransactionId);
      if (t && t.rewardAmount != null && t.rewardUnit) {
        calculatedByUnit.set(
          t.rewardUnit,
          (calculatedByUnit.get(t.rewardUnit) ?? 0) + t.rewardAmount,
        );
      }
    }
  }
  const actualByUnit = new Map(actual.map((r) => [r.unit, r.amount]));
  const units = new Set<string>([
    ...calculatedByUnit.keys(),
    ...actualByUnit.keys(),
  ]);
  const entries: z.infer<typeof rewardComparisonEntry>[] = [...units]
    .sort()
    .map((unit) => {
      const calculated = round2(calculatedByUnit.get(unit) ?? 0);
      const actualAmount = actualByUnit.has(unit)
        ? round2(actualByUnit.get(unit)!)
        : null;
      const diff =
        actualAmount != null ? round2(actualAmount - calculated) : null;
      return {
        unit,
        calculatedAmount: calculated,
        calculatedValueHkd: round2(rewardValueHkd(unit, calculated)),
        actualAmount,
        actualValueHkd:
          actualAmount != null
            ? round2(rewardValueHkd(unit, actualAmount))
            : null,
        diff,
        diffPercent:
          diff != null && calculated !== 0
            ? round2((diff / Math.abs(calculated)) * 100)
            : null,
        status:
          actualAmount == null
            ? ("missing_actual" as const)
            : diff === 0
              ? ("match" as const)
              : ("mismatch" as const),
      };
    });
  let status: RewardVerification["status"];
  if (entries.length === 0) status = "no_rewards";
  else if (actual.length === 0) status = "pending";
  else if (entries.some((e) => e.status === "mismatch")) status = "mismatch";
  else if (entries.some((e) => e.status === "missing_actual"))
    status = "mismatch";
  else status = "match";
  return { status, entries, linkedCount, unmatchedCount };
}

const statementTotalsEntry = z.object({
  currency: z.string(),
  /** Statement lines in this currency, excluding ignored lines. */
  lineCount: z.number(),
  /** Lines linked to a recorded transaction (matched / imported). */
  linkedCount: z.number(),
  /** Lines not yet reconciled (status unmatched). */
  unmatchedCount: z.number(),
  ignoredCount: z.number(),
  /** Sum of the statement's own line amounts (what the bank shows). */
  statementTotal: z.number(),
  /** Sum of the recorded transactions linked to those lines. */
  linkedTotal: z.number(),
  /** linkedTotal − (sum of the linked lines' own amounts). Zero
   *  means every linked transaction still carries exactly the amount
   *  printed on the statement; non-zero flags an edited amount. */
  linkedDiff: z.number(),
  amountsMatch: z.boolean(),
  /** Sum of the still-unmatched lines — money on the statement that
   *  has no recorded transaction yet, so a totals gap caused purely
   *  by un-imported lines reads honestly. */
  pendingTotal: z.number(),
});

/**
 * Per-currency amount reconciliation for one statement: how many
 * lines it has, how many are linked to recorded transactions, the
 * statement's total, the recorded total, and whether the linked
 * amounts still agree with the printed lines.
 */
function buildStatementTotals(
  lines: (typeof schema.statementLines.$inferSelect)[],
  txnById: Map<number, TxnRow>,
): z.infer<typeof statementTotalsEntry>[] {
  const byCurrency = new Map<
    string,
    z.infer<typeof statementTotalsEntry> & { linkedLineTotal: number }
  >();
  for (const l of lines) {
    let e = byCurrency.get(l.currency);
    if (!e) {
      e = {
        currency: l.currency,
        lineCount: 0,
        linkedCount: 0,
        unmatchedCount: 0,
        ignoredCount: 0,
        statementTotal: 0,
        linkedTotal: 0,
        linkedDiff: 0,
        amountsMatch: true,
        pendingTotal: 0,
        linkedLineTotal: 0,
      };
      byCurrency.set(l.currency, e);
    }
    if (l.status === "ignored") {
      e.ignoredCount += 1;
      continue;
    }
    e.lineCount += 1;
    e.statementTotal = round2(e.statementTotal + l.amount);
    if (
      (l.status === "matched" || l.status === "imported") &&
      l.matchedTransactionId != null
    ) {
      const t = txnById.get(l.matchedTransactionId);
      e.linkedCount += 1;
      e.linkedLineTotal = round2(e.linkedLineTotal + l.amount);
      if (t) e.linkedTotal = round2(e.linkedTotal + t.amount);
    } else if (l.status === "unmatched") {
      e.unmatchedCount += 1;
      e.pendingTotal = round2(e.pendingTotal + l.amount);
    }
  }
  return [...byCurrency.values()]
    .sort((a, b) => a.currency.localeCompare(b.currency))
    .map(({ linkedLineTotal, ...e }) => ({
      ...e,
      linkedDiff: round2(e.linkedTotal - linkedLineTotal),
      amountsMatch: round2(e.linkedTotal - linkedLineTotal) === 0,
    }));
}

/** A registered offer blocked only by its monthly minimum-spend gate,
 *  kept for soft-gate display: how far the month is from unlocking it
 *  and what the scored transaction would earn if the gate were met. */
type GateGap = {
  offer: OfferRow;
  /** Monthly minimum-spend threshold (HKD) that is not yet met. */
  gateThreshold: number;
  /** How much more HKD spend this month is needed to reach the gate,
   *  after counting the transaction being scored. */
  shortfallHkd: number;
  /** Reward this transaction would earn from the gated offer if the
   *  gate were met (monthly caps still applied). */
  potentialReward: number;
};

type OfferEval = {
  best: { offer: OfferRow; reward: number } | null;
  blockedNote: string | null;
  blockedReward: number;
  /** Whether blockedNote came from a missing registration or from an
   *  unmet minimum-spend gate. */
  blockedKind: "registration" | "gate" | null;
  gateGap: GateGap | null;
};

/**
 * Score one (real or hypothetical) transaction against a card's offers.
 * An offer only counts when its monthly minimum-spend gate is met AND,
 * if it requires registration, the user has registered — unregistered
 * offers never pay out.
 *
 * Shared pools: offers carrying the same poolKey share ONE gate and ONE
 * cap. The gate is the card's total eligible HKD spend in the calendar
 * month counted once for the whole pool (poolMinSpend when set,
 * replacing the per-offer minMonthlySpend) — e.g. BOC Cheers 餐飲／寵物
 * 10X and 外幣 10X both unlock when the month's combined eligible
 * retail spend reaches HK$5,000, not $5,000 each. The pool cap
 * (poolMonthlyCap, tracked in `usedByPoolMonth`, key
 * `${poolKey}:${rewardUnit}:${month}`) is applied ON TOP of each
 * offer's own monthlyCap (tracked in `usedByOfferMonth`, key
 * `${offerId}:${month}`) — e.g. BOC's 100,000-point dining cap and
 * 250,000-point foreign cap first, then the 300,000-point combined
 * monthly total; MMPOWER's bonus categories share one $500 cap.
 *
 * Only the winning offer consumes cap: candidates are first scored
 * against the remaining caps without mutating the maps, then the
 * winner's consumption is committed — a transaction that merely
 * *could* have used another offer must not burn that offer's cap.
 *
 * The minimum-spend gate is SOFT for display: a registered offer that
 * fails only its gate is also returned as `gateGap` — the best such
 * offer, what it would pay if the gate were met, and how much more
 * HKD spend the month needs to reach the threshold — so the
 * recommendation view can show "仲差幾多／達標有幾多" and let the
 * user decide whether chasing the gate is worth it. It never counts
 * as the transaction's actual reward.
 * `monthSpendHkdTotal` is the card's total HKD spend in the txn's
 * calendar month (for a hypothetical purchase, including that purchase).
 */
function evaluateOffers(
  offers: OfferRow[],
  txn: Pick<
    TxnRow,
    "date" | "merchant" | "amount" | "paymentMethod" | "category"
  >,
  monthSpendHkdTotal: number,
  usedByOfferMonth: Map<string, number>,
  usedByPoolMonth: Map<string, number>,
): OfferEval {
  let best: OfferEval["best"] = null;
  let bestValue = 0;
  let blockedNote: string | null = null;
  let blockedReward = 0;
  let blockedKind: OfferEval["blockedKind"] = null;
  let gateGap: GateGap | null = null;
  let gateGapValue = 0;
  if (txn.amount !== 0) {
    const month = txn.date.slice(0, 7);
    for (const offer of offers) {
      if (!offerMatches(offer, txn)) continue;
      // Pooled offers gate on the pool's shared threshold when set —
      // one combined monthly spend figure for the whole pool.
      const gateThreshold =
        offer.poolKey && offer.poolMinSpend != null
          ? offer.poolMinSpend
          : offer.minMonthlySpend;
      const gateOk =
        gateThreshold == null || monthSpendHkdTotal >= gateThreshold;
      const regOk = !offer.requiresRegistration || offer.registered;
      const raw = rawReward(offer, txn.amount);
      if (!regOk || !gateOk) {
        const blockedValue = rewardValueHkd(offer.rewardUnit, raw);
        if (blockedValue > blockedReward) {
          blockedReward = blockedValue;
          blockedKind = !regOk ? "registration" : "gate";
          blockedNote = !regOk
            ? `「${offer.title}」需要登記但尚未登記，未計回贈`
            : `本月簽賬未達「${offer.title}」所需最低 $${gateThreshold?.toLocaleString("en-HK")}`;
        }
        // Soft gate: a registered offer blocked only by its monthly
        // minimum-spend gate may still be worth chasing — record what
        // it would pay (caps applied as usual) and how far the month
        // is from the threshold, so callers can show the gap instead
        // of treating the offer as a flat zero.
        if (regOk && !gateOk && gateThreshold != null && txn.amount > 0) {
          let potential = raw;
          if (offer.monthlyCap != null) {
            const used = usedByOfferMonth.get(`${offer.id}:${month}`) ?? 0;
            potential = Math.min(
              potential,
              Math.max(0, offer.monthlyCap - used),
            );
          }
          if (offer.poolKey && offer.poolMonthlyCap != null) {
            const poolUsed =
              usedByPoolMonth.get(
                `${offer.poolKey}:${offer.rewardUnit}:${month}`,
              ) ?? 0;
            potential = Math.min(
              potential,
              Math.max(0, offer.poolMonthlyCap - poolUsed),
            );
          }
          const potentialValue = rewardValueHkd(offer.rewardUnit, potential);
          if (potentialValue > gateGapValue) {
            gateGapValue = potentialValue;
            gateGap = {
              offer,
              gateThreshold,
              shortfallHkd: round2(gateThreshold - monthSpendHkdTotal),
              potentialReward: potential,
            };
          }
        }
        continue;
      }
      let reward = raw;
      if (txn.amount > 0) {
        if (offer.monthlyCap != null) {
          const used = usedByOfferMonth.get(`${offer.id}:${month}`) ?? 0;
          reward = Math.min(reward, Math.max(0, offer.monthlyCap - used));
        }
        if (offer.poolKey && offer.poolMonthlyCap != null) {
          const poolUsed =
            usedByPoolMonth.get(
              `${offer.poolKey}:${offer.rewardUnit}:${month}`,
            ) ?? 0;
          reward = Math.min(
            reward,
            Math.max(0, offer.poolMonthlyCap - poolUsed),
          );
        }
      }
      // Compare offers by HKD-equivalent value (miles at HK$0.10 each),
      // not by raw amount, so a miles offer is not over-valued.
      const value = rewardValueHkd(offer.rewardUnit, reward);
      if (!best || value > bestValue) {
        best = { offer, reward };
        bestValue = value;
      }
    }
    // Commit cap consumption for the winning offer only.
    if (best && txn.amount > 0 && best.reward > 0) {
      const { offer, reward } = best;
      if (offer.monthlyCap != null) {
        const key = `${offer.id}:${month}`;
        usedByOfferMonth.set(key, (usedByOfferMonth.get(key) ?? 0) + reward);
      }
      if (offer.poolKey && offer.poolMonthlyCap != null) {
        const key = `${offer.poolKey}:${offer.rewardUnit}:${month}`;
        usedByPoolMonth.set(key, (usedByPoolMonth.get(key) ?? 0) + reward);
      }
    }
  }
  return { best, blockedNote, blockedReward, blockedKind, gateGap };
}

/**
 * Re-score every transaction of one card against its current offers.
 * Offers are applied in date order so monthly caps are consumed
 * chronologically; monthly minimum-spend gates use the card's total HKD
 * spend in that calendar month.
 */
async function recomputeCardRewards(ctx: Ctx, cardId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const cardOffers = await db
    .select()
    .from(schema.offers)
    .where(eq(schema.offers.cardId, cardId));
  const txns = await db
    .select()
    .from(schema.transactions)
    .where(eq(schema.transactions.cardId, cardId))
    .orderBy(asc(schema.transactions.date), asc(schema.transactions.id));

  const monthSpendHkd = new Map<string, number>();
  for (const t of txns) {
    if (t.currency === "HKD") {
      const m = t.date.slice(0, 7);
      monthSpendHkd.set(m, (monthSpendHkd.get(m) ?? 0) + t.amount);
    }
  }

  const usedByOfferMonth = new Map<string, number>();
  const usedByPoolMonth = new Map<string, number>();
  const statements: BatchItem<"sqlite">[] = [];

  for (const t of txns) {
    const { best, blockedNote, blockedReward } = evaluateOffers(
      cardOffers,
      t,
      monthSpendHkd.get(t.date.slice(0, 7)) ?? 0,
      usedByOfferMonth,
      usedByPoolMonth,
    );

    const rewardAmount = best ? round2(best.reward) : null;
    const bestValue = best
      ? rewardValueHkd(best.offer.rewardUnit, best.reward)
      : 0;
    const note =
      blockedNote && blockedReward > bestValue ? blockedNote : null;
    statements.push(
      db
        .update(schema.transactions)
        .set({
          matchedOfferId: best ? best.offer.id : null,
          rewardAmount,
          rewardUnit: best ? best.offer.rewardUnit : null,
          rewardNote: note,
        })
        .where(eq(schema.transactions.id, t.id)),
    );
  }

  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/** Split a transaction amount between its owner and split partner.
 *  The partner covers splitPercent% (when splitWith is set); the owner
 *  covers the rest. Not split → the owner covers everything. */
function splitAmounts(t: Pick<TxnRow, "amount" | "splitWith" | "splitPercent">): {
  ownerShare: number;
  splitShare: number;
} {
  if (t.splitWith && t.splitPercent != null) {
    const splitShare = round2((t.amount * t.splitPercent) / 100);
    return { ownerShare: round2(t.amount - splitShare), splitShare };
  }
  return { ownerShare: t.amount, splitShare: 0 };
}

async function txnToOut(
  ctx: Ctx,
  t: TxnRow,
  cardNames: Map<number, string>,
  offerTitles: Map<number, string>,
  statementLabels: Map<number, string> = new Map(),
): Promise<z.infer<typeof txnOut>> {
  const { ownerShare, splitShare } = splitAmounts(t);
  return {
    id: t.id,
    cardId: t.cardId,
    cardName: t.cardId != null ? (cardNames.get(t.cardId) ?? null) : null,
    date: t.date,
    merchant: t.merchant,
    amount: t.amount,
    currency: t.currency,
    foreignAmount: t.foreignAmount ?? null,
    foreignCurrency: t.foreignCurrency ?? null,
    paymentMethod: t.paymentMethod,
    category: t.category,
    owner: t.owner,
    splitWith: t.splitWith,
    splitPercent: t.splitPercent,
    ownerShareAmount: ownerShare,
    splitShareAmount: splitShare,
    claimStatus: t.claimStatus,
    claimedAt: t.claimedAt ? t.claimedAt.toISOString() : null,
    note: t.note,
    receiptBlobKey: t.receiptBlobKey,
    receiptUrl: t.receiptBlobKey
      ? await ctx.blobs.getUrl(t.receiptBlobKey)
      : null,
    matchedOfferId: t.matchedOfferId,
    matchedOfferTitle:
      t.matchedOfferId != null
        ? (offerTitles.get(t.matchedOfferId) ?? null)
        : null,
    rewardAmount: t.rewardAmount,
    rewardUnit: t.rewardUnit,
    rewardValueHkd:
      t.rewardAmount != null && t.rewardUnit
        ? round2(rewardValueHkd(t.rewardUnit, t.rewardAmount))
        : null,
    rewardNote: t.rewardNote,
    source: t.source,
    statementId: t.statementId ?? null,
    statementLabel:
      t.statementId != null
        ? (statementLabels.get(t.statementId) ?? null)
        : null,
  };
}

async function loadNameMaps(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const allCards = await db.select().from(schema.cards);
  const allOffers = await db.select().from(schema.offers);
  const allStatements = await db.select().from(schema.statements);
  return {
    cardNames: new Map(allCards.map((c) => [c.id, c.name])),
    offerTitles: new Map(allOffers.map((o) => [o.id, o.title])),
    statementLabels: new Map(
      allStatements.map((s) => [
        s.id,
        s.label ||
          s.fileName ||
          (s.statementDate ? `月結單（${s.statementDate}）` : "月結單"),
      ]),
    ),
  };
}

/* -------------------------------- actions -------------------------------- */

const cardInput = z.object({
  name: z.string().trim().min(1, "請輸入卡名").max(120),
  bank: z.string().trim().max(80).default(""),
  network: z.string().trim().max(40).default(""),
  last4,
  first6: first6.nullable().optional(),
  /** Day of month the statement is issued (1–31); usually learned
   *  automatically from uploaded statements, editable by hand. */
  statementDayOfMonth: z
    .number()
    .int()
    .min(1)
    .max(31)
    .nullable()
    .optional(),
  applePayNumbers: z.array(deviceNumber).max(12).default([]),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#0c3b2e"),
  note: z.string().max(500).default(""),
});

/* ------------------ statement parsing (shared) ------------------ */

// The statement-line extraction schema + prompt, shared by
// uploadStatement and reparseStatement so a reparse reads a saved
// statement exactly the way the original upload did.

const statementLineSchema = z.object({
  /** The statement's issue date (statement date / 出單日期) as
   *  printed on the statement, YYYY-MM-DD; null when the
   *  statement does not show one clearly. */
  statementDate: z.string().nullable().optional(),
  /** Rewards EARNED in this statement period as printed in the
   *  statement's reward summary (e.g. 積分摘要／獎賞摘要:
   *  本期賺取／今期所得 points, miles, +FUN Dollars or
   *  cashback). One entry per reward unit, unit in Traditional
   *  Chinese as the app names it (積分, 里數, 現金回贈,
   *  +FUN Dollars, …). Empty when the statement prints no
   *  earned-this-period total — do NOT report a closing
   *  balance / 累積結餘 as earned, and never estimate. */
  rewardsEarned: z
    .array(
      z.object({
        unit: z.string(),
        amount: z.number(),
      }),
    )
    .max(8)
    .optional(),
  lines: z
    .array(
      z.object({
        date: z.string(),
        description: z.string(),
        amount: z.number(),
        currency: z.string(),
        /** Original foreign-currency amount + ISO currency
         *  when the statement prints one alongside the charged
         *  amount (e.g. JPY 12,800 billed as HK$520); null
         *  when the line has no separate foreign amount. */
        foreignAmount: z.number().nullable().optional(),
        foreignCurrency: z.string().nullable().optional(),
      }),
    )
    .max(400),
});
const statementLinePrompt =
  "Extract every transaction line from this credit-card statement. Also extract the statement's issue date (labelled statement date, issue date, 出單日期 or 結單日期) as statementDate in YYYY-MM-DD; use null when no such date is printed clearly — do not substitute the payment due date or a transaction date. Also extract rewardsEarned: the reward totals EARNED in this statement period as printed in the statement's reward summary (積分摘要, 獎賞摘要, points/miles summary — look for 本期賺取, 今期賺取, 今期所得, points earned this period, or the period's total credited points/miles/cashback), one entry per reward unit with the unit named as 積分, 里數, 現金回贈 or +FUN Dollars as applicable. If the summary only shows a closing balance (結餘, balance brought forward plus earned) with no separate earned figure, return an empty rewardsEarned — never report a balance as earned and never calculate it yourself. Include purchases, refunds, fees, interest and payments as transaction lines. Amount sign convention: money spent or charged is positive; payments to the card and refunds/credits are negative. Dates as YYYY-MM-DD (infer the year from the statement period). Currency as ISO code (default HKD for Hong Kong statements). Foreign currency: amount/currency are the charged (statement) amount. When a line ALSO prints the original foreign-currency amount in a different currency (common on Hong Kong statements for overseas spending, e.g. the description or a sub-line shows JPY 12,800 while the charged amount is HK$520), report that original amount as foreignAmount and its ISO code as foreignCurrency; otherwise report both as null — never duplicate the charged amount into the foreign fields when both amounts are the same currency. Skip opening/closing balances, credit limits and minimum payment summaries as transaction lines.";

type ParsedStatementFile = {
  lines: z.infer<typeof statementLineSchema>["lines"];
  extractedDate: string | null;
  extractedRewards: ActualReward[];
  failure: string | null;
  scannedPdf: boolean;
  scannedPageCount: number;
  scannedPagesRead: number;
  scannedPagesFailed: number;
  /** CSV uploads only: the single (first6, last4) pair printed in
   *  the CSV's card columns, when every row names the same card —
   *  used to auto-match the statement to a recorded card. Null for
   *  non-CSV files, missing/invalid digits, or a CSV spanning more
   *  than one card. */
  csvCardDigits: { first6: string; last4: string } | null;
  /** CSV uploads only: data rows skipped because a required field
   *  (date / amounts) could not be parsed. */
  csvSkippedRows: number;
  /** True when extractedDate was INFERRED rather than read off the
   *  statement — for CSV uploads (which carry no statement date)
   *  it is the latest transaction date in the file. The client
   *  labels it as inferred so it is never mistaken for the bank's
   *  printed issue date. */
  dateInferred: boolean;
};

/* ------------------ CSV statement parsing ------------------ */

/** The fixed CSV statement format (the header row an external AI
 *  is prompted to produce when converting a statement PDF):
 *  card_first6, card_last4, transaction_date, merchant, currency,
 *  amount, hkd_amount. currency/amount are the transaction's
 *  original currency and amount; hkd_amount is the HKD settled
 *  amount; HKD transactions repeat the same figure in both;
 *  credits (payments / refunds / rebates) are negative. */
const CSV_STATEMENT_COLUMNS = [
  "card_first6",
  "card_last4",
  "transaction_date",
  "merchant",
  "currency",
  "amount",
  "hkd_amount",
] as const;

/** Minimal RFC-4180-style CSV tokenizer: quoted fields, escaped
 *  quotes, commas and newlines inside quotes, CRLF endings. */
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, ""); // strip a UTF-8 BOM when present
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] ?? "";
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function parseCsvAmount(raw: string): number | null {
  let t = raw.trim();
  if (!t) return null;
  let negative = false;
  if (t.startsWith("(") && t.endsWith(")")) {
    negative = true;
    t = t.slice(1, -1);
  }
  t = t.replace(/,/g, "").replace(/^HK\$/i, "").replace(/\s/g, "");
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n)) return null;
  return negative ? -Math.abs(n) : n;
}

function isValidDateStr(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return !Number.isNaN(new Date(`${s}T00:00:00`).getTime());
}

type CsvStatementParse = {
  lines: z.infer<typeof statementLineSchema>["lines"];
  cardDigits: { first6: string; last4: string } | null;
  skippedRows: number;
  inferredDate: string | null;
  failure: string | null;
};

/**
 * Parse a CSV statement deterministically (no model involved):
 * each row becomes a statement line whose charged amount/currency
 * are hkd_amount/HKD, with the original foreign amount/currency
 * carried in the foreign pair when the transaction was not in HKD
 * — exactly the shape the PDF/image pipeline produces, so line
 * totals, auto-matching and statement-line import all work the
 * same. Fail-soft like the rest of the pipeline: a bad header or
 * zero usable rows is a failure note; individual bad rows are
 * skipped and counted.
 */
function parseCsvStatement(text: string): CsvStatementParse {
  const empty: CsvStatementParse = {
    lines: [],
    cardDigits: null,
    skippedRows: 0,
    inferredDate: null,
    failure: null,
  };
  const rows = parseCsvRows(text).filter((r) =>
    r.some((c) => c.trim() !== ""),
  );
  const headerRow = rows[0];
  if (!headerRow) {
    return {
      ...empty,
      failure:
        "CSV 檔案係空嘅，未能讀取。檔案已經保存低，改好之後可以重新上載。",
    };
  }
  const header = headerRow.map((c) => c.trim().toLowerCase());
  const colIndex = new Map<string, number>();
  for (const col of CSV_STATEMENT_COLUMNS) {
    const idx = header.indexOf(col);
    if (idx === -1) {
      return {
        ...empty,
        failure: `CSV 格式唔啱：第一行 header 必須包含 ${CSV_STATEMENT_COLUMNS.join(", ")}（欠 ${col}）。檔案已經保存低，改好格式之後可以重新上載，或者喺月結單頁重新解析。`,
      };
    }
    colIndex.set(col, idx);
  }
  const cell = (row: string[], col: string): string =>
    (row[colIndex.get(col) ?? 0] ?? "").trim();

  const lines: CsvStatementParse["lines"] = [];
  const cardPairs = new Set<string>();
  let skippedRows = 0;
  let latestDate: string | null = null;
  for (const row of rows.slice(1)) {
    const date = cell(row, "transaction_date");
    const amount = parseCsvAmount(cell(row, "amount"));
    const hkdAmount = parseCsvAmount(cell(row, "hkd_amount"));
    if (!isValidDateStr(date) || amount == null || hkdAmount == null) {
      skippedRows += 1;
      continue;
    }
    const currency = (cell(row, "currency") || "HKD").toUpperCase();
    const first6 = cell(row, "card_first6").replace(/\D/g, "");
    const last4 = cell(row, "card_last4").replace(/\D/g, "");
    if (first6.length === 6 && last4.length === 4) {
      cardPairs.add(`${first6}:${last4}`);
    }
    if (latestDate == null || date > latestDate) latestDate = date;
    const isHkd = currency === "HKD";
    lines.push({
      date,
      description: cell(row, "merchant"),
      amount: hkdAmount,
      currency: "HKD",
      foreignAmount: isHkd ? null : amount,
      foreignCurrency: isHkd ? null : currency,
    });
  }
  if (lines.length === 0) {
    return {
      ...empty,
      skippedRows,
      failure:
        "CSV 入面冇讀到任何有效嘅交易行（transaction_date 要係 YYYY-MM-DD，amount 同 hkd_amount 要係數字）。檔案已經保存低，改好之後可以重新上載，或者喺月結單頁重新解析。",
    };
  }
  let cardDigits: CsvStatementParse["cardDigits"] = null;
  if (cardPairs.size === 1) {
    const [pair] = [...cardPairs];
    const [first6 = "", last4 = ""] = (pair ?? "").split(":");
    if (first6 && last4) cardDigits = { first6, last4 };
  }
  return {
    lines,
    cardDigits,
    skippedRows,
    // A CSV carries no statement date; the latest transaction date
    // is the honest inference available, labelled as inferred by
    // the caller (the user's own entry at upload still wins).
    inferredDate: latestDate,
    failure: null,
  };
}

/**
 * Slice a base64 payload into chunks for the privileged poppler
 * contracts. In production a real 3.3 MB statement PDF (4.38 MB of
 * base64 in ONE privileged request) failed every privileged call —
 * the file itself rendered fine with the same poppler commands
 * outside the artifact — while a 3.09 MB statement (4.12 MB of
 * base64) and a 2.1 MB one (2.80 MB) went through: the privileged
 * channel drops oversized request frames somewhere between those
 * sizes (the runtime's sibling channels cap frames at 4 MiB). So the
 * PDF is always sent in ~1.2 MB slices, far below any such ceiling,
 * and the handler reassembles them in order, verifying the decoded
 * byte length so a lost slice fails loudly instead of corrupting
 * the PDF.
 */
const PDF_BASE64_CHUNK_CHARS = 1_200_000;

function chunkPdfBase64(dataBase64: string): {
  pdfBase64Chunks: string[];
  pdfByteLength: number;
} {
  const pdfBase64Chunks: string[] = [];
  for (let i = 0; i < dataBase64.length; i += PDF_BASE64_CHUNK_CHARS) {
    pdfBase64Chunks.push(dataBase64.slice(i, i + PDF_BASE64_CHUNK_CHARS));
  }
  if (pdfBase64Chunks.length === 0) pdfBase64Chunks.push("");
  const padding = dataBase64.endsWith("==")
    ? 2
    : dataBase64.endsWith("=")
      ? 1
      : 0;
  const pdfByteLength = Math.floor(dataBase64.length / 4) * 3 - padding;
  return { pdfBase64Chunks, pdfByteLength };
}

/**
 * Run the full statement parse pipeline over one uploaded file (PDF
 * bytes or a statement photo): text layer first for PDFs, per-page
 * rendered-image OCR for scanned PDFs, vision OCR for photos.
 * Fail-soft by design — any failure is reported in the returned
 * `failure` note (naming the stage that died) instead of throwing,
 * so the caller can always persist the statement row.
 */
async function parseStatementFile(
  ctx: Ctx,
  file: { dataBase64: string; mimeType: string; filename?: string },
): Promise<ParsedStatementFile> {
  const isPdf = file.mimeType === "application/pdf";
  const isCsv =
    file.mimeType === "text/csv" ||
    file.mimeType === "application/csv" ||
    (file.filename ?? "").toLowerCase().endsWith(".csv");
  let lines: z.infer<typeof statementLineSchema>["lines"] = [];
  let extractedDate: string | null = null;
  let extractedRewards: ActualReward[] = [];
  let failure: string | null = null;
  let csvCardDigits: ParsedStatementFile["csvCardDigits"] = null;
  let csvSkippedRows = 0;
  let dateInferred = false;
  /** True when a no-text-layer PDF was read via rendered page
   *  images; drives the partial-read note when the PDF has more
   *  pages than were rendered for OCR. */
  let scannedPdf = false;
  let scannedPageCount = 0;
  let scannedPagesRead = 0;
  let scannedPagesFailed = 0;
  /** Which step of the parse pipeline is running, named in the
   *  failure note when that step throws something unexpected, so
   *  the user (and support) can tell WHERE a real bank statement
   *  read died instead of getting a bare failure. */
  let parseStage = "讀取月結單";
  /** Fold one parsed page / document into the running totals:
   *  lines append in order, the first statement date found wins,
   *  and rewards are merged per unit with the first page that
   *  prints a unit winning (a statement prints its earned totals
   *  once, so a later duplicate must not double-count). */
  const absorbParsed = (parsed: z.infer<typeof statementLineSchema>) => {
    lines.push(...parsed.lines);
    if (extractedDate == null && parsed.statementDate) {
      extractedDate = parsed.statementDate;
    }
    const seen = new Set(extractedRewards.map((r) => r.unit.trim()));
    for (const r of parsed.rewardsEarned ?? []) {
      const v = actualRewardEntry.safeParse(r);
      if (v.success && !seen.has(v.data.unit.trim())) {
        seen.add(v.data.unit.trim());
        extractedRewards.push(v.data);
      }
    }
    extractedRewards = normalizeActualRewards(extractedRewards);
  };
  // The parse phase is fail-soft by design: the file blob is
  // already stored, so ANY failure in here — a privileged render
  // error, a vision read that times out or rejects a page image,
  // a schema mismatch — is recorded on the statement row as a
  // failure note (naming the stage that died) instead of throwing
  // and losing the whole upload. (A real multi-MB scanned bank
  // statement previously died exactly that way: the blob landed
  // twice, no statement row was ever created, and the user only
  // saw a generic upload failure.)
  try {
    if (isCsv) {
      // CSV statements are parsed deterministically from the
      // fixed 7-column format — no text extraction, no model.
      parseStage = "解析 CSV 月結單";
      const text = Buffer.from(file.dataBase64, "base64").toString("utf-8");
      const csv = parseCsvStatement(text);
      lines = csv.lines;
      extractedDate = csv.inferredDate;
      dateInferred = csv.inferredDate != null;
      csvCardDigits = csv.cardDigits;
      csvSkippedRows = csv.skippedRows;
      failure = csv.failure;
    } else if (isPdf) {
      parseStage = "抽取 PDF 文字層";
      let pdfText = "";
      let pdfPageCount = 0;
      try {
        const extracted = await ctx.executePrivileged(
          Contracts.extractPdfText,
          { ...chunkPdfBase64(file.dataBase64) },
        );
        pdfText = extracted.text;
        pdfPageCount = extracted.pageCount;
      } catch {
        // Text extraction itself failed; fall through to the
        // scanned-image path, which discovers the page count
        // again while rendering.
        pdfText = "";
      }
      if (pdfText.trim().length >= 40) {
        parseStage = "解析月結單文字";
        const parsed = await ctx.inference.complete(
          `${statementLinePrompt}\n\nStatement text:\n${pdfText.slice(0, 120_000)}`,
          { schema: statementLineSchema, timeout_secs: 240 },
        );
        absorbParsed(parsed);
      } else {
        // No usable text layer — this PDF is a scanned image.
        // Render ONE page at a time and read each page with the
        // same vision OCR used for photographed statements, so
        // payloads stay small and one bad page cannot sink the
        // rest of the statement.
        scannedPdf = true;
        scannedPageCount = pdfPageCount;
        const MAX_PAGES_TO_READ = 8;
        let pagesRendered = 0;
        let page = 1;
        while (page <= MAX_PAGES_TO_READ) {
          if (scannedPageCount > 0 && page > scannedPageCount) break;
          parseStage = "將 PDF 頁面轉做圖片";
          let img: { dataBase64: string; mimeType: string } | null =
            null;
          try {
            const rendered = await ctx.executePrivileged(
              Contracts.renderPdfPages,
              { ...chunkPdfBase64(file.dataBase64), page },
            );
            if (rendered.pageCount > 0) {
              scannedPageCount = rendered.pageCount;
            }
            img = rendered.images[0] ?? null;
          } catch {
            img = null;
          }
          if (!img) {
            // No image for this page: either past the end of the
            // PDF (page count was unknown) or the render failed.
            if (scannedPageCount > 0 && page <= scannedPageCount) {
              scannedPagesFailed += 1;
            }
            break;
          }
          pagesRendered += 1;
          scannedPagesRead += 1;
          parseStage = "以影像讀取月結單頁面";
          try {
            const parsed = await ctx.inference.complete(statementLinePrompt, {
              schema: statementLineSchema,
              timeout_secs: 240,
              images: [
                {
                  dataBase64: img.dataBase64,
                  mimeType: img.mimeType as "image/jpeg" | "image/png",
                },
              ],
            });
            absorbParsed(parsed);
          } catch {
            // Any per-page read failure (schema, timeout, image
            // rejected) costs only this page; the rest of the
            // statement still lands and the gap is reported via
            // pdfPagesFailed.
            scannedPagesFailed += 1;
          }
          page += 1;
        }
        if (pagesRendered === 0) {
          failure =
            "這份 PDF 沒有文字層，而轉做圖片嗰陣亦失敗，未能自動讀取。請確認檔案冇損壞，或者改上載月結單的截圖或相片。檔案已經保存低，唔使重新上載住。";
        } else if (
          scannedPagesFailed > 0 &&
          scannedPagesFailed >= pagesRendered
        ) {
          failure =
            "這份 PDF 沒有文字層（掃描影像），轉做圖片之後亦未能解析內容，請確認掃描清晰可讀後再試，或者改上載相片。檔案已經保存低，唔使重新上載住。";
        }
      }
    } else {
      parseStage = "以影像讀取月結單";
      const parsed = await ctx.inference.complete(statementLinePrompt, {
        schema: statementLineSchema,
        timeout_secs: 240,
        images: [
          {
            dataBase64: file.dataBase64,
            mimeType: file.mimeType as "image/jpeg" | "image/png",
          },
        ],
      });
      absorbParsed(parsed);
    }
  } catch (e) {
    if (InferenceSchemaError.is(e)) {
      failure = "未能解析月結單內容，請確認檔案清晰可讀後再試。";
    } else {
      failure = `讀取月結單嗰陣出咗問題（階段：${parseStage}），今次未能自動解析。檔案已經保存低，可以遲啲再試，或者改上載月結單的截圖或相片。`;
    }
  }
  return {
    lines,
    extractedDate,
    extractedRewards,
    failure,
    scannedPdf,
    scannedPageCount,
    scannedPagesRead,
    scannedPagesFailed,
    csvCardDigits,
    csvSkippedRows,
    dateInferred,
  };
}

/**
 * Insert parsed statement lines under a statement and auto-match
 * them against recorded transactions (same card when one is known,
 * same currency, amount within half a cent, date within 3 days,
 * never reusing a transaction another statement already claimed).
 * Matched transactions get their statement link (and a foreign-pair
 * backfill when they have none). Returns the match count and a
 * transaction lookup for reward verification.
 */
async function insertStatementLines(
  ctx: Ctx,
  statementId: number,
  cardId: number | null,
  lines: z.infer<typeof statementLineSchema>["lines"],
): Promise<{ matchedCount: number; txnById: Map<number, TxnRow> }> {
  const db = ctx.db<typeof schema>();
  const candidates = await db
    .select()
    .from(schema.transactions)
    .orderBy(asc(schema.transactions.date));
  const alreadyMatched = new Set(
    (
      await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.status, "matched"))
    )
      .map((l) => l.matchedTransactionId)
      .filter((x): x is number => x != null),
  );
  const importedTxns = new Set(
    (
      await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.status, "imported"))
    )
      .map((l) => l.matchedTransactionId)
      .filter((x): x is number => x != null),
  );
  for (const id of importedTxns) alreadyMatched.add(id);

  const dayMs = 86_400_000;
  let matchedCount = 0;
  for (const line of lines) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(line.date)) continue;
    const lineTime = new Date(`${line.date}T00:00:00`).getTime();
    const match = candidates.find((t) => {
      if (alreadyMatched.has(t.id)) return false;
      if (cardId && t.cardId !== cardId) return false;
      if (t.currency !== line.currency) return false;
      if (Math.abs(t.amount - line.amount) >= 0.005) return false;
      const tTime = new Date(`${t.date}T00:00:00`).getTime();
      return Math.abs(tTime - lineTime) <= 3 * dayMs;
    });
    if (match) {
      alreadyMatched.add(match.id);
      matchedCount += 1;
    }
    const lineForeign = normalizeForeign({
      foreignAmount: line.foreignAmount ?? null,
      foreignCurrency: line.foreignCurrency ?? null,
    });
    await db.insert(schema.statementLines).values({
      statementId: statementId,
      date: line.date,
      description: line.description.slice(0, 300),
      amount: line.amount,
      currency: line.currency || "HKD",
      foreignAmount: lineForeign.foreignAmount,
      foreignCurrency: lineForeign.foreignCurrency,
      status: match ? "matched" : "unmatched",
      matchedTransactionId: match ? match.id : null,
    });
    if (match) {
      await db
        .update(schema.transactions)
        .set({
          statementId: statementId,
          // Backfill the original foreign amount from the
          // statement line when the recorded transaction does
          // not have one yet (never overwrite the user's own).
          ...(match.foreignAmount == null &&
          lineForeign.foreignAmount != null
            ? {
                foreignAmount: lineForeign.foreignAmount,
                foreignCurrency: lineForeign.foreignCurrency,
              }
            : {}),
        })
        .where(eq(schema.transactions.id, match.id));
    }
  }
  const txnById = new Map(candidates.map((t) => [t.id, t]));
  return { matchedCount, txnById };
}

export const Actions = {
  /* ------------------------------- cards -------------------------------- */

  listCards: defineAction({
    description: "列出用戶已記錄的全部信用卡，連同每張卡的優惠數目和未登記優惠數目。",
    request: z.object({}),
    response: z.object({ cards: z.array(cardOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.cards)
        .orderBy(asc(schema.cards.id));
      const allOffers = await db.select().from(schema.offers);
      return {
        cards: rows.map((c) => {
          const mine = allOffers.filter((o) => o.cardId === c.id);
          return toCardOut(
            c,
            mine.length,
            mine.filter((o) => o.requiresRegistration && !o.registered).length,
          );
        }),
      };
    },
  }),

  createCard: defineAction({
    description: "新增一張信用卡記錄（卡名、銀行、實體卡尾 4 位、可選頭 6 位，以及多個 Apple Pay 裝置帳號號碼）。",
    request: cardInput,
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cardFirst6 = args.first6 ?? null;
      const [row] = await db
        .insert(schema.cards)
        .values({
          name: args.name,
          bank: args.bank,
          network: detectNetwork(cardFirst6) || args.network,
          last4: args.last4,
          first6: cardFirst6,
          applePayLast4: args.applePayNumbers[0]?.last4 ?? null,
          applePayNumbers: JSON.stringify(
            normalizeDevices(args.applePayNumbers),
          ),
          statementDayOfMonth: args.statementDayOfMonth ?? null,
          color: args.color,
          note: args.note,
        })
        .returning({ id: schema.cards.id });
      if (!row) throw new Error("新增信用卡失敗，請再試一次");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateCard: defineAction({
    description: "更新一張信用卡的資料。",
    request: cardInput.extend({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const cardFirst6 = args.first6 ?? null;
      await db
        .update(schema.cards)
        .set({
          name: args.name,
          bank: args.bank,
          network: detectNetwork(cardFirst6) || args.network,
          last4: args.last4,
          first6: cardFirst6,
          applePayLast4: args.applePayNumbers[0]?.last4 ?? null,
          applePayNumbers: JSON.stringify(
            normalizeDevices(args.applePayNumbers),
          ),
          statementDayOfMonth: args.statementDayOfMonth ?? null,
          color: args.color,
          note: args.note,
        })
        .where(eq(schema.cards.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteCard: defineAction({
    description: "刪除一張信用卡及其優惠規則；相關簽賬會保留但變成未配對卡。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.cards).where(eq(schema.cards.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  /* ------------------------------- offers ------------------------------- */

  listOffers: defineAction({
    description: "列出某張信用卡的全部優惠規則（回贈率、條件、登記狀態、來源）。",
    request: z.object({ cardId: z.number().int().positive() }),
    response: z.object({ offers: z.array(offerOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.offers)
        .where(eq(schema.offers.cardId, args.cardId))
        .orderBy(desc(schema.offers.ratePercent), asc(schema.offers.id));
      return { offers: rows.map(toOfferOut) };
    },
  }),

  createOffer: defineAction({
    description: "為一張信用卡人手新增一條優惠規則，並重新計算該卡的簽賬回贈。",
    request: offerInput.extend({ cardId: z.number().int().positive() }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.offers)
        .values({
          cardId: args.cardId,
          title: args.title,
          description: args.description,
          ratePercent: args.ratePercent ?? null,
          pointsPerUnit: args.pointsPerUnit ?? null,
          rewardUnit: args.rewardUnit,
          paymentMethods: JSON.stringify(args.paymentMethods),
          merchantKeywords: JSON.stringify(args.merchantKeywords),
          categories: JSON.stringify(args.categories),
          minMonthlySpend: args.minMonthlySpend ?? null,
          monthlyCap: args.monthlyCap ?? null,
          poolKey: args.poolKey?.trim() ? args.poolKey.trim() : null,
          poolMinSpend: args.poolMinSpend ?? null,
          poolMonthlyCap: args.poolMonthlyCap ?? null,
          requiresRegistration: args.requiresRegistration,
          registered: false,
          validFrom: args.validFrom ?? null,
          validTo: args.validTo ?? null,
          sourceUrl: args.sourceUrl ?? null,
          sourceName: args.sourceName ?? null,
          origin: "manual",
        })
        .returning({ id: schema.offers.id });
      if (!row) throw new Error("新增優惠失敗，請再試一次");
      await recomputeCardRewards(ctx, args.cardId);
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateOffer: defineAction({
    description: "更新一條優惠規則，並重新計算該卡的簽賬回贈。",
    request: offerInput.extend({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.offers)
        .where(eq(schema.offers.id, args.id));
      if (!existing) throw new Error("找不到這條優惠規則");
      await db
        .update(schema.offers)
        .set({
          title: args.title,
          description: args.description,
          ratePercent: args.ratePercent ?? null,
          pointsPerUnit: args.pointsPerUnit ?? null,
          rewardUnit: args.rewardUnit,
          paymentMethods: JSON.stringify(args.paymentMethods),
          merchantKeywords: JSON.stringify(args.merchantKeywords),
          categories: JSON.stringify(args.categories),
          minMonthlySpend: args.minMonthlySpend ?? null,
          monthlyCap: args.monthlyCap ?? null,
          poolKey: args.poolKey?.trim() ? args.poolKey.trim() : null,
          poolMinSpend: args.poolMinSpend ?? null,
          poolMonthlyCap: args.poolMonthlyCap ?? null,
          requiresRegistration: args.requiresRegistration,
          validFrom: args.validFrom ?? null,
          validTo: args.validTo ?? null,
          sourceUrl: args.sourceUrl ?? null,
          sourceName: args.sourceName ?? null,
        })
        .where(eq(schema.offers.id, args.id));
      await recomputeCardRewards(ctx, existing.cardId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteOffer: defineAction({
    description: "刪除一條優惠規則，並重新計算該卡的簽賬回贈。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.offers)
        .where(eq(schema.offers.id, args.id));
      if (!existing) throw new Error("找不到這條優惠規則");
      await db.delete(schema.offers).where(eq(schema.offers.id, args.id));
      await recomputeCardRewards(ctx, existing.cardId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setOfferRegistered: defineAction({
    description: "標記一條優惠為已登記（可連同登記編號一併記錄）或未登記，並重新計算該卡的簽賬回贈。未登記者，引擎唔會計算該優惠嘅回贈。",
    request: z.object({
      id: z.number().int().positive(),
      registered: z.boolean(),
      /** 登記時得到的編號，作登記紀錄；標記未登記時會一併清除。 */
      registrationRef: z.string().trim().max(120).nullable().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.offers)
        .where(eq(schema.offers.id, args.id));
      if (!existing) throw new Error("找不到這條優惠規則");
      await db
        .update(schema.offers)
        .set({
          registered: args.registered,
          registrationRef: args.registered
            ? (args.registrationRef ?? existing.registrationRef)
            : null,
        })
        .where(eq(schema.offers.id, args.id));
      await recomputeCardRewards(ctx, existing.cardId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listAllOffers: defineAction({
    description: "優惠總覽：一次過列出全部信用卡嘅全部優惠規則，連同指定月份每條優惠嘅相關簽賬（喺嗰張卡、又符合該優惠付款方式／商戶／類別／有效期條件嘅簽賬，標明係咪真係由呢條優惠賺到回贈）、今個月經呢條優惠賺到嘅回贈、每月門檻進度（共用池用共用門檻同全卡本月港幣簽賬判斷）同共用上限已用量，俾優惠頁篩選同爆開明細用。",
    request: z.object({ month: monthStr }),
    response: listAllOffersResponse,
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof listAllOffersResponse>> {
      const db = ctx.db<typeof schema>();
      const allCards = await db
        .select()
        .from(schema.cards)
        .orderBy(asc(schema.cards.id));
      const cardById = new Map(allCards.map((c) => [c.id, c]));
      const allOffers = await db
        .select()
        .from(schema.offers)
        .orderBy(asc(schema.offers.cardId), desc(schema.offers.ratePercent), asc(schema.offers.id));
      const offerById = new Map(allOffers.map((o) => [o.id, o]));
      const monthTxns = (await db.select().from(schema.transactions))
        .filter((t) => t.date.startsWith(args.month))
        .sort((a, b) =>
          a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1,
        );

      // The monthly gate is judged on the card's total HKD spend that
      // month (the same figure evaluateOffers uses).
      const cardMonthSpendHkd = new Map<number, number>();
      for (const t of monthTxns) {
        if (t.cardId != null && t.currency === "HKD") {
          cardMonthSpendHkd.set(
            t.cardId,
            (cardMonthSpendHkd.get(t.cardId) ?? 0) + t.amount,
          );
        }
      }
      // Shared-pool cap usage this month: sum of the rewards actually
      // paid by offers in each pool (the engine enforces the caps when
      // scoring, so stored rewards are the real consumption).
      const poolUsed = new Map<string, number>();
      for (const t of monthTxns) {
        if (t.matchedOfferId == null || t.rewardAmount == null) continue;
        const winner = offerById.get(t.matchedOfferId);
        if (!winner?.poolKey || winner.poolMonthlyCap == null) continue;
        const key = `${winner.cardId}|${winner.poolKey}|${winner.rewardUnit}`;
        poolUsed.set(key, (poolUsed.get(key) ?? 0) + t.rewardAmount);
      }

      const offers: z.infer<typeof allOfferOut>[] = [];
      for (const o of allOffers) {
        const card = cardById.get(o.cardId);
        const related = monthTxns.filter(
          (t) => t.cardId === o.cardId && offerMatches(o, t),
        );
        let earnedAmount = 0;
        let earnedValue = 0;
        let relatedSpendHkd = 0;
        const txns: z.infer<typeof offerMonthTxn>[] = related.map((t) => {
          if (t.currency === "HKD") relatedSpendHkd += t.amount;
          const earned = t.matchedOfferId === o.id;
          if (earned && t.rewardAmount != null && t.rewardUnit) {
            earnedAmount += t.rewardAmount;
            earnedValue += rewardValueHkd(t.rewardUnit, t.rewardAmount);
          }
          return {
            transactionId: t.id,
            date: t.date,
            merchant: t.merchant,
            amount: t.amount,
            currency: t.currency,
            paymentMethod: t.paymentMethod,
            category: t.category,
            status: earned
              ? "earned"
              : t.matchedOfferId != null
                ? "other_offer"
                : "no_reward",
            matchedOfferTitle:
              t.matchedOfferId != null
                ? (offerById.get(t.matchedOfferId)?.title ?? null)
                : null,
            rewardAmount: t.rewardAmount,
            rewardUnit: t.rewardUnit,
            rewardValueHkd:
              t.rewardAmount != null && t.rewardUnit
                ? round2(rewardValueHkd(t.rewardUnit, t.rewardAmount))
                : null,
            rewardNote: t.rewardNote,
          };
        });
        const gateThreshold =
          o.poolKey && o.poolMinSpend != null
            ? o.poolMinSpend
            : o.minMonthlySpend;
        const gateProgress = round2(cardMonthSpendHkd.get(o.cardId) ?? 0);
        offers.push({
          ...toOfferOut(o),
          cardName: card?.name ?? "",
          cardColor: card?.color ?? "#0c3b2e",
          transactions: txns,
          relatedCount: txns.length,
          relatedSpendHkd: round2(relatedSpendHkd),
          earnedRewardAmount: round2(earnedAmount),
          earnedRewardValueHkd: round2(earnedValue),
          gateThresholdHkd: gateThreshold,
          gateProgressHkd: gateProgress,
          gateMet:
            gateThreshold == null ? null : gateProgress >= gateThreshold,
          poolCapUsed:
            o.poolKey && o.poolMonthlyCap != null
              ? round2(
                  poolUsed.get(`${o.cardId}|${o.poolKey}|${o.rewardUnit}`) ??
                    0,
                )
              : null,
        });
      }
      return { month: args.month, offers };
    },
  }),

  applyKnownSharedPools: defineAction({
    description: "把已知嘅共用門檻／共用總帽套落現有優惠行並重新計回贈：中銀 BOC Cheers 餐飲／寵物與外幣 10X 優惠共用每月 HK$5,000 合併門檻、個別上限改返 100,000／250,000 分（兼清走重複嘅 4% ratePercent，改以每 $1 賺 10 分計）、三類合共總上限 300,000 分；恒生 MMPOWER 加碼類別共用每月 HK$3,000 門檻同 $500 總上限。冪等，重複執行唔會重複改動。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      updatedOffers: z.number(),
      cardsFixed: z.number(),
    }),
    async handler(
      ctx,
    ): Promise<{ ok: boolean; updatedOffers: number; cardsFixed: number }> {
      const db = ctx.db<typeof schema>();
      const allCards = await db.select().from(schema.cards);
      const allOffers = await db.select().from(schema.offers);
      let updatedOffers = 0;
      const fixedCards = new Set<number>();

      for (const card of allCards) {
        const mine = allOffers.filter((o) => o.cardId === card.id);
        const isCheers = /cheers/i.test(card.name);
        const isMmpower = /mmpower/i.test(card.name);
        if (!isCheers && !isMmpower) continue;
        for (const o of mine) {
          const patch: Partial<{
            poolKey: string;
            poolMinSpend: number;
            poolMonthlyCap: number;
            minMonthlySpend: number;
            monthlyCap: number;
            ratePercent: number | null;
          }> = {};
          if (isCheers) {
            // Any Cheers 積分 offer stored with BOTH a ratePercent and
            // a pointsPerUnit (the researched rows carry the %-equivalent
            // alongside the points rate, e.g. base 0.4% + 1 point/$1)
            // must be driven by pointsPerUnit — the engine prefers
            // ratePercent, which would pay the % figure AS points.
            const isPointsOffer =
              o.pointsPerUnit != null && o.rewardUnit.includes("積分");
            if (isPointsOffer && o.ratePercent != null) {
              patch.ratePercent = null;
            }
            // The core 10X points offers: points-based earning well
            // above the base rate. 狂賞派／狂賞飛 are separate
            // percentage promotions and are NOT part of this pool.
            const isCorePoints =
              o.pointsPerUnit != null &&
              o.pointsPerUnit >= 8 &&
              o.rewardUnit.includes("積分") &&
              !o.title.includes("狂賞");
            if (isCorePoints) {
              const cats = parseArr(o.categories);
              const methods = parseArr(o.paymentMethods);
              const textBlob = `${o.title} ${o.description}`;
              const isForeign =
                cats.includes("海外簽賬") ||
                methods.includes("overseas") ||
                textBlob.includes("外幣");
              const isDining =
                cats.includes("餐飲") ||
                textBlob.includes("餐飲") ||
                textBlob.includes("寵物");
              if (!isForeign && !isDining) {
                if (patch.ratePercent === undefined) continue;
              } else {
                patch.poolKey = "boc-cheers-10x";
                patch.poolMinSpend = 5000;
                patch.poolMonthlyCap = 300000;
                patch.minMonthlySpend = 5000;
                // Per the terms: dining+pet capped at 100,000 points
                // per month, foreign at 250,000 points per month. The
                // researched rows stored the HKD-equivalent caps
                // (400 / 1,000) instead — rewrite them in points.
                patch.monthlyCap = isForeign ? 250000 : 100000;
                patch.ratePercent = null;
              }
            } else if (patch.ratePercent === undefined) {
              continue;
            }
          } else {
            // MMPOWER: the registered bonus categories (指定商戶／
            // 網上娛樂／網上服飾／網上零售／海外) share one HK$3,000
            // gate and one $500 +FUN Dollars monthly cap. The base
            // 0.4% rule needs no registration and stays out of the pool.
            if (!o.requiresRegistration) continue;
            patch.poolKey = "mmpower-bonus";
            patch.poolMinSpend = 3000;
            patch.poolMonthlyCap = 500;
            patch.minMonthlySpend = 3000;
            patch.monthlyCap = 500;
          }
          const differs = (
            Object.keys(patch) as (keyof typeof patch)[]
          ).some((k) => o[k] !== patch[k]);
          if (!differs) continue;
          await db
            .update(schema.offers)
            .set(patch)
            .where(eq(schema.offers.id, o.id));
          updatedOffers += 1;
          fixedCards.add(card.id);
        }
      }
      for (const cardId of fixedCards) {
        await recomputeCardRewards(ctx, cardId);
      }
      if (updatedOffers > 0) ctx.invalidateQueries();
      return { ok: true, updatedOffers, cardsFixed: fixedCards.size };
    },
  }),

  researchOffers: defineAction({
    description: "啟動背景研究：查閱發卡銀行官方網頁，找出這張卡現行優惠、條件和登記要求，結果經 saveResearchedOffers 存入。",
    request: z.object({ cardId: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [card] = await db
        .select()
        .from(schema.cards)
        .where(eq(schema.cards.id, args.cardId));
      if (!card) throw new Error("找不到這張信用卡");
      const result = await ctx.agent.spawnTask(
        [
          `Research the current credit-card offers and reward programme for this Hong Kong credit card: 「${card.name}」${card.bank ? ` issued by ${card.bank}` : ""}${card.network ? ` (${card.network})` : ""}.`,
          "Use the issuing bank's official website and official promotion / terms pages as primary sources; reputable Hong Kong credit-card comparison sites may supplement. Do not invent rates, dates or conditions — only report what a source page actually states, and keep each source URL verbatim.",
          "For every distinct offer or earning rule you find (base earning rate, category bonuses, merchant-specific offers such as extra rebate at Amazon or other named merchants, online / Apple Pay / mobile-payment specific offers, welcome offers excluded), capture: title, a short description in Traditional Chinese, the cashback-equivalent ratePercent (e.g. 5 for 5%) or pointsPerUnit for points/miles programmes, the rewardUnit (e.g. 現金回贈, +FUN Dollars, 里數, 積分), which payment methods it requires (any / online / apple_pay / in_store / overseas), merchant keywords when it only applies at named merchants, spending categories when it only applies to certain categories (MCC-style, e.g. 網上購物, 餐飲, 超市, 海外簽賬), any monthly minimum spend to qualify (minMonthlySpend, HKD), any monthly reward cap (monthlyCap), whether the cardholder must register/enrol to earn it (requiresRegistration), and validity dates if stated. IMPORTANT — shared thresholds and caps: when the terms state that several categories/offers share ONE monthly minimum-spend requirement (the month's combined eligible spending unlocks all of them) or ONE combined monthly reward cap on top of per-category caps, give every offer in that group the same poolKey (a short slug you choose, e.g. boc-cheers-10x), the shared threshold as poolMinSpend and the shared combined cap as poolMonthlyCap, while keeping each offer's own cap in monthlyCap. Example: BOC Cheers Visa Infinite — dining/pet and foreign-currency 10X offers share one HK$5,000 monthly gate (poolMinSpend 5000) and one 300,000-point combined monthly cap (poolMonthlyCap 300000), with individual caps of 100,000 and 250,000 points. Hang Seng MMPOWER bonus categories share one HK$3,000 gate and one $500 monthly cap the same way.",
          `Then save everything by calling this Space's saveResearchedOffers action with cardId ${card.id} and found=true. If you cannot identify the card or find any official information, call saveResearchedOffers with cardId ${card.id}, found=false and an empty offers list instead of guessing.`,
        ].join("\n\n"),
        {
          expectsAction: "saveResearchedOffers",
          dedupeKey: `offers-research-${card.id}`,
        },
      );
      if (!result.ok) {
        await db
          .update(schema.cards)
          .set({ researchStatus: "failed" })
          .where(eq(schema.cards.id, card.id));
        throw new Error("未能啟動優惠研究，請稍後再試");
      }
      await db
        .update(schema.cards)
        .set({ researchStatus: "researching" })
        .where(eq(schema.cards.id, card.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveResearchedOffers: defineAction({
    description: "由優惠研究任務呼叫：把研究到的優惠規則存入指定信用卡（保留同名優惠的已登記狀態），並重新計算回贈。",
    request: z.object({
      cardId: z.number().int().positive(),
      found: z.boolean(),
      offers: z
        .array(
          offerInput.extend({
            registered: z.boolean().default(false),
          }),
        )
        .max(40),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [card] = await db
        .select()
        .from(schema.cards)
        .where(eq(schema.cards.id, args.cardId));
      if (!card) throw new Error("找不到這張信用卡");
      if (!args.found) {
        await db
          .update(schema.cards)
          .set({ researchStatus: "failed" })
          .where(eq(schema.cards.id, card.id));
        ctx.invalidateQueries();
        return { ok: true };
      }
      const previous = await db
        .select()
        .from(schema.offers)
        .where(
          and(
            eq(schema.offers.cardId, card.id),
            eq(schema.offers.origin, "researched"),
          ),
        );
      const registeredByTitle = new Map(
        previous.map((o) => [o.title, o.registered]),
      );
      const registrationRefByTitle = new Map(
        previous.map((o) => [o.title, o.registrationRef]),
      );
      await db
        .delete(schema.offers)
        .where(
          and(
            eq(schema.offers.cardId, card.id),
            eq(schema.offers.origin, "researched"),
          ),
        );
      for (const o of args.offers) {
        await db.insert(schema.offers).values({
          cardId: card.id,
          title: o.title,
          description: o.description,
          ratePercent: o.ratePercent ?? null,
          pointsPerUnit: o.pointsPerUnit ?? null,
          rewardUnit: o.rewardUnit,
          paymentMethods: JSON.stringify(o.paymentMethods),
          merchantKeywords: JSON.stringify(o.merchantKeywords),
          categories: JSON.stringify(o.categories),
          minMonthlySpend: o.minMonthlySpend ?? null,
          monthlyCap: o.monthlyCap ?? null,
          poolKey: o.poolKey?.trim() ? o.poolKey.trim() : null,
          poolMinSpend: o.poolMinSpend ?? null,
          poolMonthlyCap: o.poolMonthlyCap ?? null,
          requiresRegistration: o.requiresRegistration,
          registered: o.registered || (registeredByTitle.get(o.title) ?? false),
          registrationRef:
            o.registered || (registeredByTitle.get(o.title) ?? false)
              ? (registrationRefByTitle.get(o.title) ?? null)
              : null,
          validFrom: o.validFrom ?? null,
          validTo: o.validTo ?? null,
          sourceUrl: o.sourceUrl ?? null,
          sourceName: o.sourceName ?? null,
          origin: "researched",
        });
      }
      await db
        .update(schema.cards)
        .set({ researchStatus: "done", researchedAt: new Date() })
        .where(eq(schema.cards.id, card.id));
      await recomputeCardRewards(ctx, card.id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  /* ---------------------------- transactions ---------------------------- */

  listTransactionMonths: defineAction({
    description: "列出實際有簽賬記錄嘅月份（YYYY-MM，新到舊），俾各頁嘅月份篩選下拉用；冇簽賬就回空清單。",
    request: z.object({}),
    response: z.object({ months: z.array(z.string()) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ date: schema.transactions.date })
        .from(schema.transactions);
      const months = [...new Set(rows.map((r) => r.date.slice(0, 7)))].sort(
        (a, b) => (a < b ? 1 : a > b ? -1 : 0),
      );
      return { months };
    },
  }),

  listTransactions: defineAction({
    description: "列出簽賬記錄，可按月份、信用卡、商戶／名稱文字搜尋（search，唔分大小寫，子字串配對商戶名、備註同外幣幣種）、負責人（owner；ownerBlank=true 篩選負責人空白嗰啲）、類別、Claim 狀態、所屬月結單（statementId；noStatement=true 篩選未連結任何月結單嗰啲）篩選；每筆連同預計回贈、套用優惠、所屬月結單標籤同外幣原始金額／幣種（外幣簽賬先有）。",
    request: z.object({
      month: monthStr.optional(),
      /** Free-text search over the merchant name (and note / foreign
       *  currency), case-insensitive substring match. */
      search: z.string().trim().max(120).optional(),
      cardId: z.number().int().positive().optional(),
      /** Exact responsible-party (owner) label to keep. */
      owner: z.string().trim().max(80).optional(),
      /** True keeps only transactions whose owner is blank. */
      ownerBlank: z.boolean().optional(),
      category: z.string().trim().max(40).optional(),
      claimStatus: z.enum(["claimed", "unclaimed"]).optional(),
      /** Keep only transactions reconciled against this statement. */
      statementId: z.number().int().positive().optional(),
      /** True keeps only transactions not linked to any statement. */
      noStatement: z.boolean().optional(),
      limit: z.number().int().positive().max(500).default(200),
    }),
    response: z.object({ transactions: z.array(txnOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let rows = await db
        .select()
        .from(schema.transactions)
        .orderBy(desc(schema.transactions.date), desc(schema.transactions.id))
        .limit(args.limit);
      if (args.month) {
        rows = rows.filter((t) => t.date.startsWith(args.month as string));
      }
      if (args.search) {
        const q = args.search.toLowerCase();
        rows = rows.filter(
          (t) =>
            t.merchant.toLowerCase().includes(q) ||
            (t.note ?? "").toLowerCase().includes(q) ||
            (t.foreignCurrency ?? "").toLowerCase().includes(q),
        );
      }
      if (args.cardId) {
        rows = rows.filter((t) => t.cardId === args.cardId);
      }
      if (args.ownerBlank) {
        rows = rows.filter((t) => !t.owner || !t.owner.trim());
      } else if (args.owner) {
        rows = rows.filter((t) => t.owner === args.owner);
      }
      if (args.category) {
        rows = rows.filter((t) => t.category === args.category);
      }
      if (args.claimStatus) {
        rows = rows.filter((t) => t.claimStatus === args.claimStatus);
      }
      if (args.statementId) {
        rows = rows.filter((t) => t.statementId === args.statementId);
      }
      if (args.noStatement) {
        rows = rows.filter((t) => t.statementId == null);
      }
      const { cardNames, offerTitles, statementLabels } =
        await loadNameMaps(ctx);
      const out: z.infer<typeof txnOut>[] = [];
      for (const t of rows)
        out.push(await txnToOut(ctx, t, cardNames, offerTitles, statementLabels));
      return { transactions: out };
    },
  }),

  createTransaction: defineAction({
    description: "新增一筆簽賬（可填歸屬人 owner 同分賬 splitWith／splitPercent，對方佔百分比；外幣簽賬可填 foreignAmount／foreignCurrency 記錄原始外幣金額同幣種，amount／currency 照填記賬金額）；如已指定信用卡，會即時按該卡優惠規則計算預計回贈。",
    request: z.object({
      cardId: z.number().int().positive().nullable().optional(),
      date: dateStr,
      merchant: z.string().trim().min(1, "請輸入商戶名稱").max(200),
      amount: z.number().min(-10_000_000).max(10_000_000),
      currency: z.string().trim().min(1).max(8).default("HKD"),
      ...foreignFields,
      paymentMethod: paymentMethodEnum.default("in_store"),
      category: z.string().trim().min(1).max(40).default("其他"),
      ...ownerSplitFields,
      note: z.string().max(500).default(""),
      /** Which uploaded statement this transaction belongs to, when
       *  the user assigns it by hand. */
      statementId: z.number().int().positive().nullable().optional(),
      receiptBlobKey: z.string().max(300).nullable().optional(),
      source: z.enum(["manual", "receipt", "statement"]).default("manual"),
    }),
    response: z.object({
      id: z.number(),
      rewardAmount: z.number().nullable(),
      rewardUnit: z.string().nullable(),
      rewardValueHkd: z.number().nullable(),
      rewardNote: z.string().nullable(),
      matchedOfferTitle: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.transactions)
        .values({
          cardId: args.cardId ?? null,
          date: args.date,
          merchant: args.merchant,
          amount: args.amount,
          currency: args.currency,
          ...normalizeForeign(args),
          paymentMethod: args.paymentMethod,
          category: args.category,
          ...normalizeSplit(args),
          note: args.note,
          statementId: args.statementId ?? null,
          receiptBlobKey: args.receiptBlobKey ?? null,
          source: args.source,
        })
        .returning({ id: schema.transactions.id });
      if (!row) throw new Error("新增簽賬失敗，請再試一次");
      if (args.cardId) await recomputeCardRewards(ctx, args.cardId);
      const [saved] = await db
        .select()
        .from(schema.transactions)
        .where(eq(schema.transactions.id, row.id));
      ctx.invalidateQueries();
      let matchedOfferTitle: string | null = null;
      if (saved?.matchedOfferId != null) {
        const [offer] = await db
          .select()
          .from(schema.offers)
          .where(eq(schema.offers.id, saved.matchedOfferId));
        matchedOfferTitle = offer?.title ?? null;
      }
      return {
        id: row.id,
        rewardAmount: saved?.rewardAmount ?? null,
        rewardUnit: saved?.rewardUnit ?? null,
        rewardValueHkd:
          saved?.rewardAmount != null && saved?.rewardUnit
            ? round2(rewardValueHkd(saved.rewardUnit, saved.rewardAmount))
            : null,
        rewardNote: saved?.rewardNote ?? null,
        matchedOfferTitle,
      };
    },
  }),

  updateTransaction: defineAction({
    description: "更新一筆簽賬（包括把未配對的簽賬指派到某張信用卡；外幣簽賬可改 foreignAmount／foreignCurrency 原始外幣金額同幣種），並重新計算回贈。",
    request: z.object({
      id: z.number().int().positive(),
      cardId: z.number().int().positive().nullable(),
      date: dateStr,
      merchant: z.string().trim().min(1, "請輸入商戶名稱").max(200),
      amount: z.number().min(-10_000_000).max(10_000_000),
      currency: z.string().trim().min(1).max(8).default("HKD"),
      ...foreignFields,
      paymentMethod: paymentMethodEnum.default("in_store"),
      category: z.string().trim().min(1).max(40).default("其他"),
      ...ownerSplitFields,
      note: z.string().max(500).default(""),
      /** Which uploaded statement this transaction belongs to; null
       *  clears the link. Omitted = leave the stored link untouched. */
      statementId: z.number().int().positive().nullable().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.transactions)
        .where(eq(schema.transactions.id, args.id));
      if (!existing) throw new Error("找不到這筆簽賬");
      await db
        .update(schema.transactions)
        .set({
          cardId: args.cardId,
          date: args.date,
          merchant: args.merchant,
          amount: args.amount,
          currency: args.currency,
          ...normalizeForeign(args),
          paymentMethod: args.paymentMethod,
          category: args.category,
          ...normalizeSplit(args),
          note: args.note,
          ...(args.statementId !== undefined
            ? { statementId: args.statementId }
            : {}),
          matchedOfferId: null,
          rewardAmount: null,
          rewardUnit: null,
          rewardNote: null,
        })
        .where(eq(schema.transactions.id, args.id));
      if (existing.cardId && existing.cardId !== args.cardId) {
        await recomputeCardRewards(ctx, existing.cardId);
      }
      if (args.cardId) await recomputeCardRewards(ctx, args.cardId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteTransaction: defineAction({
    description: "刪除一筆簽賬，並重新計算該卡的回贈（月上限會釋放）。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.transactions)
        .where(eq(schema.transactions.id, args.id));
      if (!existing) throw new Error("找不到這筆簽賬");
      await db
        .delete(schema.transactions)
        .where(eq(schema.transactions.id, args.id));
      if (existing.cardId) await recomputeCardRewards(ctx, existing.cardId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setTransactionClaimed: defineAction({
    description: "標記一筆簽賬啲錢 claim 返未：claimed=true 設為已 Claim（記低時間），false 退回未 Claim。",
    request: z.object({
      id: z.number().int().positive(),
      claimed: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.transactions)
        .where(eq(schema.transactions.id, args.id));
      if (!existing) throw new Error("找不到這筆簽賬");
      await db
        .update(schema.transactions)
        .set({
          claimStatus: args.claimed ? "claimed" : "unclaimed",
          claimedAt: args.claimed ? new Date() : null,
        })
        .where(eq(schema.transactions.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  markPersonClaimed: defineAction({
    description: "一次過將某個負責人（歸屬人，或者分賬對象）名下所有未 Claim 嘅簽賬標記為已 Claim，方便逐個人結清。傳 month 就只標嗰個月，唔傳就全部月份都標。可以傳 cardId 只標記某張信用卡嘅簽賬（收錢總結頁揀咗卡嗰陣用）；唔傳就所有卡都標。",
    request: z.object({
      month: monthStr.optional(),
      person: z.string().trim().min(1).max(80),
      cardId: z.number().int().positive().optional(),
    }),
    response: z.object({ ok: z.boolean(), updated: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = (await db.select().from(schema.transactions)).filter(
        (t) =>
          (!args.month || t.date.startsWith(args.month)) &&
          (!args.cardId || t.cardId === args.cardId) &&
          t.claimStatus !== "claimed" &&
          ((t.owner || "自己") === args.person || t.splitWith === args.person),
      );
      const now = new Date();
      let updated = 0;
      for (const t of rows) {
        await db
          .update(schema.transactions)
          .set({ claimStatus: "claimed", claimedAt: now })
          .where(eq(schema.transactions.id, t.id));
        updated += 1;
      }
      ctx.invalidateQueries();
      return { ok: true, updated };
    },
  }),

  bulkUpdateTransactions: defineAction({
    description: "批量更新多筆簽賬的屬性：只更新有提供的欄位——所屬信用卡（cardId，傳 null 即改為未配對）、負責人（owner）、分賬對象／百分比、類別、付款方式、Claim 狀態、所屬月結單（statementId，傳 null 即清除連結）。改信用卡、類別或付款方式會重新計算受影響信用卡（舊卡同新卡都要）的回贈。",
    request: z.object({
      ids: z.array(z.number().int().positive()).min(1).max(300),
      /** Move every selected transaction to this card (null =
       *  unassign). Changing the card re-scores rewards on both the
       *  old and the new card. */
      cardId: z.number().int().positive().nullable().optional(),
      owner: z.string().trim().min(1).max(60).optional(),
      splitWith: z.string().trim().max(60).nullable().optional(),
      splitPercent: z.number().min(0).max(100).nullable().optional(),
      category: z.string().trim().min(1).max(40).optional(),
      paymentMethod: paymentMethodEnum.optional(),
      claimStatus: z.enum(["claimed", "unclaimed"]).optional(),
      statementId: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({ ok: z.boolean(), updated: z.number() }),
    async handler(ctx, args) {
      const hasChange =
        args.cardId !== undefined ||
        args.owner !== undefined ||
        args.splitWith !== undefined ||
        args.splitPercent !== undefined ||
        args.category !== undefined ||
        args.paymentMethod !== undefined ||
        args.claimStatus !== undefined ||
        args.statementId !== undefined;
      if (!hasChange) {
        throw new Error("未有指定要更新的欄位");
      }
      if (
        args.splitWith !== undefined &&
        args.splitWith !== null &&
        args.splitWith.trim() &&
        args.splitPercent == null
      ) {
        throw new Error(
          "設定分賬對象時，要同時提供對方佔嘅百分比",
        );
      }
      const db = ctx.db<typeof schema>();
      const rows = (await db.select().from(schema.transactions)).filter(
        (t) => args.ids.includes(t.id),
      );
      const now = new Date();
      const affectedCards = new Set<number>();
      let updated = 0;
      for (const t of rows) {
        const patch: Partial<TxnRow> = {};
        if (args.cardId !== undefined) {
          patch.cardId = args.cardId;
          // The stored reward belongs to the old card's offers; clear
          // it here and let the re-score below recompute it against
          // the new card (or leave it cleared when unassigning).
          patch.matchedOfferId = null;
          patch.rewardAmount = null;
          patch.rewardUnit = null;
          patch.rewardNote = null;
          if (args.cardId != null) affectedCards.add(args.cardId);
        }
        if (args.owner !== undefined) patch.owner = args.owner;
        if (
          args.splitWith !== undefined ||
          args.splitPercent !== undefined
        ) {
          const splitWith =
            args.splitWith !== undefined ? args.splitWith : t.splitWith;
          const splitPercent =
            args.splitPercent !== undefined
              ? args.splitPercent
              : t.splitPercent;
          const normalized = normalizeSplit({
            owner: t.owner,
            splitWith,
            splitPercent,
          });
          patch.splitWith = normalized.splitWith;
          patch.splitPercent = normalized.splitPercent;
        }
        if (args.category !== undefined) patch.category = args.category;
        if (args.paymentMethod !== undefined)
          patch.paymentMethod = args.paymentMethod;
        if (args.claimStatus !== undefined) {
          patch.claimStatus = args.claimStatus;
          patch.claimedAt =
            args.claimStatus === "claimed" ? (t.claimedAt ?? now) : null;
        }
        if (args.statementId !== undefined)
          patch.statementId = args.statementId;
        await db
          .update(schema.transactions)
          .set(patch)
          .where(eq(schema.transactions.id, t.id));
        if (t.cardId != null) affectedCards.add(t.cardId);
        updated += 1;
      }
      if (
        args.cardId !== undefined ||
        args.category !== undefined ||
        args.paymentMethod !== undefined
      ) {
        for (const cardId of affectedCards) {
          await recomputeCardRewards(ctx, cardId);
        }
      }
      ctx.invalidateQueries();
      return { ok: true, updated };
    },
  }),

  /* ------------------------------ receipts ------------------------------ */

  analyzeReceipt: defineAction({
    description: "讀取收據相片：抽取商戶、日期、金額、付款方式和收據上的卡號頭 6 位及尾 4 位（未必齊全）；外幣收據如果同時印有原始外幣金額同記賬金額，會另外抽出 foreignAmount／foreignCurrency，收據本身就係外幣嗰陣，抽到嘅金額本身即係外幣金額，會照樣填入外幣欄。再對照已記錄信用卡自動配對——實體卡號用收據有嘅數字對（頭 6 位／尾 4 位），Apple Pay 裝置號碼只對尾 4 位（其頭幾位同實體卡唔同）；只要得一張卡對得上就直接配對，兩張或以上先留俾用戶揀。",
    request: z.object({
      image: z.object({
        dataBase64: z.string().min(1).max(20_000_000),
        mimeType: z.string(),
      }),
    }),
    response: z.object({
      receiptBlobKey: z.string(),
      merchant: z.string().nullable(),
      date: z.string().nullable(),
      amount: z.number().nullable(),
      currency: z.string().nullable(),
      /** Original foreign-currency amount + currency read off the
       *  receipt, for prefilling the transaction's foreign fields. */
      foreignAmount: z.number().nullable(),
      foreignCurrency: z.string().nullable(),
      paymentMethod: paymentMethodEnum.nullable(),
      cardLast4: z.string().nullable(),
      cardFirst6: z.string().nullable(),
      matchedCardId: z.number().nullable(),
      matchedCardName: z.string().nullable(),
      matchType: z.enum(["physical", "apple_pay"]).nullable(),
      matchedDeviceLabel: z.string().nullable(),
      /** True when two or more different cards matched the receipt's
       *  digits, so the receipt was deliberately left unmatched. */
      matchAmbiguous: z.boolean(),
    }),
    async handler(ctx, args) {
      if (
        args.image.mimeType !== "image/jpeg" &&
        args.image.mimeType !== "image/png"
      ) {
        throw new Error("收據相片只支援 JPEG 或 PNG 格式");
      }
      const blobKey = `receipts/${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const bytes = Buffer.from(args.image.dataBase64, "base64");
      await ctx.blobs.put(blobKey, bytes, { contentType: args.image.mimeType });

      let extracted: {
        merchant: string | null;
        date: string | null;
        amount: number | null;
        currency: string | null;
        foreign_amount: number | null;
        foreign_currency: string | null;
        payment_method: string | null;
        card_last4: string | null;
        card_first6: string | null;
      };
      try {
        extracted = await ctx.inference.complete(
          "Read this payment receipt carefully and extract its fields. card_last4 is the last 4 digits of the card number printed on the receipt — note that Apple Pay receipts show the device account number, which is different from the physical card number; report whichever 4 digits the receipt shows. card_first6 is the first 6 digits of that same card number when the receipt prints them (some receipts show a partially masked number such as 123456 **** **** 7890 or 123456******7890); report null when the receipt only shows the last 4 digits. payment_method: report apple_pay if the receipt says Apple Pay, online if it is an online order confirmation, overseas if the transaction is clearly outside the receipt's home country, otherwise in_store. currency as an ISO code like HKD, JPY, USD. Foreign currency: amount/currency are the receipt's total (the charged amount when the receipt shows one). If the receipt ALSO shows the original foreign-currency amount in a different currency (e.g. a JPY total alongside an HKD charged amount), report that original amount as foreign_amount and its ISO code as foreign_currency; otherwise report both as null.",
          {
            schema: z.object({
              merchant: z.string().nullable(),
              date: z.string().nullable(),
              amount: z.number().nullable(),
              currency: z.string().nullable(),
              foreign_amount: z.number().nullable(),
              foreign_currency: z.string().nullable(),
              payment_method: paymentMethodEnum.nullable(),
              card_last4: z.string().nullable(),
              card_first6: z.string().nullable(),
            }),
            images: [
              {
                dataBase64: args.image.dataBase64,
                mimeType: args.image.mimeType,
              },
            ],
          },
        );
      } catch (e) {
        if (InferenceSchemaError.is(e)) {
          throw new Error("讀取收據失敗，相片可能太模糊，請重拍或人手輸入");
        }
        throw e;
      }

      const db = ctx.db<typeof schema>();
      let matchedCardId: number | null = null;
      let matchedCardName: string | null = null;
      let matchType: "physical" | "apple_pay" | null = null;
      let matchedDeviceLabel: string | null = null;
      let matchAmbiguous = false;
      const last4Found = extracted.card_last4?.replace(/\D/g, "").slice(-4);
      const first6Digits = extracted.card_first6?.replace(/\D/g, "") ?? "";
      const first6Found =
        first6Digits.length >= 6 ? first6Digits.slice(0, 6) : null;
      const hasLast4 = last4Found != null && last4Found.length === 4;
      if (hasLast4 || first6Found != null) {
        const allCards = await db.select().from(schema.cards);
        // A receipt may show only the first 6, only the last 4, or both.
        // Score each stored number against whatever digits the receipt
        // actually has: each side that positively matches adds 1; a side
        // the receipt shows but the stored number contradicts rules that
        // number out (score 0). A stored number with no stored first-6
        // simply cannot score on the first-6 side. Then: if exactly one
        // card has any surviving candidate, trust it outright — the best
        // score only decides WHICH number of that card matched (physical
        // vs which device), never whether the card matches. Only when two
        // or more different cards match does it stay unmatched for the
        // user to pick.
        type Candidate = {
          card: (typeof allCards)[number];
          type: "physical" | "apple_pay";
          deviceLabel: string | null;
          score: number;
        };
        const scoreNumber = (
          storedLast4: string,
          storedFirst6: string | null,
        ): number => {
          let score = 0;
          if (hasLast4) {
            if (storedLast4 !== last4Found) return 0;
            score += 1;
          }
          if (first6Found != null && storedFirst6 != null) {
            if (storedFirst6 !== first6Found) return 0;
            score += 1;
          }
          return score;
        };
        const candidates: Candidate[] = [];
        for (const c of allCards) {
          const physicalScore = scoreNumber(c.last4, c.first6);
          if (physicalScore > 0) {
            candidates.push({
              card: c,
              type: "physical",
              deviceLabel: null,
              score: physicalScore,
            });
          }
          for (const d of parseDeviceNumbers(c.applePayNumbers)) {
            // Apple Pay device numbers are matched on the last 4 digits
            // ONLY: their leading digits are assigned by Apple and
            // differ from the physical card's first 6, so a receipt's
            // first-6 must never rule a device number in or out.
            const deviceScore = hasLast4 && d.last4 === last4Found ? 1 : 0;
            if (deviceScore > 0) {
              candidates.push({
                card: c,
                type: "apple_pay",
                deviceLabel: d.label || null,
                score: deviceScore,
              });
            }
          }
        }
        const matchedCards = new Set(candidates.map((x) => x.card.id));
        matchAmbiguous = matchedCards.size > 1;
        if (matchedCards.size === 1) {
          const best = Math.max(...candidates.map((x) => x.score));
          const w = candidates.find((x) => x.score === best);
          if (w) {
            matchedCardId = w.card.id;
            matchedCardName = w.card.name;
            matchType = w.type;
            matchedDeviceLabel = w.deviceLabel;
          }
        }
      }

      // Foreign pair for the form: the explicitly-read foreign
      // amount wins; otherwise, when the receipt total itself is in
      // a non-HKD currency, that total IS the foreign amount.
      const receiptForeign = normalizeForeign({
        foreignAmount: extracted.foreign_amount,
        foreignCurrency: extracted.foreign_currency,
      });
      const selfForeign =
        receiptForeign.foreignAmount == null &&
        extracted.currency &&
        extracted.currency.toUpperCase() !== "HKD" &&
        extracted.amount != null
          ? normalizeForeign({
              foreignAmount: extracted.amount,
              foreignCurrency: extracted.currency,
            })
          : receiptForeign;

      return {
        receiptBlobKey: blobKey,
        merchant: extracted.merchant,
        date:
          extracted.date && /^\d{4}-\d{2}-\d{2}$/.test(extracted.date)
            ? extracted.date
            : null,
        amount: extracted.amount,
        currency: extracted.currency,
        foreignAmount: selfForeign.foreignAmount,
        foreignCurrency: selfForeign.foreignCurrency,
        paymentMethod: (extracted.payment_method ??
          null) as z.infer<typeof paymentMethodEnum> | null,
        cardLast4: last4Found && last4Found.length === 4 ? last4Found : null,
        cardFirst6: first6Found,
        matchedCardId,
        matchedCardName,
        matchType,
        matchedDeviceLabel,
        matchAmbiguous,
      };
    },
  }),

  /* ----------------------------- statements ----------------------------- */

  uploadStatement: defineAction({
    description: "上載月結單（PDF、相片或 CSV）：抽取每行交易（月結單行如果有印原始外幣金額／幣種，會一併抽出存入該行，匯入或對數嗰陣帶入簽賬嘅外幣欄），自動和已記錄的簽賬對數，回傳對到的數目。CSV 用固定 7 欄格式（card_first6, card_last4, transaction_date, merchant, currency, amount, hkd_amount）直接解析，唔經影像讀取：每行嘅結算金額係 hkd_amount（幣種 HKD），原幣 amount/currency 帶入外幣欄；CSV 如果全部行都係同一組頭 6 尾 4 卡號，會自動對返已記錄嘅信用卡（用戶冇另外揀卡嗰陣），對唔到就唔會估，留返俾用戶喺月結單度揀卡；CSV 冇出單日期，用戶冇填嗰陣會用最遲一筆交易日期推斷並標明 statementDateInferred。PDF 如果冇文字層（掃描影像），會自動將每一頁轉做圖片再用影像讀取，同上載相片一樣處理。同時記錄月結單嘅出單日期（用戶喺上載時填咗就用佢嗰個，冇填就嘗試喺月結單內容自動讀出；讀唔到就留空等用戶之後補填）：出單日期會存喺月結單上，佢嘅日子（每月幾號）會記低喺張卡度，用嚟推算下個月同一日出下一期月結單、再加兩日就係要去 check 月結單嘅提醒日。亦會記錄月結單上嘅實際回贈（積分／里數／現金回贈）：用戶上載時入咗就用佢嗰個，冇入就嘗試喺月結單嘅回贈摘要自動讀出今期賺取總數；之後系統會同已連結簽賬嘅計算回贈自動對數，有出入會標示。掃描版 PDF 係逐頁轉圖逐頁讀：一頁讀唔到只會跳過嗰頁並喺結果標明（pdfPagesFailed），唔會拖冧成份；任何解析錯誤都唔會令上載成個失敗 — 檔案會照保存，月結單會標示做解析失敗並寫明死喺邊個階段，等用戶之後跟進。PDF 內容傳去抽取文字／轉圖嗰陣會斬開做細段分段傳送，大到幾 MB 嘅掃描月結單都唔會撞到傳輸上限；解析失敗嘅月結單之後可以喺月結單頁用「重新解析」對住已保存嘅檔案再跑過（reparseStatement），唔使重新上載。",
    request: z.object({
      cardId: z.number().int().positive().nullable().optional(),
      label: z.string().max(120).default(""),
      /** Statement issue date (出單日期), YYYY-MM-DD, when the user
       *  enters it at upload; otherwise auto-extracted from the
       *  statement content, else left null for later correction. */
      statementDate: dateStr.nullable().optional(),
      /** Actual rewards printed on the statement for this period
       *  (今期實際積分／里數／回贈), entered by the user at upload.
       *  When omitted/empty, the server tries to read the earned
       *  totals from the statement's reward summary instead. */
      actualRewards: z.array(actualRewardEntry).max(8).optional(),
      file: z.object({
        dataBase64: z.string().min(1).max(40_000_000),
        mimeType: z.string(),
        filename: z.string().max(200).default(""),
      }),
    }),
    response: z.object({
      statementId: z.number(),
      status: z.string(),
      lineCount: z.number(),
      matchedCount: z.number(),
      errorNote: z.string().nullable(),
      /** The recorded statement issue date, when known. */
      statementDate: z.string().nullable(),
      /** Projected next statement date (same day next month) and the
       *  check-reminder date (next statement date + 2 days). */
      nextStatementDate: z.string().nullable(),
      checkDate: z.string().nullable(),
      /** Actual rewards recorded for this statement (user-entered,
       *  or auto-read from the statement's reward summary). */
      actualRewards: z.array(actualRewardEntry),
      /** Calculated-vs-actual reward verification for this statement. */
      verification: rewardVerificationOut,
      /** True when the uploaded PDF had no text layer and was read
       *  by rendering its pages to images (vision OCR) instead. */
      viaScannedImages: z.boolean(),
      /** For a scanned PDF: total pages in the file and how many of
       *  them were rendered and read (rendering is capped). */
      pdfPageCount: z.number(),
      pdfPagesRead: z.number(),
      /** Pages inside the read range that could not be read (render
       *  or OCR failed for that page only). Those pages' lines are
       *  missing from the result even when the upload as a whole is
       *  marked parsed, so the client warns about them explicitly. */
      pdfPagesFailed: z.number(),
      /** The card this statement ended up attached to: the user's
       *  own pick when given, otherwise — for CSV uploads — the
       *  recorded card whose first-6 + last-4 match the CSV's card
       *  columns. Null when no card could be determined (the user
       *  assigns one afterwards, exactly as before). */
      resolvedCardId: z.number().nullable(),
      resolvedCardName: z.string().nullable(),
      /** True when statementDate was inferred (CSV upload with no
       *  user-entered date: the latest transaction date in the
       *  file) rather than read off the statement or entered. */
      statementDateInferred: z.boolean(),
      /** CSV uploads only: data rows skipped because a required
       *  field could not be parsed. 0 for PDF / photo uploads. */
      csvSkippedRows: z.number(),
    }),
    privileged: [Contracts.extractPdfText, Contracts.renderPdfPages],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const isPdf = args.file.mimeType === "application/pdf";
      const isImage =
        args.file.mimeType === "image/jpeg" ||
        args.file.mimeType === "image/png";
      const isCsv =
        args.file.mimeType === "text/csv" ||
        args.file.mimeType === "application/csv" ||
        args.file.filename.toLowerCase().endsWith(".csv");
      if (!isPdf && !isImage && !isCsv) {
        throw new Error("月結單只支援 PDF、JPEG、PNG 或 CSV 格式");
      }
      const storedMime = isCsv ? "text/csv" : args.file.mimeType;
      const blobKey = `statements/${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      await ctx.blobs.put(
        blobKey,
        Buffer.from(args.file.dataBase64, "base64"),
        { contentType: storedMime },
      );

      const parsedFile = await parseStatementFile(ctx, args.file);
      const lines = parsedFile.lines;
      const failure = parsedFile.failure;
      const extractedDate = parsedFile.extractedDate;
      const extractedRewards = parsedFile.extractedRewards;
      const scannedPdf = parsedFile.scannedPdf;
      const scannedPageCount = parsedFile.scannedPageCount;
      const scannedPagesRead = parsedFile.scannedPagesRead;
      const scannedPagesFailed = parsedFile.scannedPagesFailed;

      // Which card this statement belongs to: the user's own pick
      // wins; otherwise a CSV's card columns decide — but only on
      // an exact, unique first-6 + last-4 match against a recorded
      // card. No match (or an ambiguous one) leaves the statement
      // card-less for the user to assign, never guessed.
      let resolvedCardId = args.cardId ?? null;
      let resolvedCardName: string | null = null;
      {
        const allCards = await db.select().from(schema.cards);
        if (resolvedCardId != null) {
          resolvedCardName =
            allCards.find((c) => c.id === resolvedCardId)?.name ?? null;
        } else if (parsedFile.csvCardDigits) {
          const d = parsedFile.csvCardDigits;
          const matches = allCards.filter(
            (c) => c.first6 === d.first6 && c.last4 === d.last4,
          );
          if (matches.length === 1 && matches[0]) {
            resolvedCardId = matches[0].id;
            resolvedCardName = matches[0].name;
          }
        }
      }

      // Statement issue date: the user's own entry wins; otherwise
      // the date read off the statement; otherwise null (never
      // guessed — the user can fill it in afterwards on the
      // statement row). The one labelled exception is a CSV
      // upload, whose inferred date (latest transaction date) is
      // flagged via statementDateInferred.
      const validDate = (s: string | null | undefined): string | null =>
        s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
      const userDate = validDate(args.statementDate);
      const statementDate = userDate ?? validDate(extractedDate);
      const statementDateInferred =
        userDate == null && statementDate != null && parsedFile.dateInferred;

      // Actual rewards: the user's own entry at upload wins;
      // otherwise the earned totals read off the statement's reward
      // summary; otherwise empty (never guessed — the user can fill
      // them in afterwards via updateStatementRewards).
      const userRewards = normalizeActualRewards(args.actualRewards ?? []);
      const actualRewards =
        userRewards.length > 0 ? userRewards : extractedRewards;

      const [stmt] = await db
        .insert(schema.statements)
        .values({
          cardId: resolvedCardId,
          statementDate,
          actualRewards: JSON.stringify(actualRewards),
          label: args.label,
          fileBlobKey: blobKey,
          fileMime: storedMime,
          fileName: args.file.filename,
          status: failure ? "failed" : "parsed",
          errorNote: failure,
        })
        .returning({ id: schema.statements.id });
      if (!stmt) throw new Error("儲存月結單失敗，請再試一次");

      // Record the statement day-of-month on the card so the next
      // cycle can be projected (next statement = same day next month,
      // check reminder = that date + 2 days). The day always follows
      // the LATEST dated statement linked to the card, so uploading
      // an older statement afterwards cannot move it backwards.
      if (resolvedCardId && statementDate) {
        await syncCardStatementDay(ctx, resolvedCardId);
      }

      const { matchedCount, txnById } = await insertStatementLines(
        ctx,
        stmt.id,
        resolvedCardId,
        lines,
      );

      const nextStatementDate = statementDate
        ? nextMonthlyDateAfter(
            statementDate,
            datePartsOf(statementDate).d,
          )
        : null;
      // Verification at upload time covers the auto-matched lines
      // only; it firms up as the user imports / links the rest.
      const savedLines = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.statementId, stmt.id));
      const verification = buildRewardVerification(
        actualRewards,
        savedLines,
        txnById,
      );
      ctx.invalidateQueries();
      return {
        statementId: stmt.id,
        status: failure ? "failed" : "parsed",
        lineCount: lines.length,
        matchedCount,
        errorNote: failure,
        statementDate,
        nextStatementDate,
        checkDate: nextStatementDate
          ? addDaysToDateStr(nextStatementDate, 2)
          : null,
        actualRewards,
        verification,
        viaScannedImages: scannedPdf && failure == null,
        pdfPageCount: scannedPageCount,
        pdfPagesRead: scannedPagesRead,
        pdfPagesFailed: scannedPagesFailed,
        resolvedCardId,
        resolvedCardName,
        statementDateInferred,
        csvSkippedRows: parsedFile.csvSkippedRows,
      };
    },
  }),

  reparseStatement: defineAction({
    description: "對一份已保存、解析失敗嘅月結單重新跑一次解析，唔使用戶重新上載：檔案本身已經保存喺系統，頁面會將已保存嘅檔案內容傳返入嚟，呢個 action 用同 uploadStatement 完全一樣嘅管線（PDF 分段傳送做文字抽取／逐頁轉圖再影像讀取；CSV 就用固定 7 欄格式直接解析，並可按卡號補返配卡）重新抽取交易行、出單日期同今期實際回贈，再自動同已記錄簽賬對數。只限 status=failed 而且未有任何已對數／已匯入行嘅月結單（有嘅話會拒絕，唔會整亂已對好嘅記錄）；原本嘅未對數／已忽略行會清走重建。月結單上已經有嘅出單日期同實際回贈會保留，解析新讀到嘅只填補空白。",
    request: z.object({
      statementId: z.number().int().positive(),
      /** The saved statement file's content, read back by the page
       *  from the stored file (the server cannot read blob bytes
       *  back itself). Must be the same file: its MIME type has to
       *  match the one recorded on the statement. */
      file: z.object({
        dataBase64: z.string().min(1).max(40_000_000),
        mimeType: z.string(),
      }),
    }),
    response: z.object({
      statementId: z.number(),
      status: z.string(),
      lineCount: z.number(),
      matchedCount: z.number(),
      errorNote: z.string().nullable(),
      statementDate: z.string().nullable(),
      nextStatementDate: z.string().nullable(),
      checkDate: z.string().nullable(),
      actualRewards: z.array(actualRewardEntry),
      verification: rewardVerificationOut,
      viaScannedImages: z.boolean(),
      pdfPageCount: z.number(),
      pdfPagesRead: z.number(),
      pdfPagesFailed: z.number(),
      resolvedCardId: z.number().nullable(),
      resolvedCardName: z.string().nullable(),
      statementDateInferred: z.boolean(),
      csvSkippedRows: z.number(),
    }),
    privileged: [Contracts.extractPdfText, Contracts.renderPdfPages],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [stmt] = await db
        .select()
        .from(schema.statements)
        .where(eq(schema.statements.id, args.statementId));
      if (!stmt) throw new Error("找不到這份月結單");
      if (!stmt.fileBlobKey) {
        throw new Error(
          "呢份月結單冇保存低檔案，冇得重新解析，請重新上載一次。",
        );
      }
      if (stmt.status !== "failed") {
        throw new Error("呢份月結單唔係解析失敗狀態，唔需要重新解析。");
      }
      if (args.file.mimeType !== stmt.fileMime) {
        throw new Error("傳入嘅檔案同已保存嘅月結單唔一致，唔會重新解析。");
      }
      const existingLines = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.statementId, stmt.id));
      if (
        existingLines.some(
          (l) => l.status === "matched" || l.status === "imported",
        )
      ) {
        throw new Error(
          "呢份月結單已經有對到數／已匯入嘅行，唔可以重新解析，以免整亂已對好嘅記錄。",
        );
      }
      // Nothing on a failed statement is linked yet, so its lines
      // (unmatched / ignored leftovers, if any) are rebuilt from
      // scratch by the reparse.
      await db
        .delete(schema.statementLines)
        .where(eq(schema.statementLines.statementId, stmt.id));

      const parsedFile = await parseStatementFile(ctx, {
        ...args.file,
        filename: stmt.fileName ?? undefined,
      });
      const failure = parsedFile.failure;

      // Values already recorded on the statement (user-entered or
      // corrected) win; the reparse only fills the gaps.
      const validDate = (s: string | null | undefined): string | null =>
        s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
      const recordedDate = validDate(stmt.statementDate);
      const statementDate =
        recordedDate ?? validDate(parsedFile.extractedDate);
      const statementDateInferred =
        recordedDate == null &&
        statementDate != null &&
        parsedFile.dateInferred;
      // A CSV statement that landed card-less can still pick up its
      // card on reparse when its card columns match exactly one
      // recorded card; a statement that already has a card keeps it.
      let resolvedCardId = stmt.cardId;
      if (resolvedCardId == null && parsedFile.csvCardDigits) {
        const d = parsedFile.csvCardDigits;
        const matches = (await db.select().from(schema.cards)).filter(
          (c) => c.first6 === d.first6 && c.last4 === d.last4,
        );
        if (matches.length === 1 && matches[0]) {
          resolvedCardId = matches[0].id;
        }
      }
      const resolvedCardName =
        resolvedCardId != null
          ? ((await db.select().from(schema.cards)).find(
              (c) => c.id === resolvedCardId,
            )?.name ?? null)
          : null;
      const existingRewards = parseActualRewards(stmt.actualRewards);
      const actualRewards =
        existingRewards.length > 0
          ? existingRewards
          : parsedFile.extractedRewards;

      await db
        .update(schema.statements)
        .set({
          cardId: resolvedCardId,
          statementDate,
          actualRewards: JSON.stringify(actualRewards),
          status: failure ? "failed" : "parsed",
          errorNote: failure,
        })
        .where(eq(schema.statements.id, stmt.id));

      if (resolvedCardId && statementDate) {
        await syncCardStatementDay(ctx, resolvedCardId);
      }

      const { matchedCount, txnById } = await insertStatementLines(
        ctx,
        stmt.id,
        resolvedCardId,
        parsedFile.lines,
      );

      const nextStatementDate = statementDate
        ? nextMonthlyDateAfter(statementDate, datePartsOf(statementDate).d)
        : null;
      const savedLines = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.statementId, stmt.id));
      const verification = buildRewardVerification(
        actualRewards,
        savedLines,
        txnById,
      );
      ctx.invalidateQueries();
      return {
        statementId: stmt.id,
        status: failure ? "failed" : "parsed",
        lineCount: parsedFile.lines.length,
        matchedCount,
        errorNote: failure,
        statementDate,
        nextStatementDate,
        checkDate: nextStatementDate
          ? addDaysToDateStr(nextStatementDate, 2)
          : null,
        actualRewards,
        verification,
        viaScannedImages: parsedFile.scannedPdf && failure == null,
        pdfPageCount: parsedFile.scannedPageCount,
        pdfPagesRead: parsedFile.scannedPagesRead,
        pdfPagesFailed: parsedFile.scannedPagesFailed,
        resolvedCardId,
        resolvedCardName,
        statementDateInferred,
        csvSkippedRows: parsedFile.csvSkippedRows,
      };
    },
  }),

  listStatements: defineAction({
    description: "列出已上載的月結單，連同每份的行數、未對數行數、出單日期、月結單上嘅實際回贈（積分／里數／回贈），同埋實際回贈對引擎計算值嘅對數結果（吻合／有出入／未入實際回贈）。計算值係呢份月結單已連結（已對數／已匯入）簽賬嘅預計回贈總和。",
    request: z.object({}),
    response: z.object({
      statements: z.array(
        z.object({
          id: z.number(),
          cardId: z.number().nullable(),
          cardName: z.string().nullable(),
          label: z.string(),
          fileName: z.string().nullable(),
          fileMime: z.string().nullable(),
          status: z.string(),
          errorNote: z.string().nullable(),
          statementDate: z.string().nullable(),
          createdAt: z.string(),
          lineCount: z.number(),
          unmatchedCount: z.number(),
          linkedCount: z.number(),
          /** Per-currency amount reconciliation (statement total vs
           *  recorded linked total). */
          totals: z.array(statementTotalsEntry),
          actualRewards: z.array(actualRewardEntry),
          verification: rewardVerificationOut,
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.statements)
        .orderBy(desc(schema.statements.id));
      const allLines = await db.select().from(schema.statementLines);
      const txnById = new Map(
        (await db.select().from(schema.transactions)).map((t) => [t.id, t]),
      );
      const { cardNames } = await loadNameMaps(ctx);
      return {
        statements: rows.map((s) => {
          const mine = allLines.filter((l) => l.statementId === s.id);
          const actualRewards = parseActualRewards(s.actualRewards);
          return {
            id: s.id,
            cardId: s.cardId,
            cardName: s.cardId != null ? (cardNames.get(s.cardId) ?? null) : null,
            label: s.label,
            fileName: s.fileName,
            fileMime: s.fileMime,
            status: s.status,
            errorNote: s.errorNote,
            statementDate: s.statementDate ?? null,
            createdAt: s.createdAt.toISOString(),
            lineCount: mine.length,
            unmatchedCount: mine.filter((l) => l.status === "unmatched").length,
            linkedCount: mine.filter(
              (l) =>
                (l.status === "matched" || l.status === "imported") &&
                l.matchedTransactionId != null,
            ).length,
            totals: buildStatementTotals(mine, txnById),
            actualRewards,
            verification: buildRewardVerification(
              actualRewards,
              mine,
              txnById,
            ),
          };
        }),
      };
    },
  }),

  getStatement: defineAction({
    description: "讀取一份月結單的全部行數及其對數狀態，連同月結單上嘅實際回贈、每行已連結簽賬嘅計算回贈，同埋實際對計算嘅回贈對數結果（逐個回贈單位列出計算值、實際值同差異）。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      statement: z.object({
        id: z.number(),
        cardId: z.number().nullable(),
        cardName: z.string().nullable(),
        label: z.string(),
        statementDate: z.string().nullable(),
        fileUrl: z.string().nullable(),
        fileMime: z.string().nullable(),
        status: z.string(),
        errorNote: z.string().nullable(),
        actualRewards: z.array(actualRewardEntry),
        verification: rewardVerificationOut,
        /** Per-currency amount reconciliation: how many lines, how
         *  many linked, statement total vs recorded total, and
         *  whether the linked amounts agree. */
        totals: z.array(statementTotalsEntry),
      }),
      lines: z.array(
        z.object({
          id: z.number(),
          date: z.string(),
          description: z.string(),
          amount: z.number(),
          currency: z.string(),
          /** Original foreign-currency amount + currency printed on
           *  the statement for this line, when it has one. */
          foreignAmount: z.number().nullable(),
          foreignCurrency: z.string().nullable(),
          status: z.string(),
          matchedTransactionId: z.number().nullable(),
          matchedMerchant: z.string().nullable(),
          /** The linked transaction's engine-calculated reward. */
          rewardAmount: z.number().nullable(),
          rewardUnit: z.string().nullable(),
          rewardValueHkd: z.number().nullable(),
          matchedOfferTitle: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [stmt] = await db
        .select()
        .from(schema.statements)
        .where(eq(schema.statements.id, args.id));
      if (!stmt) throw new Error("找不到這份月結單");
      const lines = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.statementId, args.id))
        .orderBy(asc(schema.statementLines.date), asc(schema.statementLines.id));
      const { cardNames, offerTitles } = await loadNameMaps(ctx);
      const txnById = new Map(
        (await db.select().from(schema.transactions)).map((t) => [t.id, t]),
      );
      const actualRewards = parseActualRewards(stmt.actualRewards);
      return {
        statement: {
          id: stmt.id,
          cardId: stmt.cardId,
          cardName:
            stmt.cardId != null ? (cardNames.get(stmt.cardId) ?? null) : null,
          label: stmt.label,
          statementDate: stmt.statementDate ?? null,
          fileUrl: stmt.fileBlobKey
            ? await ctx.blobs.getUrl(stmt.fileBlobKey)
            : null,
          fileMime: stmt.fileMime,
          status: stmt.status,
          errorNote: stmt.errorNote,
          actualRewards,
          verification: buildRewardVerification(
            actualRewards,
            lines,
            txnById,
          ),
          totals: buildStatementTotals(lines, txnById),
        },
        lines: lines.map((l) => {
          const t =
            l.matchedTransactionId != null
              ? txnById.get(l.matchedTransactionId)
              : undefined;
          return {
            id: l.id,
            date: l.date,
            description: l.description,
            amount: l.amount,
            currency: l.currency,
            foreignAmount: l.foreignAmount ?? null,
            foreignCurrency: l.foreignCurrency ?? null,
            status: l.status,
            matchedTransactionId: l.matchedTransactionId,
            matchedMerchant: t?.merchant ?? null,
            rewardAmount: t?.rewardAmount ?? null,
            rewardUnit: t?.rewardUnit ?? null,
            rewardValueHkd:
              t?.rewardAmount != null && t?.rewardUnit
                ? round2(rewardValueHkd(t.rewardUnit, t.rewardAmount))
                : null,
            matchedOfferTitle:
              t?.matchedOfferId != null
                ? (offerTitles.get(t.matchedOfferId) ?? null)
                : null,
          };
        }),
      };
    },
  }),

  importStatementLine: defineAction({
    description: "把一行未對到的月結單記錄匯入為一筆簽賬（簽賬會記錄低屬於邊張信用卡：用呼叫時指定嘅卡，冇指定就用份月結單所屬嘅卡），並重新計算回贈。份月結單未有指定信用卡又冇另外指定嘅話會拒絕匯入，叫用戶先為份月結單揀返張卡，免得匯入一堆唔知屬於邊張卡嘅簽賬。",
    request: z.object({
      lineId: z.number().int().positive(),
      cardId: z.number().int().positive().nullable().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [line] = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.id, args.lineId));
      if (!line) throw new Error("找不到這行月結單記錄");
      const [stmt] = await db
        .select()
        .from(schema.statements)
        .where(eq(schema.statements.id, line.statementId));
      const cardId = args.cardId ?? stmt?.cardId ?? null;
      if (cardId == null) {
        throw new Error(
          "這份月結單未有指定屬於邊張信用卡，請先在月結單指定返張卡，才可以匯入簽賬（匯入的簽賬需要記錄低屬於邊張卡）。",
        );
      }
      const [txn] = await db
        .insert(schema.transactions)
        .values({
          cardId,
          date: line.date,
          merchant: line.description,
          amount: line.amount,
          currency: line.currency,
          foreignAmount: line.foreignAmount ?? null,
          foreignCurrency: line.foreignCurrency ?? null,
          paymentMethod: "other",
          category: "其他",
          note: "由月結單匯入",
          statementId: line.statementId,
          source: "statement",
        })
        .returning({ id: schema.transactions.id });
      if (!txn) throw new Error("匯入失敗，請再試一次");
      await db
        .update(schema.statementLines)
        .set({ status: "imported", matchedTransactionId: txn.id })
        .where(eq(schema.statementLines.id, line.id));
      if (cardId) await recomputeCardRewards(ctx, cardId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setStatementLineStatus: defineAction({
    description: "把月結單行標記為忽略，或由忽略/已對數改回未對數（手動連結請用 linkStatementLine）。",
    request: z.object({
      lineId: z.number().int().positive(),
      status: z.enum(["ignored", "unmatched"]),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [line] = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.id, args.lineId));
      await db
        .update(schema.statementLines)
        .set({
          status: args.status,
          matchedTransactionId:
            args.status === "unmatched" ? null : undefined,
        })
        .where(eq(schema.statementLines.id, args.lineId));
      // Un-linking a line also clears the transaction's statement
      // pointer when it pointed at this line's statement.
      if (
        args.status === "unmatched" &&
        line?.matchedTransactionId != null
      ) {
        const [txn] = await db
          .select()
          .from(schema.transactions)
          .where(eq(schema.transactions.id, line.matchedTransactionId));
        if (txn && txn.statementId === line.statementId) {
          await db
            .update(schema.transactions)
            .set({ statementId: null })
            .where(eq(schema.transactions.id, txn.id));
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  linkStatementLine: defineAction({
    description: "人手把一行月結單記錄連結到一筆已記錄的簽賬（標記為已對數），並把嗰筆簽賬的所屬月結單同步指向呢份月結單。",
    request: z.object({
      lineId: z.number().int().positive(),
      transactionId: z.number().int().positive(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [line] = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.id, args.lineId));
      if (!line) throw new Error("找不到這行月結單記錄");
      await db
        .update(schema.statementLines)
        .set({ status: "matched", matchedTransactionId: args.transactionId })
        .where(eq(schema.statementLines.id, args.lineId));
      await db
        .update(schema.transactions)
        .set({ statementId: line.statementId })
        .where(eq(schema.transactions.id, args.transactionId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteStatement: defineAction({
    description: "刪除一份月結單及其全部行數（已匯入的簽賬會保留）。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.statements)
        .where(eq(schema.statements.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateStatementDate: defineAction({
    description: "補填或更正一份月結單嘅出單日期（自動讀唔到嗰陣用）；有揀卡嘅話，張卡每月出月結單嗰日會自動跟住嗰張卡最近一份月結單嘅出單日期更新，令下期提醒跟住行。",
    request: z.object({
      id: z.number().int().positive(),
      statementDate: dateStr.nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const [stmt] = await db
        .select()
        .from(schema.statements)
        .where(eq(schema.statements.id, args.id));
      if (!stmt) throw new Error("找不到這份月結單");
      await db
        .update(schema.statements)
        .set({ statementDate: args.statementDate })
        .where(eq(schema.statements.id, args.id));
      if (stmt.cardId) {
        await syncCardStatementDay(ctx, stmt.cardId);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setStatementCard: defineAction({
    description: "為一份月結單指定（或更改）屬於邊張信用卡。指定之後：呢份月結單匯入嘅簽賬、以及已連結但未有卡嘅簽賬，會一次過補返呢張卡並重新計算回贈（用戶自己記錄、已經有卡嘅簽賬唔會改）；張卡每月出月結單嗰日會自動跟住嗰張卡最近一份月結單嘅出單日期更新，令下期提醒跟住行。",
    request: z.object({
      statementId: z.number().int().positive(),
      cardId: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.boolean(),
      /** How many transactions had their card filled in / moved. */
      updatedTransactions: z.number(),
      /** The card's statement day-of-month after syncing to its
       *  latest dated statement (null when no dated statement). */
      statementDayOfMonth: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [stmt] = await db
        .select()
        .from(schema.statements)
        .where(eq(schema.statements.id, args.statementId));
      if (!stmt) throw new Error("找不到這份月結單");
      const [card] = await db
        .select()
        .from(schema.cards)
        .where(eq(schema.cards.id, args.cardId));
      if (!card) throw new Error("找不到這張信用卡");
      const previousCardId = stmt.cardId;
      await db
        .update(schema.statements)
        .set({ cardId: args.cardId })
        .where(eq(schema.statements.id, args.statementId));

      // Backfill the card onto this statement's transactions: rows
      // imported from this statement derive their card from it, and
      // linked rows that never had a card get it too. Rows the user
      // recorded themselves under another card (source manual /
      // receipt) keep their own card — never silently moved.
      const lines = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.statementId, args.statementId));
      const linkedIds = new Set<number>();
      for (const l of lines) {
        if (l.matchedTransactionId != null) {
          linkedIds.add(l.matchedTransactionId);
        }
      }
      const linkedTxns = await db
        .select()
        .from(schema.transactions)
        .where(eq(schema.transactions.statementId, args.statementId));
      for (const t of linkedTxns) linkedIds.add(t.id);
      const affectedCards = new Set<number>([args.cardId]);
      if (previousCardId != null) affectedCards.add(previousCardId);
      let updatedTransactions = 0;
      for (const id of linkedIds) {
        const [t] = await db
          .select()
          .from(schema.transactions)
          .where(eq(schema.transactions.id, id));
        if (!t) continue;
        const movable =
          t.cardId == null ||
          (t.source === "statement" && t.statementId === args.statementId);
        if (!movable || t.cardId === args.cardId) continue;
        if (t.cardId != null) affectedCards.add(t.cardId);
        await db
          .update(schema.transactions)
          .set({ cardId: args.cardId })
          .where(eq(schema.transactions.id, t.id));
        updatedTransactions += 1;
      }

      const statementDayOfMonth = await syncCardStatementDay(
        ctx,
        args.cardId,
      );
      for (const cid of affectedCards) {
        await recomputeCardRewards(ctx, cid);
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        updatedTransactions,
        statementDayOfMonth,
      };
    },
  }),

  updateStatementRewards: defineAction({
    description: "填入或更正一份月結單上面印嘅實際回贈（今期實際積分／里數／現金回贈，可多於一個單位；空清單即係清除）。儲存後，月結單列表同明細會即刻用已連結簽賬嘅計算回贈重新對數，標示吻合定有出入。",
    request: z.object({
      id: z.number().int().positive(),
      actualRewards: z.array(actualRewardEntry).max(8),
    }),
    response: z.object({
      ok: z.boolean(),
      verification: rewardVerificationOut,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [stmt] = await db
        .select()
        .from(schema.statements)
        .where(eq(schema.statements.id, args.id));
      if (!stmt) throw new Error("找不到這份月結單");
      const actualRewards = normalizeActualRewards(args.actualRewards);
      await db
        .update(schema.statements)
        .set({ actualRewards: JSON.stringify(actualRewards) })
        .where(eq(schema.statements.id, args.id));
      const lines = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.statementId, args.id));
      const txnById = new Map(
        (await db.select().from(schema.transactions)).map((t) => [t.id, t]),
      );
      ctx.invalidateQueries();
      return {
        ok: true as const,
        verification: buildRewardVerification(actualRewards, lines, txnById),
      };
    },
  }),

  setCardStatementDay: defineAction({
    description: "人手設定或清除一張卡每月出月結單嗰日（1–31 號）；冇上載過月結單都可以預先設定，提醒會即刻跟住推算。",
    request: z.object({
      cardId: z.number().int().positive(),
      statementDayOfMonth: z
        .number()
        .int()
        .min(1)
        .max(31)
        .nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.cards)
        .set({ statementDayOfMonth: args.statementDayOfMonth })
        .where(eq(schema.cards.id, args.cardId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getStatementReminders: defineAction({
    description: "每張卡嘅月結單週期提醒：已記錄嘅每月出單日、最近一份月結單嘅出單日期、推算下期出單日期（下個月同一日，月尾日子會夾到月尾）、提醒日（下期出單日期加兩日），同埋狀態（未到／就到／今日要 check／已過期未 check／已 check／未有出單日記錄）。",
    request: z.object({}),
    response: z.object({
      today: z.string(),
      reminders: z.array(statementReminderOut),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const today = hkTodayStr();
      const allCards = await db
        .select()
        .from(schema.cards)
        .orderBy(asc(schema.cards.id));
      const allStmts = await db.select().from(schema.statements);
      return {
        today,
        reminders: allCards.map((c) =>
          computeStatementReminder(c, allStmts, today),
        ),
      };
    },
  }),

  markStatementChecked: defineAction({
    description: "將某張卡今期嘅月結單提醒標記為已 Check：記錄低係為邊一個下期出單日期標記，嗰一期就唔再提醒；下一期會重新推算再提醒。",
    request: z.object({
      cardId: z.number().int().positive(),
      nextStatementDate: dateStr,
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.cards)
        .set({ statementReminderDismissedFor: args.nextStatementDate })
        .where(eq(schema.cards.id, args.cardId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  /* --------------------------- recommendation -------------------------- */

  recommendCard: defineAction({
    description: "為一筆嚟緊嘅消費推薦用邊張信用卡：商戶係可選（唔填就淨用金額／類別／付款方式配對，指定商戶優惠唔會命中）；逐張卡按其優惠規則（付款方式／商戶／類別條件、登記狀態、本月已用嘅個別及共用回贈上限）計保證攞到嘅預計回贈，里數以每里 HK$0.10、積分以里數路徑（15 分換 1 里）折算港幣等值比較，全部卡列出、回贈最高嗰張排第一；每月最低簽賬門檻係軟門檻 — 未達門檻但已登記嘅優惠會以 gateGap 列出仲差幾多先達標同達標後呢筆有幾多回贈，等用戶自己衡量追唔追；未登記嘅優惠唔會計入，只會喺備註提示。",
    request: z.object({
      merchant: z.string().trim().max(200).default(""),
      amount: z.number().positive("金額要大於 0").max(10_000_000),
      currency: z.string().trim().min(1).max(8).default("HKD"),
      paymentMethod: paymentMethodEnum.default("in_store"),
      category: z.string().trim().min(1).max(40).default("其他"),
      date: dateStr.optional(),
    }),
    response: z.object({
      date: z.string(),
      /** Days left in the query month after the query date (0 = last day). */
      daysLeftInMonth: z.number(),
      mileValueHkd: z.number(),
      results: z.array(
        z.object({
          cardId: z.number(),
          cardName: z.string(),
          color: z.string(),
          last4: z.string(),
          offerTitle: z.string().nullable(),
          rewardAmount: z.number().nullable(),
          rewardUnit: z.string().nullable(),
          /** HKD-equivalent value used for ranking (miles × $0.10). */
          rewardValueHkd: z.number(),
          /** This card's HKD spend already recorded this month, before
           *  the hypothetical purchase. */
          monthSpendHkd: z.number(),
          /** Soft-gate view: the best registered offer on this card
           *  that this purchase matches but whose monthly
           *  minimum-spend gate is not yet met — how much more this
           *  month needs and what this purchase would earn if the
           *  gate is reached. Null when no such offer applies. */
          gateGap: z
            .object({
              offerTitle: z.string(),
              gateThresholdHkd: z.number(),
              /** Month HKD spend including this purchase. */
              projectedSpendHkd: z.number(),
              /** Still needed this month to reach the gate. */
              shortfallHkd: z.number(),
              potentialRewardAmount: z.number(),
              potentialRewardUnit: z.string(),
              potentialRewardValueHkd: z.number(),
            })
            .nullable(),
          note: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const date =
        args.date ??
        new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Hong_Kong",
        }).format(new Date());
      const month = date.slice(0, 7);
      const [yy = 1970, mm = 1, dd = 1] = date.split("-").map(Number);
      const daysLeftInMonth = new Date(yy, mm, 0).getDate() - dd;
      const allCards = await db
        .select()
        .from(schema.cards)
        .orderBy(asc(schema.cards.id));
      const allOffers = await db.select().from(schema.offers);
      const allTxns = await db
        .select()
        .from(schema.transactions)
        .orderBy(asc(schema.transactions.date), asc(schema.transactions.id));

      const results: {
        cardId: number;
        cardName: string;
        color: string;
        last4: string;
        offerTitle: string | null;
        rewardAmount: number | null;
        rewardUnit: string | null;
        rewardValueHkd: number;
        monthSpendHkd: number;
        gateGap: {
          offerTitle: string;
          gateThresholdHkd: number;
          projectedSpendHkd: number;
          shortfallHkd: number;
          potentialRewardAmount: number;
          potentialRewardUnit: string;
          potentialRewardValueHkd: number;
        } | null;
        note: string | null;
      }[] = [];

      for (const card of allCards) {
        const cardOffers = allOffers.filter((o) => o.cardId === card.id);
        const cardTxns = allTxns.filter((t) => t.cardId === card.id);
        const monthSpendHkdTotal = cardTxns
          .filter((t) => t.currency === "HKD" && t.date.startsWith(month))
          .reduce((s, t) => s + t.amount, 0);
        // Replay this month's real transactions so monthly caps already
        // consumed (per-offer and shared-pool alike) are respected,
        // exactly as the reward engine does.
        const usedByOfferMonth = new Map<string, number>();
        const usedByPoolMonth = new Map<string, number>();
        for (const t of cardTxns.filter((x) => x.date.startsWith(month))) {
          evaluateOffers(
            cardOffers,
            t,
            monthSpendHkdTotal,
            usedByOfferMonth,
            usedByPoolMonth,
          );
        }
        const projectedSpend =
          monthSpendHkdTotal + (args.currency === "HKD" ? args.amount : 0);
        const { best, blockedNote, blockedReward, blockedKind, gateGap } =
          evaluateOffers(
            cardOffers,
            {
              date,
              merchant: args.merchant,
              amount: args.amount,
              paymentMethod: args.paymentMethod,
              category: args.category,
            },
            projectedSpend,
            usedByOfferMonth,
            usedByPoolMonth,
          );
        const value = best
          ? round2(rewardValueHkd(best.offer.rewardUnit, best.reward))
          : 0;
        let note: string | null = null;
        if (
          blockedNote &&
          blockedReward > value &&
          !(blockedKind === "gate" && gateGap)
        ) {
          // When the top blocked offer is the soft-gate one, the
          // structured gateGap block below says it better (how much
          // is missing, what it would pay) than the plain note.
          note = blockedNote;
        } else if (!best && !gateGap) {
          note =
            cardOffers.length === 0
              ? "未有優惠規則，去「信用卡」頁研究或人手加入先有得比較"
              : "呢筆消費未有適用嘅優惠規則";
        }
        results.push({
          cardId: card.id,
          cardName: card.name,
          color: card.color,
          last4: card.last4,
          offerTitle: best ? best.offer.title : null,
          rewardAmount: best ? round2(best.reward) : null,
          rewardUnit: best ? best.offer.rewardUnit : null,
          rewardValueHkd: value,
          monthSpendHkd: round2(monthSpendHkdTotal),
          gateGap: gateGap
            ? {
                offerTitle: gateGap.offer.title,
                gateThresholdHkd: gateGap.gateThreshold,
                projectedSpendHkd: round2(projectedSpend),
                shortfallHkd: gateGap.shortfallHkd,
                potentialRewardAmount: round2(gateGap.potentialReward),
                potentialRewardUnit: gateGap.offer.rewardUnit,
                potentialRewardValueHkd: round2(
                  rewardValueHkd(
                    gateGap.offer.rewardUnit,
                    gateGap.potentialReward,
                  ),
                ),
              }
            : null,
          note,
        });
      }
      // Rank by what is guaranteed today; a card whose gated offer
      // would pay more only breaks ties, so a not-yet-unlocked reward
      // never outranks money already in hand.
      results.sort(
        (a, b) =>
          b.rewardValueHkd - a.rewardValueHkd ||
          (b.gateGap?.potentialRewardValueHkd ?? 0) -
            (a.gateGap?.potentialRewardValueHkd ?? 0),
      );
      return { date, daysLeftInMonth, mileValueHkd: MILE_VALUE_HKD, results };
    },
  }),

  /* ------------------------------ summary ------------------------------- */

  getSummary: defineAction({
    description: "總覽：總簽賬（按貨幣）、預計回贈（按回贈單位）、各卡分項、按歸屬人／分賬拆分的人均實際承擔（港幣）連每人已 Claim／未 Claim 金額、未登記優惠、未配對簽賬數、未對數行數，同埋已到期／就到期嘅月結單 Check 提醒（下期出單日期加兩日）。傳 month 就只計嗰個月；唔傳就計全部月份（累計）。",
    request: z.object({ month: monthStr.optional() }),
    response: z.object({
      /** The queried month (YYYY-MM), or null when the summary
       *  covers every month. */
      month: z.string().nullable(),
      spendByCurrency: z.array(
        z.object({ currency: z.string(), amount: z.number() }),
      ),
      rewardsByUnit: z.array(z.object({ unit: z.string(), amount: z.number() })),
      /** All rewards converted to one HKD-equivalent figure (miles at
       *  HK$0.10 each, points at the better miles-conversion path —
       *  15 points = 1 mile — other units at face value). */
      totalRewardValueHkd: z.number(),
      perCard: z.array(
        z.object({
          cardId: z.number(),
          cardName: z.string(),
          spendHkd: z.number(),
          rewards: z.array(z.object({ unit: z.string(), amount: z.number() })),
          rewardValueHkd: z.number(),
        }),
      ),
      /** Per-person attribution (HKD transactions only): grossHkd is
       *  the full amount of transactions owned by that person;
       *  attributedHkd is what they actually bear after splits (their
       *  own transactions' owner share plus split shares owed from
       *  other people's transactions); rewardValueHkd is the month's
       *  HKD-equivalent reward apportioned by the same shares.
       *  claimedHkd / unclaimedHkd split attributedHkd by each
       *  transaction's claim status (the money claim 返未), and
       *  unclaimedCount counts that person's still-unclaimed
       *  transactions (as owner or as split partner). */
      byPerson: z.array(
        z.object({
          person: z.string(),
          grossHkd: z.number(),
          attributedHkd: z.number(),
          rewardValueHkd: z.number(),
          txnCount: z.number(),
          claimedHkd: z.number(),
          unclaimedHkd: z.number(),
          unclaimedCount: z.number(),
        }),
      ),
      /** Total attributed HKD (after splits) still unclaimed this
       *  month, across everyone. */
      unclaimedTotalHkd: z.number(),
      /** Total attributed HKD (after splits) already claimed back. */
      claimedTotalHkd: z.number(),
      /** What the user (owner label 自己) actually bears this month
       *  after splits, HKD. */
      ownShareHkd: z.number(),
      /** What everyone else bears this month after splits, HKD. */
      othersShareHkd: z.number(),
      unregisteredOffers: z.array(
        z.object({
          offerId: z.number(),
          cardId: z.number(),
          cardName: z.string(),
          title: z.string(),
        }),
      ),
      pendingTransactions: z.number(),
      unmatchedLines: z.number(),
      /** Statement check reminders that need attention today:
       *  due_soon (statement out, check day within 2 days), due
       *  (today is next-statement-date + 2) or overdue. */
      statementRemindersDue: z.array(statementReminderOut),
      /** Statements whose entered actual rewards do NOT agree with
       *  the engine's calculated rewards — worth a second look. */
      rewardMismatches: z.array(
        z.object({
          statementId: z.number(),
          label: z.string(),
          cardName: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const allTxns = await db.select().from(schema.transactions);
      const monthTxns = args.month
        ? allTxns.filter((t) => t.date.startsWith(args.month as string))
        : allTxns;
      const spendMap = new Map<string, number>();
      const rewardMap = new Map<string, number>();
      let totalRewardValue = 0;
      for (const t of monthTxns) {
        spendMap.set(t.currency, (spendMap.get(t.currency) ?? 0) + t.amount);
        if (t.rewardAmount != null && t.rewardUnit) {
          rewardMap.set(
            t.rewardUnit,
            (rewardMap.get(t.rewardUnit) ?? 0) + t.rewardAmount,
          );
          totalRewardValue += rewardValueHkd(t.rewardUnit, t.rewardAmount);
        }
      }
      const { cardNames } = await loadNameMaps(ctx);
      const perCardMap = new Map<
        number,
        { spendHkd: number; rewards: Map<string, number>; valueHkd: number }
      >();
      for (const t of monthTxns) {
        if (t.cardId == null) continue;
        const entry = perCardMap.get(t.cardId) ?? {
          spendHkd: 0,
          rewards: new Map<string, number>(),
          valueHkd: 0,
        };
        if (t.currency === "HKD") entry.spendHkd += t.amount;
        if (t.rewardAmount != null && t.rewardUnit) {
          entry.rewards.set(
            t.rewardUnit,
            (entry.rewards.get(t.rewardUnit) ?? 0) + t.rewardAmount,
          );
          entry.valueHkd += rewardValueHkd(t.rewardUnit, t.rewardAmount);
        }
        perCardMap.set(t.cardId, entry);
      }
      const personMap = new Map<
        string,
        {
          gross: number;
          attributed: number;
          rewardValue: number;
          count: number;
          claimed: number;
          unclaimed: number;
          unclaimedCount: number;
        }
      >();
      const personEntry = (p: string) => {
        const e = personMap.get(p) ?? {
          gross: 0,
          attributed: 0,
          rewardValue: 0,
          count: 0,
          claimed: 0,
          unclaimed: 0,
          unclaimedCount: 0,
        };
        personMap.set(p, e);
        return e;
      };
      for (const t of monthTxns) {
        if (t.currency !== "HKD") continue;
        const { ownerShare, splitShare } = splitAmounts(t);
        const rewardVal =
          t.rewardAmount != null && t.rewardUnit
            ? rewardValueHkd(t.rewardUnit, t.rewardAmount)
            : 0;
        const ownerFrac = t.amount !== 0 ? ownerShare / t.amount : 0;
        const claimed = t.claimStatus === "claimed";
        const oe = personEntry(t.owner || "自己");
        oe.gross += t.amount;
        oe.attributed += ownerShare;
        oe.rewardValue += rewardVal * ownerFrac;
        oe.count += 1;
        if (claimed) oe.claimed += ownerShare;
        else {
          oe.unclaimed += ownerShare;
          oe.unclaimedCount += 1;
        }
        if (t.splitWith && splitShare !== 0) {
          const splitFrac = t.amount !== 0 ? splitShare / t.amount : 0;
          const se = personEntry(t.splitWith);
          se.attributed += splitShare;
          se.rewardValue += rewardVal * splitFrac;
          if (claimed) se.claimed += splitShare;
          else {
            se.unclaimed += splitShare;
            se.unclaimedCount += 1;
          }
        }
      }
      const byPerson = [...personMap.entries()]
        .map(([person, v]) => ({
          person,
          grossHkd: round2(v.gross),
          attributedHkd: round2(v.attributed),
          rewardValueHkd: round2(v.rewardValue),
          txnCount: v.count,
          claimedHkd: round2(v.claimed),
          unclaimedHkd: round2(v.unclaimed),
          unclaimedCount: v.unclaimedCount,
        }))
        .sort((a, b) => b.attributedHkd - a.attributedHkd);
      const unclaimedTotalHkd = round2(
        byPerson.reduce((s, p) => s + p.unclaimedHkd, 0),
      );
      const claimedTotalHkd = round2(
        byPerson.reduce((s, p) => s + p.claimedHkd, 0),
      );
      const ownShareHkd = round2(personMap.get("自己")?.attributed ?? 0);
      const totalAttributedHkd = byPerson.reduce(
        (s, p) => s + p.attributedHkd,
        0,
      );
      const unregistered = (await db.select().from(schema.offers))
        .filter((o) => o.requiresRegistration && !o.registered)
        .map((o) => ({
          offerId: o.id,
          cardId: o.cardId,
          cardName: cardNames.get(o.cardId) ?? "",
          title: o.title,
        }));
      const pending = await db
        .select()
        .from(schema.transactions)
        .where(isNull(schema.transactions.cardId));
      const unmatched = await db
        .select()
        .from(schema.statementLines)
        .where(eq(schema.statementLines.status, "unmatched"));
      return {
        month: args.month ?? null,
        spendByCurrency: [...spendMap.entries()].map(([currency, amount]) => ({
          currency,
          amount: round2(amount),
        })),
        rewardsByUnit: [...rewardMap.entries()].map(([unit, amount]) => ({
          unit,
          amount: round2(amount),
        })),
        totalRewardValueHkd: round2(totalRewardValue),
        perCard: [...perCardMap.entries()].map(([cardId, v]) => ({
          cardId,
          cardName: cardNames.get(cardId) ?? "",
          spendHkd: round2(v.spendHkd),
          rewards: [...v.rewards.entries()].map(([unit, amount]) => ({
            unit,
            amount: round2(amount),
          })),
          rewardValueHkd: round2(v.valueHkd),
        })),
        byPerson,
        unclaimedTotalHkd,
        claimedTotalHkd,
        ownShareHkd,
        othersShareHkd: round2(totalAttributedHkd - ownShareHkd),
        unregisteredOffers: unregistered,
        pendingTransactions: pending.length,
        unmatchedLines: unmatched.length,
        statementRemindersDue: await (async () => {
          const today = hkTodayStr();
          const allCards = await db.select().from(schema.cards);
          const allStmts = await db.select().from(schema.statements);
          return allCards
            .map((c) => computeStatementReminder(c, allStmts, today))
            .filter(
              (r) =>
                r.status === "due_soon" ||
                r.status === "due" ||
                r.status === "overdue",
            );
        })(),
        rewardMismatches: await (async () => {
          const allStmts = await db.select().from(schema.statements);
          const allLines = await db.select().from(schema.statementLines);
          const txnById = new Map(allTxns.map((t) => [t.id, t]));
          const out: {
            statementId: number;
            label: string;
            cardName: string | null;
          }[] = [];
          for (const s of allStmts) {
            const actual = parseActualRewards(s.actualRewards);
            if (actual.length === 0) continue;
            const mine = allLines.filter((l) => l.statementId === s.id);
            const v = buildRewardVerification(actual, mine, txnById);
            if (v.status === "mismatch") {
              out.push({
                statementId: s.id,
                label: s.label,
                cardName:
                  s.cardId != null ? (cardNames.get(s.cardId) ?? null) : null,
              });
            }
          }
          return out;
        })(),
      };
    },
  }),

  getPartySummary: defineAction({
    description: "收錢總結：按負責人／party 分組，每人列出應收總額（分賬後實際佔額）、已 Claim、未 Claim，同埋 expand 明細 — 嗰個人名下每一筆簽賬（日期、商戶、卡、全額、佢佔幾多、係歸屬定分賬攤分、claim 狀態），方便照住逐筆收錢。傳 month 就只計嗰個月，唔傳就計全部月份。可以傳 cardId 只計某張信用卡嘅簽賬；唔傳就計晒所有卡。回傳埋 totals：全部 party 加埋嘅總額（已 Claim＋未 Claim）放喺頁底顯示。港幣同外幣簽賬分開列，外幣按原幣顯示唔折算。",
    request: z.object({
      month: monthStr.optional(),
      /** Only count transactions on this card; omitted = all cards. */
      cardId: z.number().int().positive().optional(),
    }),
    response: z.object({
      /** The queried month (YYYY-MM), or null when the summary
       *  covers every month. */
      month: z.string().nullable(),
      /** Grand total across every party (HKD): claimed + unclaimed. */
      totals: z.object({
        totalHkd: z.number(),
        claimedHkd: z.number(),
        unclaimedHkd: z.number(),
        otherCurrencies: z.array(
          z.object({ currency: z.string(), amount: z.number() }),
        ),
      }),
      parties: z.array(
        z.object({
          person: z.string(),
          /** Attributed (post-split) HKD total this person bears. */
          totalHkd: z.number(),
          claimedHkd: z.number(),
          unclaimedHkd: z.number(),
          /** Attributed totals in non-HKD currencies, kept separate. */
          otherCurrencies: z.array(
            z.object({ currency: z.string(), amount: z.number() }),
          ),
          entries: z.array(
            z.object({
              transactionId: z.number(),
              date: z.string(),
              merchant: z.string(),
              cardName: z.string().nullable(),
              /** Full transaction amount in its own currency. */
              amount: z.number(),
              currency: z.string(),
              /** The share attributed to this person. */
              shareAmount: z.number(),
              /** "owner" = this person owns the transaction;
               *  "split" = they bear a split share of someone else's. */
              role: z.enum(["owner", "split"]),
              /** Split percentage borne by the partner, when split. */
              splitPercent: z.number().nullable(),
              claimStatus: z.enum(["unclaimed", "claimed"]),
            }),
          ),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const allTxns = await db.select().from(schema.transactions);
      const monthTxns = allTxns
        .filter((t) => !args.month || t.date.startsWith(args.month))
        .filter((t) => !args.cardId || t.cardId === args.cardId)
        .sort((a, b) =>
          a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1,
        );
      const { cardNames } = await loadNameMaps(ctx);
      type Entry = {
        transactionId: number;
        date: string;
        merchant: string;
        cardName: string | null;
        amount: number;
        currency: string;
        shareAmount: number;
        role: "owner" | "split";
        splitPercent: number | null;
        claimStatus: "unclaimed" | "claimed";
      };
      const partyMap = new Map<
        string,
        {
          totalHkd: number;
          claimedHkd: number;
          unclaimedHkd: number;
          other: Map<string, number>;
          entries: Entry[];
        }
      >();
      const partyEntry = (p: string) => {
        const e = partyMap.get(p) ?? {
          totalHkd: 0,
          claimedHkd: 0,
          unclaimedHkd: 0,
          other: new Map<string, number>(),
          entries: [] as Entry[],
        };
        partyMap.set(p, e);
        return e;
      };
      const addEntry = (
        person: string,
        t: (typeof monthTxns)[number],
        share: number,
        role: "owner" | "split",
      ) => {
        if (share === 0) return;
        const e = partyEntry(person);
        const claimed = t.claimStatus === "claimed";
        if (t.currency === "HKD") {
          e.totalHkd += share;
          if (claimed) e.claimedHkd += share;
          else e.unclaimedHkd += share;
        } else {
          e.other.set(t.currency, (e.other.get(t.currency) ?? 0) + share);
        }
        e.entries.push({
          transactionId: t.id,
          date: t.date,
          merchant: t.merchant,
          cardName: t.cardId != null ? (cardNames.get(t.cardId) ?? null) : null,
          amount: t.amount,
          currency: t.currency,
          shareAmount: round2(share),
          role,
          splitPercent: role === "split" ? t.splitPercent : null,
          claimStatus: claimed ? "claimed" : "unclaimed",
        });
      };
      for (const t of monthTxns) {
        const { ownerShare, splitShare } = splitAmounts(t);
        addEntry(t.owner || "自己", t, ownerShare, "owner");
        if (t.splitWith) addEntry(t.splitWith, t, splitShare, "split");
      }
      const parties = [...partyMap.entries()]
        .map(([person, v]) => ({
          person,
          totalHkd: round2(v.totalHkd),
          claimedHkd: round2(v.claimedHkd),
          unclaimedHkd: round2(v.unclaimedHkd),
          otherCurrencies: [...v.other.entries()].map(
            ([currency, amount]) => ({ currency, amount: round2(amount) }),
          ),
          entries: v.entries,
        }))
        .sort((a, b) => b.unclaimedHkd - a.unclaimedHkd || b.totalHkd - a.totalHkd);
      const grandOther = new Map<string, number>();
      for (const v of partyMap.values()) {
        for (const [cur, amt] of v.other) {
          grandOther.set(cur, (grandOther.get(cur) ?? 0) + amt);
        }
      }
      const totals = {
        totalHkd: round2(
          parties.reduce((s, p) => s + p.totalHkd, 0),
        ),
        claimedHkd: round2(
          parties.reduce((s, p) => s + p.claimedHkd, 0),
        ),
        unclaimedHkd: round2(
          parties.reduce((s, p) => s + p.unclaimedHkd, 0),
        ),
        otherCurrencies: [...grandOther.entries()].map(
          ([currency, amount]) => ({ currency, amount: round2(amount) }),
        ),
      };
      return { month: args.month ?? null, totals, parties };
    },
  }),
} satisfies ActionsModule;
