import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api } from "./api";
import {
  currentMonth,
  fmtMoney,
  fmtReward,
  inputCls,
  labelCls,
  methodLabel,
  monthLabel,
  OFFER_METHODS,
  useTransactionMonths,
  type AllOffer,
} from "./ui";

/**
 * 優惠總覽 — every offer on every card in one list, with filters
 * (search / card / category / payment method / registration status /
 * only offers with related spending in the selected month) and, per
 * offer, an expandable breakdown of the selected month's related
 * transactions: which ones actually earned from this offer, which
 * were won by another offer on the same card, and which earned
 * nothing (with the engine's note, e.g. unregistered or gate not
 * met). Offer gates and caps are inherently monthly, so the month is
 * a filter dropdown (default: this month) rather than a pager.
 */

type RegFilter = "all" | "unregistered" | "registered" | "not_required";

const REG_FILTERS: { value: RegFilter; label: string }[] = [
  { value: "all", label: "全部登記狀態" },
  { value: "unregistered", label: "要登記但未登記" },
  { value: "registered", label: "已登記" },
  { value: "not_required", label: "唔使登記" },
];

function rateLabel(o: AllOffer): string {
  if (o.ratePercent != null) return `${o.ratePercent}% ${o.rewardUnit}`;
  if (o.pointsPerUnit != null)
    return `每 $1 賺 ${o.pointsPerUnit} ${o.rewardUnit}`;
  return o.rewardUnit;
}

function capLabel(o: AllOffer, n: number): string {
  return o.rewardUnit === "現金回贈" || o.rewardUnit.includes("Dollars")
    ? `$${n.toLocaleString("en-HK")}`
    : `${n.toLocaleString("en-HK")} ${o.rewardUnit}`;
}

