import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api";
import {
  btnPrimary,
  CATEGORIES,
  CURRENCIES,
  FIELDS,
  fmtMoney,
  fmtReward,
  inputCls,
  labelCls,
  PAYMENT_METHODS,
  type Recommendation,
} from "./ui";

export function RecommendView() {
  const cards = useQuery({
    queryKey: ["cards"],
    queryFn: () => api.listCards({}),
  });
  const [merchant, setMerchant] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("HKD");
  const [paymentMethod, setPaymentMethod] = useState("in_store");
  const [category, setCategory] = useState<string>("其他");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Recommendation | null>(null);

  const ask = useMutation({
    mutationFn: async () =>
      await api.recommendCard({
        merchant: merchant.trim(),
        amount: Number(amount),
        currency,
        paymentMethod: paymentMethod as
          | "online"
          | "apple_pay"
          | "in_store"
          | "overseas"
          | "other",
        category,
      }),
    onSuccess: (res) => setResult(res),
    onError: (e) => setError(e instanceof Error ? e.message : "查詢失敗"),
  });

  const submit = () => {
    if (amount === "" || Number.isNaN(Number(amount)) || Number(amount) <= 0) {
      setError("請輸入正確金額");
      return;
    }
    setError(null);
    ask.mutate();
  };

  if (cards.isPending) return <p className="py-8 text-center">載入中…</p>;
  if (cards.error)
    return (
      <p role="alert" className="py-8 text-center text-[var(--alert)]">
        載入信用卡失敗，請重新整理。
      </p>
    );
  if ((cards.data?.cards.length ?? 0) === 0) {
    return (
      <div className="rounded-xl border border-dashed border-[var(--border)] p-6 text-center">
        <p className="font-bold">未有任何信用卡記錄</p>
        <p className="mt-1 text-sm text-[var(--dim)]">
          去「信用卡」頁新增你嘅卡同研究優惠之後，就可以喺度問嚟緊嘅消費用邊張卡最抵。
        </p>
      </div>
    );
  }

  const best = result?.results.find((r) => r.rewardValueHkd > 0) ?? null;
  // The gated offer with the highest would-be reward across all cards,
  // when reaching its gate would beat the best guaranteed reward.
  const potentialBest =
    result?.results
      .filter((r) => r.gateGap != null)
      .sort(
        (a, b) =>
          (b.gateGap?.potentialRewardValueHkd ?? 0) -
          (a.gateGap?.potentialRewardValueHkd ?? 0),
      )[0] ?? null;
  const potentialBeatsBest =
    potentialBest != null &&
    potentialBest.gateGap != null &&
    potentialBest.gateGap.potentialRewardValueHkd >
      (best?.rewardValueHkd ?? 0);

  return (
    <div className="space-y-4">
      <form
        className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2 className="text-lg font-bold">嚟緊呢筆消費，用邊張卡最抵？</h2>
        <div>
          <label className={labelCls} htmlFor="rec-merchant">
            商戶（可選）
          </label>
          <input
            id="rec-merchant"
            className={inputCls}
            {...FIELDS.recommendCard.merchant}
            value={merchant}
            onChange={(e) => setMerchant(e.target.value)}
            placeholder="唔填都得；填咗先配對到指定商戶優惠"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="rec-amount">
              金額
            </label>
            <input
              id="rec-amount"
              className={inputCls}
              {...FIELDS.recommendCard.amount}
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="1000"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="rec-currency">
              貨幣
            </label>
            <select
              id="rec-currency"
              className={inputCls}
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
            >
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="rec-method">
              付款方式
            </label>
            <select
              id="rec-method"
              className={inputCls}
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value)}
            >
              {PAYMENT_METHODS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="rec-category">
              消費類別
            </label>
            <select
              id="rec-category"
              className={inputCls}
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>
        {error && (
          <p role="alert" className="text-sm text-[var(--alert)]">
            {error}
          </p>
        )}
        <button type="submit" className={btnPrimary} disabled={ask.isPending}>
          {ask.isPending ? "計緊…" : "邊張卡回贈最高？"}
        </button>
        <p className="text-sm text-[var(--dim)]">
          比較嗰陣會跟返每張卡嘅登記狀態（未登記嘅優惠唔計）同本月已用嘅回贈上限（包括同組優惠嘅共用總上限）；里數以每里
          $0.10 折算，積分用較高嘅里數路徑折算（15 分換 1 里，即每分約
          $0.0067；高過兌現金嘅 250 分換
          $1），所以中銀 Cheers 嘅 10X 積分折合約 6.7%
          等值，唔係現金路徑嘅 4%。每月最低簽賬門檻係軟門檻：未達標嘅優惠會照列出本月仲差幾多先達標、達標後呢筆有幾多回贈，等你自己衡量追唔追 — 例如月尾嗰日差好遠先達標，揀第二張保證有回贈嘅卡可能著數啲。
        </p>
      </form>

      {result && (
        <section className="space-y-3">
          {best ? (
            <p className="rounded-xl bg-[var(--accent)] p-4 font-bold text-[var(--accent-text)]">
              推薦用「{best.cardName}」— 預計回贈{" "}
              {fmtReward(best.rewardAmount ?? 0, best.rewardUnit ?? "現金回贈")}
              {(best.rewardUnit === "里數" || best.rewardUnit === "積分") &&
                `（折合約 ${fmtMoney(best.rewardValueHkd)} 等值）`}
              {best.offerTitle && `，來自優惠「${best.offerTitle}」`}
            </p>
          ) : potentialBest ? (
            <p className="rounded-xl border border-dashed border-[var(--border)] p-4 text-center text-sm text-[var(--dim)]">
              呢筆消費暫時冇邊張卡有保證攞到嘅回贈；不過下面有卡係達標後先有回贈，睇吓仲差幾多再決定追唔追。
            </p>
          ) : (
            <p className="rounded-xl border border-dashed border-[var(--border)] p-4 text-center text-sm text-[var(--dim)]">
              呢筆消費暫時冇任何一張卡有計到嘅回贈（可能係優惠未登記，或者未有適用規則）。
            </p>
          )}
          {potentialBeatsBest && potentialBest && potentialBest.gateGap && (
            <p className="rounded-xl border border-[var(--reward)] p-4 text-sm">
              <span className="font-bold">達標後更高：</span>「
              {potentialBest.cardName}」嘅「
              {potentialBest.gateGap.offerTitle}」本月仲差{" "}
              {fmtMoney(potentialBest.gateGap.shortfallHkd)}{" "}
              先達到每月最低簽賬{" "}
              {fmtMoney(potentialBest.gateGap.gateThresholdHkd)}（本月剩{" "}
              {result.daysLeftInMonth} 日）；達標的話呢筆回贈{" "}
              {fmtReward(
                potentialBest.gateGap.potentialRewardAmount,
                potentialBest.gateGap.potentialRewardUnit,
              )}
              {potentialBest.gateGap.potentialRewardUnit !== "現金回贈" &&
                `（折合約 ${fmtMoney(potentialBest.gateGap.potentialRewardValueHkd)} 等值）`}
              ，高過而家保證最高嗰張。追唔追到個門檻，你自己衡量。
            </p>
          )}
          <div className="space-y-2">
            {result.results.map((r) => (
              <article
                key={r.cardId}
                className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span
                      className="h-8 w-8 shrink-0 rounded-md"
                      style={{ backgroundColor: r.color }}
                      aria-hidden
                    />
                    <div>
                      <p className="font-bold">
                        {r.cardName}
                        {best && r.cardId === best.cardId && (
                          <span className="ml-2 rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
                            最高回贈
                          </span>
                        )}
                        {potentialBeatsBest &&
                          potentialBest &&
                          r.cardId === potentialBest.cardId && (
                            <span className="ml-2 rounded-full border border-[var(--reward)] px-2 py-0.5 text-xs font-bold text-[var(--reward)]">
                              達標後最高
                            </span>
                          )}
                      </p>
                      <p className="text-sm text-[var(--dim)]">
                        尾號 {r.last4}
                        {r.offerTitle && ` · ${r.offerTitle}`}
                      </p>
                    </div>
                  </div>
                  <div className="text-right">
                    {r.rewardAmount != null ? (
                      <>
                        <p className="font-black tabular-nums text-[var(--reward)]">
                          {fmtReward(r.rewardAmount, r.rewardUnit ?? "現金回贈")}
                        </p>
                        {(r.rewardUnit === "里數" || r.rewardUnit === "積分") && (
                          <p className="text-sm text-[var(--dim)]">
                            折合約 {fmtMoney(r.rewardValueHkd)} 等值
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="text-sm text-[var(--dim)]">
                        {r.gateGap ? "未達門檻，暫未有回贈" : "冇回贈"}
                      </p>
                    )}
                  </div>
                </div>
                {r.gateGap && (
                  <div className="mt-2 rounded-lg border border-dashed border-[var(--reward)] p-2 text-sm">
                    <p>
                      「{r.gateGap.offerTitle}」要本月簽滿{" "}
                      {fmtMoney(r.gateGap.gateThresholdHkd)}
                      先有回贈：呢張卡本月已簽 {fmtMoney(r.monthSpendHkd)}
                      ，計埋呢筆共 {fmtMoney(r.gateGap.projectedSpendHkd)}
                      ，仲差 {fmtMoney(r.gateGap.shortfallHkd)}（本月剩{" "}
                      {result.daysLeftInMonth} 日）。
                    </p>
                    <p className="mt-1">
                      達標的話呢筆回贈{" "}
                      <span className="font-bold text-[var(--reward)]">
                        {fmtReward(
                          r.gateGap.potentialRewardAmount,
                          r.gateGap.potentialRewardUnit,
                        )}
                      </span>
                      {r.gateGap.potentialRewardUnit !== "現金回贈" &&
                        `（折合約 ${fmtMoney(r.gateGap.potentialRewardValueHkd)} 等值）`}
                      {r.rewardValueHkd > 0 &&
                        r.gateGap.potentialRewardValueHkd > r.rewardValueHkd &&
                        `，比而家呢張卡保證攞到嘅 ${fmtMoney(r.rewardValueHkd)} 等值更高`}
                      。
                    </p>
                  </div>
                )}
                {r.note && (
                  <p className="mt-1 text-sm text-[var(--alert)]">{r.note}</p>
                )}
              </article>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
