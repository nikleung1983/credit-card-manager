import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api";
import { fmtDateZh, fmtMoney, fmtReward, MonthFilter, monthLabel } from "./ui";

export function Dashboard({
  goCards,
  goTxns,
  goStatements,
  goParty,
}: {
  goCards: () => void;
  goTxns: () => void;
  goStatements: () => void;
  goParty: () => void;
}) {
  // Month filter: "" = 全部月份 (cumulative); otherwise one YYYY-MM.
  const [monthFilter, setMonthFilter] = useState("");
  const scopeLabel = monthFilter ? monthLabel(monthFilter) : "全部月份";
  const summary = useQuery({
    queryKey: ["summary", monthFilter],
    queryFn: () =>
      api.getSummary(monthFilter ? { month: monthFilter } : {}),
  });
  const cards = useQuery({
    queryKey: ["cards"],
    queryFn: () => api.listCards({}),
  });
  const queryClient = useQueryClient();
  const [claimError, setClaimError] = useState<string | null>(null);
  const markClaimed = useMutation({
    mutationFn: async (person: string) =>
      await api.markPersonClaimed({
        ...(monthFilter ? { month: monthFilter } : {}),
        person,
      }),
    onSuccess: () => {
      setClaimError(null);
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    },
    onError: (e) =>
      setClaimError(e instanceof Error ? e.message : "標記失敗，請再試一次"),
  });

  if (summary.isPending || cards.isPending)
    return <p className="py-8 text-center">載入中…</p>;
  if (summary.error || !summary.data)
    return (
      <p role="alert" className="py-8 text-center text-[var(--alert)]">
        載入總覽失敗，請重新整理。
      </p>
    );
  const s = summary.data;
  const hasCards = (cards.data?.cards.length ?? 0) > 0;

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <MonthFilter
          id="dashboard-month-filter"
          value={monthFilter}
          onChange={setMonthFilter}
        />
        <p className="mt-1 text-sm text-[var(--dim)]">
          預設睇晒全部月份嘅累計數字；揀返一個月就淨係計嗰個月。
        </p>
      </section>
      <section className="rounded-2xl bg-[var(--accent)] p-5 text-[var(--accent-text)]">
        <p className="text-sm opacity-80">
          {scopeLabel} 預計回贈
        </p>
        {s.rewardsByUnit.length > 0 ? (
          <div className="mt-1 space-y-1">
            {s.rewardsByUnit.map((r) => (
              <p
                key={r.unit}
                className="text-4xl font-black tabular-nums leading-tight"
              >
                {fmtReward(r.amount, r.unit).replace(/^\+/, "")}
              </p>
            ))}
          </div>
        ) : (
          <p className="mt-1 text-4xl font-black tabular-nums">$0</p>
        )}
        {s.rewardsByUnit.length > 0 && (
          <p className="mt-2 text-sm opacity-80">
            全部回贈折合約 {fmtMoney(s.totalRewardValueHkd)}
            等值（里數以每里 $0.10 計；積分以里數路徑計 — 15 分換 1 里、每分約
            $0.0067，高過兌現金嘅 250 分換 $1；其他單位以面值計）
          </p>
        )}
        <p className="mt-2 text-sm opacity-80">
          {monthFilter ? "本月簽賬：" : "累計簽賬："}
          {s.spendByCurrency.length > 0
            ? s.spendByCurrency
                .map((x) => fmtMoney(x.amount, x.currency))
                .join(" · ")
            : "尚無記錄"}
        </p>
        {s.byPerson.length > 0 && (
          <p className="mt-1 text-sm opacity-80">
            計埋分賬之後，你（自己）實際佔 {fmtMoney(s.ownShareHkd)}
            {s.othersShareHkd > 0 &&
              `，其他人合共佔 ${fmtMoney(s.othersShareHkd)}`}
            （港幣簽賬計）
          </p>
        )}
        {s.unclaimedTotalHkd > 0 && (
          <p className="mt-1 text-sm font-bold">
            仲有 {fmtMoney(s.unclaimedTotalHkd)} 未 Claim 返
            {s.claimedTotalHkd > 0 &&
              `（已 Claim ${fmtMoney(s.claimedTotalHkd)}）`}
          </p>
        )}
        {s.unclaimedTotalHkd === 0 && s.claimedTotalHkd > 0 && (
          <p className="mt-1 text-sm opacity-80">
            {monthFilter ? "本月" : "全部月份"}啲錢已全部 Claim 返（共{" "}
            {fmtMoney(s.claimedTotalHkd)}）
          </p>
        )}
      </section>

      {!hasCards && (
        <button
          type="button"
          onClick={goCards}
          className="block w-full rounded-xl border border-dashed border-[var(--border)] p-6 text-center"
        >
          <span className="font-bold">先新增你嘅信用卡</span>
          <span className="mt-1 block text-sm text-[var(--dim)]">
            加卡之後可以研究優惠、記簽賬自動計回贈、上載月結單對數。
          </span>
        </button>
      )}

      {(s.unregisteredOffers.length > 0 ||
        s.pendingTransactions > 0 ||
        s.unmatchedLines > 0 ||
        s.statementRemindersDue.length > 0 ||
        s.rewardMismatches.length > 0) && (
        <section className="space-y-2">
          <h2 className="text-lg font-black">要處理</h2>
          {s.statementRemindersDue.map((r) => (
            <button
              key={r.cardId}
              type="button"
              onClick={goStatements}
              className="block w-full rounded-xl border border-[var(--alert)] bg-[var(--surface)] p-3 text-left"
            >
              <span className="font-bold text-[var(--alert)]">
                {r.status === "overdue"
                  ? "月結單已過提醒日"
                  : r.status === "due"
                    ? "今日要 Check 月結單"
                    : "新月結單已出"}
              </span>
              <span className="block text-sm">
                {r.cardName}：下期月結單
                {r.nextStatementDate &&
                  ` ${fmtDateZh(r.nextStatementDate)} `}
                已出，提醒日
                {r.checkDate && ` ${fmtDateZh(r.checkDate)}`}
                {r.status === "overdue" && r.daysOverdue != null
                  ? `，已經過咗 ${r.daysOverdue} 日，去 check 吓喇。`
                  : r.status === "due"
                    ? "，去 check 吓喇。"
                    : "，得閒去 check 吓。"}
              </span>
            </button>
          ))}
          {s.rewardMismatches.map((m) => (
            <button
              key={m.statementId}
              type="button"
              onClick={goStatements}
              className="block w-full rounded-xl border border-[var(--alert)] bg-[var(--surface)] p-3 text-left"
            >
              <span className="font-bold text-[var(--alert)]">
                月結單回贈有出入
              </span>
              <span className="block text-sm">
                {m.cardName ? `${m.cardName}：` : ""}
                {m.label || "月結單"}
                嘅實際積分／回贈同計算值對唔上，去月結單頁撳開睇差異（未匯入嘅行入齊後會再對過）。
              </span>
            </button>
          ))}
          {s.unregisteredOffers.map((o) => (
            <button
              key={o.offerId}
              type="button"
              onClick={goCards}
              className="block w-full rounded-xl border border-[var(--alert)] bg-[var(--surface)] p-3 text-left"
            >
              <span className="font-bold text-[var(--alert)]">未登記優惠</span>
              <span className="block text-sm">
                {o.cardName}：「{o.title}」需要登記先有回贈，登記後撳入去輸入登記編號作紀錄，未登記唔會計回贈。
              </span>
            </button>
          ))}
          {s.pendingTransactions > 0 && (
            <button
              type="button"
              onClick={goTxns}
              className="block w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-left"
            >
              <span className="font-bold">
                {s.pendingTransactions} 筆簽賬未配對信用卡
              </span>
              <span className="block text-sm text-[var(--dim)]">
                配對返先會計到回贈。
              </span>
            </button>
          )}
          {s.unmatchedLines > 0 && (
            <button
              type="button"
              onClick={goStatements}
              className="block w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-left"
            >
              <span className="font-bold">
                {s.unmatchedLines} 行月結單未對到
              </span>
              <span className="block text-sm text-[var(--dim)]">
                去月結單頁逐行匯入或連結。
              </span>
            </button>
          )}
        </section>
      )}

      {s.byPerson.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-black">邊個佔幾多（分賬後，港幣）</h2>
          {claimError && (
            <p role="alert" className="text-sm text-[var(--alert)]">
              {claimError}
            </p>
          )}
          {s.byPerson.map((p) => (
            <div
              key={p.person}
              className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
            >
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="font-bold">
                    {p.person}
                    {p.person === "自己" && (
                      <span className="ml-2 rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
                        你實際佔
                      </span>
                    )}
                  </p>
                  <p className="text-sm text-[var(--dim)]">
                    {p.txnCount > 0
                      ? `名下 ${p.txnCount} 筆 · 總額 ${fmtMoney(p.grossHkd)}`
                      : "經分賬攤分"}
                  </p>
                </div>
                <div className="text-right">
                  <p className="font-black tabular-nums">
                    {fmtMoney(p.attributedHkd)}
                  </p>
                  {p.rewardValueHkd > 0 && (
                    <p className="text-sm tabular-nums text-[var(--reward)]">
                      攤分回贈約 {fmtMoney(p.rewardValueHkd)} 等值
                    </p>
                  )}
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--border)] pt-2 text-sm">
                {p.unclaimedHkd > 0 ? (
                  <span className="font-bold text-[var(--alert)]">
                    未 Claim {fmtMoney(p.unclaimedHkd)}
                    {p.unclaimedCount > 0 && `（${p.unclaimedCount} 筆）`}
                  </span>
                ) : (
                  <span className="font-bold">已全部 Claim 返</span>
                )}
                {p.claimedHkd > 0 && (
                  <span className="tabular-nums text-[var(--dim)]">
                    已 Claim {fmtMoney(p.claimedHkd)}
                  </span>
                )}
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
                      : `將 ${p.person} 全部標記已 Claim`}
                  </button>
                )}
              </div>
            </div>
          ))}
          <p className="text-sm text-[var(--dim)]">
            「實際佔」已經扣咗分賬：每筆先按歸屬人計，再將分賬百分比攤俾對方；回贈按同一比例攤分顯示。Claim
            狀態逐筆記低：喺「簽賬」頁可以逐筆標記，或者喺度一次過將某個人喺目前月份範圍內未 Claim 嘅全部標記。
          </p>
          <button
            type="button"
            onClick={goParty}
            className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-left font-bold"
          >
            去「收錢總結」逐個人睇明細 →
            <span className="block text-sm font-normal text-[var(--dim)]">
              撳開每個人就睇到佢名下每一筆簽賬，照住逐筆收錢。
            </span>
          </button>
        </section>
      )}

      {s.perCard.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-black">
            各卡{monthFilter ? "本月" : "累計"}表現
          </h2>
          {s.perCard.map((c) => (
            <div
              key={c.cardId}
              className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3"
            >
              <div>
                <p className="font-bold">{c.cardName}</p>
                <p className="text-sm text-[var(--dim)]">
                  簽賬 {fmtMoney(c.spendHkd)}
                </p>
              </div>
              <div className="text-right">
                {c.rewards.length > 0 ? (
                  c.rewards.map((r) => (
                    <p
                      key={r.unit}
                      className="font-black tabular-nums text-[var(--reward)]"
                    >
                      {fmtReward(r.amount, r.unit)}
                    </p>
                  ))
                ) : (
                  <p className="text-sm text-[var(--dim)]">未有回贈</p>
                )}
                {c.rewards.some((r) => r.unit === "里數" || r.unit === "積分") && (
                  <p className="text-sm text-[var(--dim)]">
                    折合約 {fmtMoney(c.rewardValueHkd)} 等值
                  </p>
                )}
              </div>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