function OfferRow({
  offer,
  month,
  goCards,
}: {
  offer: AllOffer;
  month: string;
  goCards: () => void;
}) {
  const [open, setOpen] = useState(false);
  const panelId = `offer-txns-${offer.id}`;

  const conditions: string[] = [];
  if (!offer.paymentMethods.includes("any")) {
    conditions.push(
      offer.paymentMethods
        .map((m) => OFFER_METHODS.find((x) => x.value === m)?.label ?? m)
        .join("／"),
    );
  }
  if (offer.merchantKeywords.length) {
    conditions.push(`指定商戶：${offer.merchantKeywords.join("、")}`);
  }
  if (offer.categories.length) {
    conditions.push(`類別：${offer.categories.join("、")}`);
  }
  if (offer.validFrom || offer.validTo) {
    conditions.push(
      `${offer.validFrom ?? "即日起"} 至 ${offer.validTo ?? "另行通知"}`,
    );
  }

  const earnedCount = offer.transactions.filter(
    (t) => t.status === "earned",
  ).length;

  return (
    <article className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-sm text-[var(--dim)]">
            <span
              className="inline-block h-3 w-3 shrink-0 rounded-full"
              style={{ backgroundColor: offer.cardColor }}
              aria-hidden="true"
            />
            <span className="truncate font-bold">{offer.cardName}</span>
          </p>
          <h3 className="mt-1 font-bold leading-snug">{offer.title}</h3>
          <p className="text-xl font-black tabular-nums text-[var(--reward)]">
            {rateLabel(offer)}
          </p>
        </div>
        {offer.requiresRegistration &&
          (offer.registered ? (
            <span className="shrink-0 rounded-full bg-[var(--accent)] px-2 py-1 text-xs font-bold text-[var(--accent-text)]">
              已登記
            </span>
          ) : (
            <span className="shrink-0 rounded-full bg-[var(--alert)] px-2 py-1 text-xs font-bold text-white">
              未登記
            </span>
          ))}
      </div>

      {offer.description && (
        <p className="mt-1 text-sm text-[var(--dim)]">{offer.description}</p>
      )}
      {conditions.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-sm text-[var(--dim)]">
          {conditions.map((c) => (
            <li key={c}>・{c}</li>
          ))}
        </ul>
      )}

      {/* Selected month at a glance */}
      <div className="mt-3 space-y-1 border-t border-[var(--border)] pt-2 text-sm">
        <p>
          {monthLabel(month)}相關簽賬{" "}
          <strong>{offer.relatedCount} 筆</strong>
          {offer.relatedSpendHkd > 0 && (
            <>
              {" "}· 合共 {fmtMoney(offer.relatedSpendHkd)}
            </>
          )}
          {offer.earnedRewardAmount > 0 ? (
            <>
              {" "}· 其中 {earnedCount} 筆經呢條優惠賺到{" "}
              <strong className="text-[var(--reward)]">
                {fmtReward(offer.earnedRewardAmount, offer.rewardUnit).replace(/^\+/, "")}
              </strong>
              {offer.rewardUnit !== "現金回贈" &&
                offer.earnedRewardValueHkd > 0 &&
                `（約 ${fmtMoney(offer.earnedRewardValueHkd)} 等值）`}
            </>
          ) : (
            offer.relatedCount > 0 && " · 未有簽賬經呢條優惠賺到回贈"
          )}
        </p>
        {offer.gateThresholdHkd != null &&
          (offer.gateMet ? (
            <p>
              每月門檻 {fmtMoney(offer.gateThresholdHkd)}：
              <strong>已達標</strong>（呢張卡喺所選月份已簽{" "}
              {fmtMoney(offer.gateProgressHkd)}）
              {offer.poolKey && "，同組優惠合併計算"}
            </p>
          ) : (
            <p>
              每月門檻 {fmtMoney(offer.gateThresholdHkd)}：呢張卡喺所選月份已簽{" "}
              {fmtMoney(offer.gateProgressHkd)}，
              <strong>
                仲差{" "}
                {fmtMoney(offer.gateThresholdHkd - offer.gateProgressHkd)}
              </strong>
              {offer.poolKey && "（同組優惠合併計算）"}
            </p>
          ))}
        {offer.monthlyCap != null && (
          <p className="tabular-nums">
            呢條優惠每月上限 {capLabel(offer, offer.monthlyCap)}
            {offer.earnedRewardAmount > 0 &&
              `，所選月份已賺 ${capLabel(offer, offer.earnedRewardAmount)}`}
          </p>
        )}
        {offer.poolMonthlyCap != null && offer.poolCapUsed != null && (
          <p className="tabular-nums">
            共用總上限 {capLabel(offer, offer.poolMonthlyCap)}
            ，所選月份同組已用 {capLabel(offer, offer.poolCapUsed)}
          </p>
        )}
        {offer.requiresRegistration && !offer.registered && (
          <p className="font-bold text-[var(--alert)]">
            未登記，呢條優惠唔會計回贈 —{" "}
            <button
              type="button"
              className="underline"
              onClick={goCards}
            >
              去「信用卡」頁登記
            </button>
          </p>
        )}
        {offer.sourceUrl && (
          <p>
            來源：
            <a
              className="underline"
              href={offer.sourceUrl}
              target="_blank"
              rel="noreferrer"
            >
              {offer.sourceName ?? offer.sourceUrl}
            </a>
          </p>
        )}
      </div>

      {offer.relatedCount > 0 ? (
        <button
          type="button"
          className="mt-3 rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm font-bold"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((v) => !v)}
        >
          {open
            ? "收埋相關簽賬"
            : `睇所選月份相關簽賬（${offer.relatedCount} 筆）`}
        </button>
      ) : (
        <p className="mt-3 text-sm text-[var(--dim)]">
          {monthLabel(month)}未有符合呢條優惠條件嘅簽賬。
        </p>
      )}

      {open && (
        <div id={panelId} className="mt-2 border-t border-[var(--border)]">
          {offer.transactions.map((t) => (
            <div
              key={t.transactionId}
              className="flex items-start gap-3 border-b border-[var(--border)] py-2 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate font-bold">{t.merchant}</p>
                <p className="text-sm text-[var(--dim)]">
                  {t.date} · {methodLabel(t.paymentMethod)} · {t.category}
                </p>
                {t.status === "other_offer" && (
                  <p className="text-sm text-[var(--dim)]">
                    回贈由另一條優惠「{t.matchedOfferTitle ?? "其他優惠"}」攞咗
                  </p>
                )}
                {t.status === "no_reward" && t.rewardNote && (
                  <p className="text-sm text-[var(--alert)]">{t.rewardNote}</p>
                )}
                {t.status === "no_reward" && !t.rewardNote && (
                  <p className="text-sm text-[var(--dim)]">未有回贈</p>
                )}
              </div>
              <div className="shrink-0 text-right">
                <p className="font-black tabular-nums">
                  {fmtMoney(t.amount, t.currency)}
                </p>
                {t.status === "earned" &&
                t.rewardAmount != null &&
                t.rewardUnit ? (
                  <p className="text-sm font-bold tabular-nums text-[var(--reward)]">
                    {fmtReward(t.rewardAmount, t.rewardUnit)}
                    {t.rewardUnit !== "現金回贈" &&
                      t.rewardValueHkd != null &&
                      `（約 ${fmtMoney(t.rewardValueHkd)}）`}
                  </p>
                ) : t.rewardAmount != null && t.rewardUnit ? (
                  <p className="text-sm tabular-nums text-[var(--dim)]">
                    {fmtReward(t.rewardAmount, t.rewardUnit)}
                  </p>
                ) : null}
              </div>
            </div>
          ))}
          <p className="py-2 text-sm text-[var(--dim)]">
            「相關」＝喺呢張卡簽、又符合呢條優惠嘅付款方式／商戶／類別／有效期條件；每筆簽賬只會由回贈最高嗰條優惠計一次，所以有啲相關簽賬會由另一條優惠攞咗。
          </p>
        </div>
      )}
    </article>
  );
}

