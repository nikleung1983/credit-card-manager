// Drizzle schema for the credit-card manager.
//
// Tables:
//   cards           — the user's credit cards, incl. the first 6 digits
//                     (BIN) and every Apple Pay device account number
//                     (one per device the card is added to), used to map
//                     receipts.
//   offers          — reward rules per card (researched from the issuer or
//                     typed in by the user), with structured conditions:
//                     payment methods, merchant keywords, categories,
//                     monthly minimum spend, monthly reward cap, and
//                     whether registration is required / done.
//   transactions    — the user's spending ledger; reward fields are the
//                     deterministic engine's estimate for that row.
//   statements      — uploaded statement files (blob) and parse status.
//   statement_lines — lines extracted from a statement, reconciled against
//                     transactions (matched / imported / ignored).

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const cards = sqliteTable("cards", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  bank: text("bank").notNull().default(""),
  network: text("network").notNull().default(""),
  /** Physical card number last 4 digits. */
  last4: text("last4").notNull(),
  /** Physical card number first 6 digits (BIN/IIN). Receipts often print
   *  the first digits alongside the last 4, so storing them disambiguates
   *  cards that share a last-4. Null when the user has not recorded it. */
  first6: text("first6"),
  /** Legacy single Apple Pay device number last-4; superseded by
   *  applePayNumbers (kept so the migration can carry old values over). */
  applePayLast4: text("apple_pay_last4"),
  /** JSON array of Apple Pay device account numbers, one per device the
   *  card is added to: [{ last4, first6 | null, label }]. The device
   *  account number differs per device, so a card can have several. A
   *  device number's leading digits are NOT the physical card's BIN
   *  (Apple assigns a different prefix), so receipt matching for Apple
   *  Pay numbers uses the last 4 digits only; first6 is kept null for
   *  device numbers. cards.network is derived from the physical card's
   *  first6 leading digit(s) (4 = Visa, 5/2 = Mastercard, …). */
  applePayNumbers: text("apple_pay_numbers").notNull().default("[]"),
  /** Day of month (1–31) this card's statement is issued, learned from
   *  the statementDate of uploaded statements (or set by hand). Used to
   *  project the next statement date: same day next month, clamped to
   *  the month's last day (e.g. 31 → Feb 28). Null = not recorded yet. */
  statementDayOfMonth: integer("statement_day_of_month"),
  /** The next-statement date (YYYY-MM-DD) whose +2-day check reminder
   *  the user has already marked as checked, so that cycle stops
   *  nagging. Null = nothing dismissed. */
  statementReminderDismissedFor: text("statement_reminder_dismissed_for"),
  /** Hex colour used for the card tile in the UI. */
  color: text("color").notNull().default("#0c3b2e"),
  note: text("note").notNull().default(""),
  researchStatus: text("research_status", {
    enum: ["idle", "researching", "done", "failed"],
  })
    .notNull()
    .default("idle"),
  researchedAt: integer("researched_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const offers = sqliteTable("offers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  cardId: integer("card_id")
    .notNull()
    .references(() => cards.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  /** Cashback-equivalent percentage, e.g. 5 means 5%. Null when the reward
   *  is expressed purely in points/miles per dollar (see pointsPerUnit). */
  ratePercent: real("rate_percent"),
  /** Points or miles earned per 1 unit of currency, when applicable. */
  pointsPerUnit: real("points_per_unit"),
  /** What the reward is paid in, e.g. "現金回贈", "+FUN Dollars", "里數", "積分". */
  rewardUnit: text("reward_unit").notNull().default("現金回贈"),
  /** JSON array of payment methods: any | online | apple_pay | in_store | overseas. */
  paymentMethods: text("payment_methods").notNull().default("[\"any\"]"),
  /** JSON array of merchant name keywords (case-insensitive substring). */
  merchantKeywords: text("merchant_keywords").notNull().default("[]"),
  /** JSON array of spending-category keys this offer applies to. */
  categories: text("categories").notNull().default("[]"),
  /** Monthly eligible spend (HKD) required before this offer pays out. */
  minMonthlySpend: real("min_monthly_spend"),
  /** Monthly cap on the reward amount earned from this offer. */
  monthlyCap: real("monthly_cap"),
  /** Shared-pool key: offers on the same card with the same non-null
   *  poolKey belong to one promotion whose monthly minimum-spend gate
   *  and monthly reward cap are SHARED across the whole pool, on top of
   *  each offer's own cap. Examples: BOC Cheers 10X 餐飲／寵物 +
   *  外幣 share one HK$5,000 monthly gate and one 300,000-point monthly
   *  total cap (individual caps 100,000 / 250,000 still apply first);
   *  Hang Seng MMPOWER bonus categories share one HK$3,000 gate and one
   *  $500 +FUN Dollars monthly cap. Null = the offer stands alone and
   *  only its own minMonthlySpend / monthlyCap apply. Pooled offers
   *  must share the same rewardUnit — pool usage is tracked per unit. */
  poolKey: text("pool_key"),
  /** Shared monthly minimum spend (HKD) for the pool; when set on a
   *  pooled offer it replaces minMonthlySpend as the gate (the gate is
   *  the card's total eligible HKD spend that month, counted once for
   *  the whole pool — not per offer). */
  poolMinSpend: real("pool_min_spend"),
  /** Shared monthly reward cap for the whole pool, in the pool's
   *  reward unit; applied after each offer's own monthlyCap. */
  poolMonthlyCap: real("pool_monthly_cap"),
  requiresRegistration: integer("requires_registration", { mode: "boolean" })
    .notNull()
    .default(false),
  registered: integer("registered", { mode: "boolean" })
    .notNull()
    .default(false),
  /** Reference number given when the user registered for this offer
   *  (登記編號), kept as the record that registration happened. The
   *  reward engine only counts an offer that requires registration when
   *  `registered` is true. Null when not registered / no ref was given. */
  registrationRef: text("registration_ref"),
  /** Inclusive validity dates, YYYY-MM-DD; null = open-ended. */
  validFrom: text("valid_from"),
  validTo: text("valid_to"),
  sourceUrl: text("source_url"),
  sourceName: text("source_name"),
  origin: text("origin", { enum: ["researched", "manual"] })
    .notNull()
    .default("manual"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const transactions = sqliteTable("transactions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** Null while a receipt could not be mapped to a card and awaits the user. */
  cardId: integer("card_id").references(() => cards.id, {
    onDelete: "set null",
  }),
  /** Calendar date of the purchase, YYYY-MM-DD (Asia/Hong_Kong). */
  date: text("date").notNull(),
  merchant: text("merchant").notNull(),
  amount: real("amount").notNull(),
  currency: text("currency").notNull().default("HKD"),
  /** Original foreign-currency amount when the purchase was made in
   *  a foreign currency but the recorded `amount` is the charged /
   *  statement amount (usually HKD) — e.g. a JPY 12,800 purchase in
   *  Japan billed as HK$520: amount=520, currency=HKD,
   *  foreignAmount=12800, foreignCurrency=JPY. Both null for a plain
   *  domestic transaction; the pair is only meaningful together. */
  foreignAmount: real("foreign_amount"),
  foreignCurrency: text("foreign_currency"),
  paymentMethod: text("payment_method", {
    enum: ["online", "apple_pay", "in_store", "overseas", "other"],
  })
    .notNull()
    .default("in_store"),
  category: text("category").notNull().default("其他"),
  /** Whose spending this is / who is responsible for it — free text
   *  chosen by the user (e.g. 自己, Joe, 屋企). Never hard-coded: any
   *  label the user types is stored as-is. Defaults to 自己. */
  owner: text("owner").notNull().default("自己"),
  /** Who this transaction is split with (free text, e.g. Joe); null
   *  when the transaction is not split. */
  splitWith: text("split_with"),
  /** Percentage of the amount borne by the split partner (e.g. 50
   *  means the partner covers 50% and the owner covers the rest).
   *  Null when not split. The owner's share is amount − split share. */
  splitPercent: real("split_percent"),
  /** Whether the money for this transaction has been claimed back
   *  (claim 返) from whoever is responsible for it. "unclaimed" is the
   *  default; "claimed" once the user marks it settled — either per
   *  transaction or in bulk per responsible person. Per-person
   *  claimed / unclaimed totals in the summary apply this status to
   *  each person's attributed share of the transaction. */
  claimStatus: text("claim_status", { enum: ["unclaimed", "claimed"] })
    .notNull()
    .default("unclaimed"),
  /** When the transaction was marked claimed; null while unclaimed. */
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
  note: text("note").notNull().default(""),
  /** Which uploaded statement this transaction belongs to, when it
   *  has been reconciled against one. Kept in sync with
   *  statement_lines.matched_transaction_id (the line is the
   *  per-statement record; this column is the transaction-side view
   *  the user asked for): set when a statement upload auto-matches
   *  the transaction, when a line is imported or hand-linked, and
   *  clearable / assignable by hand in the transaction form. A
   *  transaction reconciled against several statements points at the
   *  most recently linked one. Null = not on any statement yet. */
  statementId: integer("statement_id").references(() => statements.id, {
    onDelete: "set null",
  }),
  receiptBlobKey: text("receipt_blob_key"),
  /** Reward-engine output: which offer applied and the estimated reward. */
  matchedOfferId: integer("matched_offer_id").references(() => offers.id, {
    onDelete: "set null",
  }),
  rewardAmount: real("reward_amount"),
  rewardUnit: text("reward_unit"),
  /** Human-readable explanation, e.g. why a better offer did not apply. */
  rewardNote: text("reward_note"),
  source: text("source", { enum: ["manual", "receipt", "statement"] })
    .notNull()
    .default("manual"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const statements = sqliteTable("statements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  cardId: integer("card_id").references(() => cards.id, {
    onDelete: "set null",
  }),
  /** Actual rewards printed on the statement for this period, as
   *  entered by the user at upload (or corrected afterwards) — or
   *  auto-extracted from the statement's reward summary when the
   *  user did not enter them. JSON array: [{ unit, amount }], e.g.
   *  [{ unit: "積分", amount: 12500 }]. Empty array = not recorded
   *  yet. The server compares these against the engine's calculated
   *  rewards summed from the transactions linked to this statement
   *  (matched / imported lines) to verify the bank credited the
   *  right points / miles / cashback. */
  actualRewards: text("actual_rewards").notNull().default("[]"),
  /** The statement's own issue date (出單日期), YYYY-MM-DD — read from
   *  the statement by OCR when possible, otherwise entered/confirmed
   *  by the user at upload. Its day-of-month is mirrored onto the
   *  card's statementDayOfMonth so the next cycle can be projected:
   *  next statement = same day next month, check reminder = that
   *  date + 2 days. Null when not recorded yet. */
  statementDate: text("statement_date"),
  label: text("label").notNull().default(""),
  fileBlobKey: text("file_blob_key"),
  fileMime: text("file_mime"),
  fileName: text("file_name"),
  status: text("status", { enum: ["parsed", "failed"] })
    .notNull()
    .default("parsed"),
  errorNote: text("error_note"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const statementLines = sqliteTable("statement_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  statementId: integer("statement_id")
    .notNull()
    .references(() => statements.id, { onDelete: "cascade" }),
  date: text("date").notNull(),
  description: text("description").notNull(),
  amount: real("amount").notNull(),
  currency: text("currency").notNull().default("HKD"),
  /** Original foreign-currency amount printed on the statement for
   *  this line when it differs from the charged amount (e.g. the
   *  statement shows JPY 12,800 billed as HK$520). Carried into the
   *  transaction when the line is imported. Both null otherwise. */
  foreignAmount: real("foreign_amount"),
  foreignCurrency: text("foreign_currency"),
  status: text("status", {
    enum: ["unmatched", "matched", "imported", "ignored"],
  })
    .notNull()
    .default("unmatched"),
  matchedTransactionId: integer("matched_transaction_id").references(
    () => transactions.id,
    { onDelete: "set null" },
  ),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
