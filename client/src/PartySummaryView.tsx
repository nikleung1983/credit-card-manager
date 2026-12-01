import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api";
import { fmtMoney, inputCls, labelCls, MonthFilter, monthLabel } from "./ui";

/**
 * 收錢總結 — per-party view for collecting money back: each person's
 * attributed total (after splits), claimed / unclaimed split, and an
 * expandable per-transaction breakdown to check off while collecting.
 * A month filter narrows every figure to one month (no month chosen
 * = all months) and a card filter narrows to one credit card (no
 * card chosen = all cards); the page ends with a grand total across
 * all parties (claimed + unclaimed).
 */
export function PartySummaryView() {
  // Month filter: "" = 全部月份; otherwise one YYYY-MM.
  const [monthFilter, setMonthFilter] = useState("");
  const scopeLabel = monthFilter ? monthLabel(monthFilter) : "全部月份";
  const [fCard, setFCard] = useState("");
  const cardsQ = useQuery({
    queryKey: ["cards"],
    queryFn: () => api.listCards({}),
  });
  const summary = useQuery({
    queryKey: ["party-summary", monthFilter, fCard],
    queryFn: () =>
      api.getPartySummary({
        ...(monthFilter ? { month: monthFilter } : {}),
        ...(fCard ? { cardId: Number(fCard) } : {}),
      }),
  });
  const selectedCard = cardsQ.data?.cards.find(
    (c) => fCard && c.id === Number(fCard),
  );
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["party-summary"] });
    void queryClient.invalidateQueries({ queryKey: ["summary"] });
    void queryClient.invalidateQueries({ queryKey: ["transactions"] });
  };

  const markClaimed = useMutation({
    mutationFn: async (person: string) =>
      await api.markPersonClaimed({
        ...(monthFilter ? { month: monthFilter } : {}),
        person,
        ...(fCard ? { cardId: Number(fCard) } : {}),
      }),
    onSuccess: () => {
      setError(null);
      invalidate();
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "標記失敗，請再試一次"),
  });

  const toggleTxn = useMutation({
    mutationFn: async (args: { id: number; claimed: boolean }) =>
      await api.setTransactionClaimed({
        id: args.id,
        claimed: args.claimed,
      }),
    onSuccess: () => {
      setError(null);
      invalidate();
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "標記失敗，請再試一次"),
  });

  if (summary.isPending) return <p className="py-8 text-center">載入中…</p>;
  if (summary.error || !summary.data)
    return (
      <p role="alert" className="py-8 text-center text-[var(--alert)]">
        載入收錢總結失敗，請重新整理。
      </p>
    );
  const { parties, totals } = summary.data;
  const totalUnclaimed = totals.unclaimedHkd;
  const totalClaimed = totals.claimedHkd;

  const toggleExpand = (person: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(person)) next.delete(person);
      else next.add(person);
      return next;
    });

  return (
    <div className="space-y-4">
      <section className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <MonthFilter
            id="party-filter-month"
            value={monthFilter}
            onChange={(v) => {
              setMonthFilter(v);
              setExpanded(new Set());
            }}
          />
          <div>
            <label className={labelCls} htmlFor="party-filter-card">
              信用卡篩選
            </label>
            <select
              id="party-filter-card"
              className={inputCls}
              value={fCard}
              onChange={(e) => {
                setFCard(e.target.value);
                setExpanded(new Set());
              }}
            >
              <option value="">全部信用卡</option>
              {cardsQ.data?.cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}（尾 {c.last4}）
                </option>
              ))}
            </select>
          </div>
        </div>
        <p className="text-sm text-[var(--dim)]">
          月份唔揀就計晒全部月份，揀一張卡就淨係計嗰張卡嘅簽賬。下面每個人嘅金額同頁底總額都會跟住啲篩選行。
        </p>
      </section>
      <section className="rounded-2xl bg-[var(--accent)] p-5 text-[var(--accent-text)]">
        <p className="text-sm opacity-80">
          {scopeLabel} 收錢總結
          {selectedCard ? ` · 只計 ${selectedCard.name}` : " · 全部信用卡"}
        </p>
        {totalUnclaimed > 0 ? (
          <p className="mt-1 text-3xl font-black tabular-nums leading-tight">
            仲有 {fmtMoney(totalUnclaimed)} 未收返
          </p>
        ) : (
          <p className="mt-1 text-3xl font-black leading-tight">
            全部錢已收返
          </p>
        )}
        {totalClaimed > 0 && (
          <p className="mt-2 text-sm opacity-80">
            已 Claim 返 {fmtMoney(totalClaimed)}（港幣，分賬後實際佔額計）
          </p>
        )}
        <p className="mt-1 text-sm opacity-80">
          撳開每個人可以睇晒佢名下每一筆簽賬，照住逐筆收錢、逐筆 mark 已
          Claim。
        </p>
      </section>

      {error && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {error}
        </p>
      )}

      {parties.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border)] p-6 text-center">
          <p className="font-bold">
            {selectedCard
              ? `${scopeLabel} ${selectedCard.name} 未有任何簽賬`
              : `${scopeLabel}未有任何簽賬`}
          </p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            記咗簽賬之後，呢度會按負責人列出每人要俾返幾多錢。
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {parties.map((p) => {
            const isOpen = expanded.has(p.person);
            const panelId = `party-panel-${p.person}`;
            return (
              <article
                key={p.person}
                className="rounded-xl border border-[var(--border)] bg-[var(--surface)]"
              >
                <div className="p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-bold text-lg">
                        {p.person}
                        {p.person === "自己" && (
                          <span className="ml-2 rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
                            你自己
                          </span>
                        )}
                      </p>
                      <p className="text-sm text-[var(--dim)]">
                        名下 {p.entries.length} 筆 · 應佔總額{" "}
                        {fmtMoney(p.totalHkd)}
                        {p.otherCurrencies.map((c) => (
                          <span key={c.currency}>
                            {" · "}
                            {fmtMoney(c.amount, c.currency)}
                          </span>
                        ))}
                      </p>
                    </div>
                    <div className="text-right">
                      {p.unclaimedHkd > 0 ? (
                        <p className="font-black tabular-nums text-[var(--alert)]">
                          未收 {fmtMoney(p.unclaimedHkd)}
                        </p>
                      ) : (
                        <p className="font-black">已收齊</p>
                      )}
                      {p.claimedHkd > 0 && (
                        <p className="text-sm tabular-nums text-[var(--dim)]">
                          已收 {fmtMoney(p.claimedHkd)}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm font-bold"
                      aria-expanded={isOpen}
                      aria-controls={panelId}
                      onClick={() => toggleExpand(p.person)}
                    >
                      {isOpen
                        ? "收埋明細"
                        : `睇明細（${p.entries.length} 筆）`}
                    </button>
                    {p.unclaimedHkd > 0 && (
                      <button
                        type="button"
                        className="ml-auto rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm font-bold text-[var(--accent-text)] disabled:opacity-50"
                        disabled={markClaimed.isPending}
                        onClick={() => markClaimed.mutate(p.person)}
                        aria-label={`將 ${p.person} 喺${scopeLabel}未 Claim 嘅簽賬全部標記為已 Claim`}
                      >
                        {markClaimed.isPending &&
                        markClaimed.variables === p.person
                          ? "標記中…"
                          : `${p.person} 全部已收，標記已 Claim`}
                      </button>
                    )}
                  </div>
                </div>

                {isOpen && (
                  <div
                    id={panelId}
                    className="border-t border-[var(--border)]"
                  >
                    {p.entries.map((e) => {
                      const claimed = e.claimStatus === "claimed";
                      return (
                        <div
                          key={`${e.transactionId}-${e.role}`}
                          className="flex items-start gap-3 border-b border-[var(--border)] px-3 py-2 last:border-b-0"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-bold">
                              {e.merchant}
                              {e.role === "split" && (
                                <span className="ml-2 rounded-full border border-[var(--border)] px-2 py-0.5 text-xs font-bold text-[var(--dim)]">
                                  分賬攤分
                                  {e.splitPercent != null &&
                                    ` ${e.splitPercent}%`}
                                </span>
                              )}
                            </p>
                            <p className="text-sm text-[var(--dim)]">
                              {e.date} · {e.cardName ?? "未配對信用卡"} ·
                              全額 {fmtMoney(e.amount, e.currency)}
                            </p>
                          </div>
                          <div className="shrink-0 text-right">
                            <p className="font-black tabular-nums">
                              {fmtMoney(e.shareAmount, e.currency)}
                            </p>
                            <button
                              type="button"
                              className={`mt-1 rounded-lg px-2 py-1 text-xs font-bold disabled:opacity-50 ${
                                claimed
                                  ? "border border-[var(--border)] text-[var(--dim)]"
                                  : "bg-[var(--accent)] text-[var(--accent-text)]"
                              }`}
                              disabled={toggleTxn.isPending}
                              onClick={() =>
                                toggleTxn.mutate({
                                  id: e.transactionId,
                                  claimed: !claimed,
                                })
                              }
                              aria-label={
                                claimed
                                  ? `將「${e.merchant}」退回未 Claim`
                                  : `將「${e.merchant}」標記為已 Claim`
                              }
                            >
                              {claimed ? "已 Claim ✓（撳住退回）" : "未 Claim · 標記已收"}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                    <p className="px-3 py-2 text-sm text-[var(--dim)]">
                      逐筆撳「標記已收」會將成筆簽賬 mark 做已 Claim —
                      如果嗰筆有同人分賬，對方嗰邊會同步變已 Claim。
                    </p>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {parties.length > 0 && (
        <section className="rounded-xl border-2 border-[var(--accent)] bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-bold">
              總額（{scopeLabel}
              {selectedCard ? ` · ${selectedCard.name}` : " · 全部信用卡"}）
            </h3>
            <p className="text-xl font-black tabular-nums">
              {fmtMoney(totals.totalHkd)}
            </p>
          </div>
          <p className="mt-1 text-sm tabular-nums text-[var(--dim)]">
            全部人加埋應佔總額（港幣，分賬後計）：已 Claim{" "}
            {fmtMoney(totals.claimedHkd)} ＋ 未 Claim{" "}
            {fmtMoney(totals.unclaimedHkd)} ＝ {fmtMoney(totals.totalHkd)}
            {totals.otherCurrencies.map((c) => (
              <span key={c.currency}>
                {" · "}外幣 {fmtMoney(c.amount, c.currency)}（原幣，唔折算）
              </span>
            ))}
          </p>
        </section>
      )}
    </div>
  );
}