export function OffersView({ goCards }: { goCards: () => void }) {
  // Gates / caps are judged per calendar month, so a month is always
  // selected here — via a filter dropdown, defaulting to this month.
  // Options: every month that has transactions, plus this month.
  const [month, setMonth] = useState(currentMonth());
  const txnMonths = useTransactionMonths();
  const monthOptions = useMemo(() => {
    const set = new Set<string>([...txnMonths, currentMonth()]);
    return [...set].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  }, [txnMonths]);
  const data = useQuery({
    queryKey: ["all-offers", month],
    queryFn: () => api.listAllOffers({ month }),
  });
  const [search, setSearch] = useState("");
  const [cardFilter, setCardFilter] = useState<string>("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [methodFilter, setMethodFilter] = useState<string>("all");
  const [regFilter, setRegFilter] = useState<RegFilter>("all");
  const [onlyRelated, setOnlyRelated] = useState(false);

  const offers = useMemo(() => data.data?.offers ?? [], [data.data]);

  const cardOptions = useMemo(() => {
    const seen = new Map<number, string>();
    for (const o of offers) {
      if (!seen.has(o.cardId)) seen.set(o.cardId, o.cardName);
    }
    return [...seen.entries()].map(([id, name]) => ({ id, name }));
  }, [offers]);

  const categoryOptions = useMemo(() => {
    const set = new Set<string>();
    for (const o of offers) for (const c of o.categories) set.add(c);
    return [...set].sort();
  }, [offers]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return offers.filter((o) => {
      if (cardFilter !== "all" && o.cardId !== Number(cardFilter))
        return false;
      // An offer with no category restriction applies to every category.
      if (
        categoryFilter !== "all" &&
        o.categories.length > 0 &&
        !o.categories.includes(categoryFilter)
      )
        return false;
      if (
        methodFilter !== "all" &&
        !o.paymentMethods.includes("any") &&
        !o.paymentMethods.includes(methodFilter)
      )
        return false;
      if (regFilter === "unregistered" && !(o.requiresRegistration && !o.registered))
        return false;
      if (regFilter === "registered" && !(o.requiresRegistration && o.registered))
        return false;
      if (regFilter === "not_required" && o.requiresRegistration) return false;
      if (onlyRelated && o.relatedCount === 0) return false;
      if (q) {
        const hay = [
          o.title,
          o.description,
          o.cardName,
          o.rewardUnit,
          ...o.merchantKeywords,
          ...o.categories,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [offers, search, cardFilter, categoryFilter, methodFilter, regFilter, onlyRelated]);

  if (data.isPending) return <p className="py-8 text-center">載入中…</p>;
  if (data.error || !data.data)
    return (
      <p role="alert" className="py-8 text-center text-[var(--alert)]">
        載入優惠失敗，請重新整理。
      </p>
    );

  const unregisteredCount = offers.filter(
    (o) => o.requiresRegistration && !o.registered,
  ).length;
  const totalEarnedValue = offers.reduce(
    (s, o) => s + o.earnedRewardValueHkd,
    0,
  );
  const hasFilters =
    search.trim() !== "" ||
    cardFilter !== "all" ||
    categoryFilter !== "all" ||
    methodFilter !== "all" ||
    regFilter !== "all" ||
    onlyRelated;
  const clearFilters = () => {
    setSearch("");
    setCardFilter("all");
    setCategoryFilter("all");
    setMethodFilter("all");
    setRegFilter("all");
    setOnlyRelated(false);
  };

  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-[var(--accent)] p-5 text-[var(--accent-text)]">
        <p className="text-sm opacity-80">{monthLabel(month)} 優惠總覽</p>
        <p className="mt-1 text-3xl font-black leading-tight">
          共 {offers.length} 條優惠
        </p>
        <p className="mt-2 text-sm opacity-80">
          {unregisteredCount > 0
            ? `其中 ${unregisteredCount} 條要登記但未登記，未登記唔會計回贈。`
            : "冇未登記嘅優惠。"}
          {totalEarnedValue > 0 &&
            ` 所選月份經各條優惠賺到約 ${fmtMoney(Math.round(totalEarnedValue * 100) / 100)} 等值回贈。`}
        </p>
        <p className="mt-1 text-sm opacity-80">
          撳開每條優惠，就睇到所選月份有邊啲相關簽賬同賺咗幾多。
        </p>
      </section>

      {offers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border)] p-6 text-center">
          <p className="font-bold">未有任何優惠規則</p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            去「信用卡」頁揀一張卡，撳「研究最新優惠」或者人手加入，優惠就會喺呢度一次過列晒出嚟。
          </p>
          <button
            type="button"
            className="mt-3 rounded-lg bg-[var(--accent)] px-4 py-2 text-base font-bold text-[var(--accent-text)]"
            onClick={goCards}
          >
            去信用卡頁
          </button>
        </div>
      ) : (
        <>
          <section
            className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4"
            aria-label="篩選優惠"
          >
            <div>
              <label className={labelCls} htmlFor="offer-month-filter">
                月份（門檻／上限按月計）
              </label>
              <select
                id="offer-month-filter"
                className={inputCls}
                value={month}
                onChange={(e) => setMonth(e.target.value)}
              >
                {monthOptions.map((m) => (
                  <option key={m} value={m}>
                    {monthLabel(m)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="offer-search">
                搜尋優惠、商戶或卡名
              </label>
              <input
                id="offer-search"
                className={inputCls}
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="例如：Amazon、餐飲、Cheers"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls} htmlFor="offer-card-filter">
                  信用卡
                </label>
                <select
                  id="offer-card-filter"
                  className={inputCls}
                  value={cardFilter}
                  onChange={(e) => setCardFilter(e.target.value)}
                >
                  <option value="all">全部信用卡</option>
                  {cardOptions.map((c) => (
                    <option key={c.id} value={String(c.id)}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls} htmlFor="offer-reg-filter">
                  登記狀態
                </label>
                <select
                  id="offer-reg-filter"
                  className={inputCls}
                  value={regFilter}
                  onChange={(e) => setRegFilter(e.target.value as RegFilter)}
                >
                  {REG_FILTERS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls} htmlFor="offer-cat-filter">
                  適用類別
                </label>
                <select
                  id="offer-cat-filter"
                  className={inputCls}
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                >
                  <option value="all">全部類別</option>
                  {categoryOptions.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls} htmlFor="offer-method-filter">
                  付款方式
                </label>
                <select
                  id="offer-method-filter"
                  className={inputCls}
                  value={methodFilter}
                  onChange={(e) => setMethodFilter(e.target.value)}
                >
                  <option value="all">任何方式</option>
                  {OFFER_METHODS.filter((m) => m.value !== "any").map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-base">
                <input
                  type="checkbox"
                  className="h-5 w-5"
                  checked={onlyRelated}
                  onChange={(e) => setOnlyRelated(e.target.checked)}
                />
                只睇所選月份有相關簽賬嘅優惠
              </label>
              {hasFilters && (
                <button
                  type="button"
                  className="ml-auto rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm font-bold"
                  onClick={clearFilters}
                >
                  清除篩選
                </button>
              )}
            </div>
            <p className="text-sm text-[var(--dim)]" aria-live="polite">
              顯示 {filtered.length} / {offers.length} 條優惠
            </p>
          </section>

          {filtered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border)] p-6 text-center">
              <p className="font-bold">冇優惠符合而家嘅篩選</p>
              <p className="mt-1 text-sm text-[var(--dim)]">
                試吓放寬條件，或者清除篩選睇返全部。
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {filtered.map((o) => (
                <OfferRow
                  key={o.id}
                  offer={o}
                  month={month}
                  goCards={goCards}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
