import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { bytesToBase64, fileToBase64 } from "@hatch/space-sdk/client";
import { PdfViewer } from "@hatch/space-sdk/pdf";
import { api } from "./api";
import {
btnDanger,
btnGhost,
btnPrimary,
FIELDS,
fmtDateZh,
fmtMoney,
fmtReward,
inputCls,
labelCls,
REWARD_UNITS,
type ActualReward,
type RewardVerification,
type StatementReminder,
type StatementSummary,
type StatementTotalsEntry,
todayStr,
} from "./ui";

/** Editable rows for a statement's actual rewards (what the bank
 *  printed). Amount stays a string while typing; blank rows are
 *  dropped on save. */
type RewardDraft = { unit: string; amount: string };

function draftsFromActual(list: ActualReward[]): RewardDraft[] {
  return list.map((r) => ({ unit: r.unit, amount: String(r.amount) }));
}

function actualFromDrafts(drafts: RewardDraft[]): ActualReward[] {
  const out: ActualReward[] = [];
  for (const d of drafts) {
    const unit = d.unit.trim();
    const amount = Number(d.amount);
    if (!unit || d.amount.trim() === "" || !Number.isFinite(amount)) continue;
    out.push({ unit, amount });
  }
  return out;
}

function RewardDraftRows({
  drafts,
  setDrafts,
  idPrefix,
}: {
  drafts: RewardDraft[];
  setDrafts: (next: RewardDraft[]) => void;
  idPrefix: string;
}) {
  return (
    <div className="space-y-2">
      {drafts.map((d, i) => (
        <div key={i} className="flex items-center gap-2">
          <input
            aria-label={`回贈單位 ${i + 1}`}
            className="w-36 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm"
            list={`${idPrefix}-units`}
            placeholder="單位，如 積分"
            value={d.unit}
            onChange={(e) =>
              setDrafts(
                drafts.map((x, j) =>
                  j === i ? { ...x, unit: e.target.value } : x,
                ),
              )
            }
          />
          <input
            aria-label={`實際回贈數量 ${i + 1}`}
            className="w-32 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm tabular-nums"
            type="number"
            inputMode="decimal"
            placeholder="數量"
            value={d.amount}
            onChange={(e) =>
              setDrafts(
                drafts.map((x, j) =>
                  j === i ? { ...x, amount: e.target.value } : x,
                ),
              )
            }
          />
          <button
            type="button"
            className={btnGhost}
            aria-label={`移除第 ${i + 1} 行實際回贈`}
            onClick={() => setDrafts(drafts.filter((_, j) => j !== i))}
          >
            移除
          </button>
        </div>
      ))}
      <datalist id={`${idPrefix}-units`}>
        {REWARD_UNITS.map((u) => (
          <option key={u} value={u} />
        ))}
      </datalist>
      <button
        type="button"
        className={btnGhost}
        onClick={() => setDrafts([...drafts, { unit: "", amount: "" }])}
      >
        ＋ 加多個單位
      </button>
    </div>
  );
}

export function verificationBadge(v: RewardVerification) {
  switch (v.status) {
    case "match":
      return (
        <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
          回贈對數吻合
        </span>
      );
    case "mismatch":
      return (
        <span className="rounded-full bg-[var(--alert)] px-2 py-0.5 text-xs font-bold text-white">
          回贈有出入
        </span>
      );
    case "pending":
      return (
        <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
          未入實際回贈
        </span>
      );
    default:
      return null;
  }
}

function fmtPlainAmount(n: number): string {
  return n.toLocaleString("en-HK", {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function StatementRewardsPanel({
  statementId,
  actualRewards,
  verification,
}: {
  statementId: number;
  actualRewards: ActualReward[];
  verification: RewardVerification;
}) {
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<RewardDraft[]>(() =>
    draftsFromActual(actualRewards),
  );
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async (list: ActualReward[]) =>
      await api.updateStatementRewards({
        id: statementId,
        actualRewards: list,
      }),
    onSuccess: (res) => {
      setError(null);
      setSavedMsg(
        res.verification.status === "match"
          ? "已儲存 — 實際回贈同計算值吻合。"
          : res.verification.status === "mismatch"
            ? "已儲存 — 對數顯示有出入，請睇下面差異。"
            : "已儲存。",
      );
      void queryClient.invalidateQueries({
        queryKey: ["statement", statementId],
      });
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "儲存實際回贈失敗"),
  });

  return (
    <div className="space-y-2 rounded-lg border border-[var(--border)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="font-bold">積分／回贈對數</h4>
        {verificationBadge(verification)}
      </div>
      <p className="text-sm text-[var(--dim)]">
        「計算值」係呢份月結單已連結（已對數／已匯入）嘅{" "}
        {verification.linkedCount} 筆簽賬，按優惠規則計出嚟嘅回贈總和；
        「實際值」係月結單上面印嘅今期實際回贈。
        {verification.unmatchedCount > 0 &&
          `仲有 ${verification.unmatchedCount} 行未對到／未匯入，計算值未齊，有出入可能只係未入齊數。`}
      </p>
      {verification.entries.length > 0 ? (
        <ul className="divide-y divide-[var(--border)]">
          {verification.entries.map((e) => (
            <li key={e.unit} className="py-2 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-bold">{e.unit}</span>
                {e.status === "match" && (
                  <span className="font-bold text-[var(--accent)]">✓ 吻合</span>
                )}
                {e.status === "mismatch" && (
                  <span className="font-bold text-[var(--alert)]">有出入</span>
                )}
                {e.status === "missing_actual" && (
                  <span className="text-[var(--dim)]">未入實際值</span>
                )}
              </div>
              <p className="tabular-nums text-[var(--dim)]">
                計算 {fmtPlainAmount(e.calculatedAmount)} {e.unit}
                {e.actualAmount != null && (
                  <>
                    {" · "}實際 {fmtPlainAmount(e.actualAmount)} {e.unit}
                  </>
                )}
                {e.diff != null && e.diff !== 0 && (
                  <>
                    {" · "}
                    <span className="font-bold text-[var(--alert)]">
                      差 {e.diff > 0 ? "+" : ""}
                      {fmtPlainAmount(e.diff)} {e.unit}
                      {e.diffPercent != null &&
                        `（${e.diffPercent > 0 ? "+" : ""}${e.diffPercent}%）`}
                    </span>
                  </>
                )}
              </p>
              {(e.unit === "積分" || e.unit === "里數") && (
                <p className="text-[var(--dim)]">
                  折合等值：計算約 {fmtMoney(e.calculatedValueHkd)}
                  {e.actualValueHkd != null &&
                    ` · 實際約 ${fmtMoney(e.actualValueHkd)}`}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-[var(--dim)]">
          未有可對數嘅回贈：入返月結單今期實際賺到嘅積分／里數／回贈，連結好簽賬之後就會自動對數。
        </p>
      )}
      <div className="space-y-2 border-t border-[var(--border)] pt-2">
        <p className="text-sm font-medium">
          月結單實際回贈（照月結單回贈摘要入返今期賺取嗰個數，唔係結餘）
        </p>
        <RewardDraftRows
          drafts={drafts}
          setDrafts={setDrafts}
          idPrefix={`stmt-rewards-${statementId}`}
        />
        {error && (
          <p role="alert" className="text-sm text-[var(--alert)]">
            {error}
          </p>
        )}
        {savedMsg && <p className="text-sm font-medium">{savedMsg}</p>}
        <button
          type="button"
          className={btnPrimary}
          disabled={save.isPending}
          onClick={() => {
            setSavedMsg(null);
            save.mutate(actualFromDrafts(drafts));
          }}
        >
          {save.isPending ? "儲存中…" : "儲存實際回贈並對數"}
        </button>
      </div>
    </div>
  );
}

/** Amount reconciliation state for a statement summary row:
 *  "diff" = a linked transaction's amount no longer matches its
 *  statement line; "pending" = lines still unmatched; "match" =
 *  everything linked and agreeing; "none" = nothing linked yet. */
export function amountState(s: StatementSummary): string {
  if (s.totals.some((t) => !t.amountsMatch)) return "diff";
  if (s.unmatchedCount > 0) return "pending";
  if (s.linkedCount > 0) return "match";
  return "none";
}

export function amountBadge(s: StatementSummary) {
  switch (amountState(s)) {
    case "match":
      return (
        <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
          金額對得上
        </span>
      );
    case "diff":
      return (
        <span className="rounded-full bg-[var(--alert)] px-2 py-0.5 text-xs font-bold text-white">
          金額有出入
        </span>
      );
    case "pending":
      return (
        <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
          未對齊金額
        </span>
      );
    default:
      return null;
  }
}

function StatementTotalsPanel({ totals }: { totals: StatementTotalsEntry[] }) {
  if (totals.length === 0) return null;
  return (
    <div className="space-y-2 rounded-lg border border-[var(--border)] p-3">
      <h4 className="font-bold">金額對數</h4>
      <ul className="divide-y divide-[var(--border)]">
        {totals.map((t) => (
          <li key={t.currency} className="py-2 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-bold">{t.currency}</span>
              {t.amountsMatch ? (
                <span className="font-bold text-[var(--accent)]">
                  {t.unmatchedCount === 0 && t.linkedCount > 0
                    ? "✓ 全部對得上"
                    : "✓ 已連結金額對得上"}
                </span>
              ) : (
                <span className="font-bold text-[var(--alert)]">
                  金額有出入（差 {fmtMoney(t.linkedDiff, t.currency)}）
                </span>
              )}
            </div>
            <p className="tabular-nums text-[var(--dim)]">
              月結單共 {t.lineCount} 行，總金額{" "}
              {fmtMoney(t.statementTotal, t.currency)} · 已連結{" "}
              {t.linkedCount} 筆簽賬，記錄金額{" "}
              {fmtMoney(t.linkedTotal, t.currency)}
              {t.unmatchedCount > 0 &&
                ` · 仲有 ${t.unmatchedCount} 行未對到（合共 ${fmtMoney(t.pendingTotal, t.currency)}），入齊之後先對得齊總額`}
              {t.ignoredCount > 0 && ` · 已忽略 ${t.ignoredCount} 行`}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Shown when a statement was uploaded without choosing which card
 *  it belongs to. Until a card is assigned, transactions imported
 *  from the statement cannot record their card and the card's
 *  statement-day reminder cannot update — assigning here backfills
 *  both in one go. */
function AssignStatementCard({ statementId }: { statementId: number }) {
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cards = useQuery({
    queryKey: ["cards"],
    queryFn: () => api.listCards({}),
  });
  const assign = useMutation({
    mutationFn: async (cardId: number) =>
      await api.setStatementCard({ statementId, cardId }),
    onSuccess: (res) => {
      setError(null);
      setMsg(
        `已指定信用卡：${res.updatedTransactions} 筆簽賬已補返呢張卡並重新計算回贈` +
          (res.statementDayOfMonth != null
            ? `；呢張卡每月出單日已跟最近一份月結單更新為 ${res.statementDayOfMonth} 號。`
            : "。"),
      );
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
      void queryClient.invalidateQueries({
        queryKey: ["statement", statementId],
      });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["cards"] });
      void queryClient.invalidateQueries({
        queryKey: ["statement-reminders"],
      });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
    },
    onError: (e) => {
      setMsg(null);
      setError(e instanceof Error ? e.message : "指定信用卡失敗");
    },
  });
  return (
    <div className="rounded-lg border border-[var(--alert)] p-3">
      <p className="text-sm font-bold text-[var(--alert)]">
        未指定屬於邊張信用卡
      </p>
      <p className="mt-1 text-sm text-[var(--dim)]">
        未指定嘅話，匯入嘅簽賬唔會記錄低屬於邊張卡（回贈亦唔會計），張卡嘅出單日提醒亦唔會自動更新。揀返張卡，已經匯入嘅簽賬會一次過補返。
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select
          aria-label="揀選呢份月結單屬於邊張信用卡"
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm"
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
        >
          <option value="">揀選信用卡…</option>
          {cards.data?.cards.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}（尾 {c.last4}）
            </option>
          ))}
        </select>
        <button
          type="button"
          className={btnPrimary}
          disabled={!choice || assign.isPending}
          onClick={() => assign.mutate(Number(choice))}
        >
          指定呢張卡
        </button>
      </div>
      {msg && (
        <p className="mt-2 text-sm font-medium text-[var(--accent)]">
          {msg}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--alert)]">
          {error}
        </p>
      )}
    </div>
  );
}

function StatementDetailView({
  statementId,
  onClose,
}: {
  statementId: number;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const detail = useQuery({
    queryKey: ["statement", statementId],
    queryFn: () => api.getStatement({ id: statementId }),
  });
  const allTxns = useQuery({
    queryKey: ["transactions", "all-for-link"],
    queryFn: () => api.listTransactions({ limit: 300 }),
  });
  const [linkChoice, setLinkChoice] = useState<Record<number, string>>({});

  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: ["statement", statementId],
    });
    void queryClient.invalidateQueries({ queryKey: ["statements"] });
    void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    void queryClient.invalidateQueries({ queryKey: ["summary"] });
  };
  const importLine = useMutation({
    mutationFn: async (lineId: number) =>
      await api.importStatementLine({ lineId }),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "匯入失敗"),
  });
  const setStatus = useMutation({
    mutationFn: async (args: { lineId: number; status: "ignored" | "unmatched" }) =>
      await api.setStatementLineStatus(args),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "更新失敗"),
  });
  const link = useMutation({
    mutationFn: async (args: { lineId: number; transactionId: number }) =>
      await api.linkStatementLine(args),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "連結失敗"),
  });
  const [reparseMsg, setReparseMsg] = useState<string | null>(null);
  const reparse = useMutation({
    mutationFn: async (args: { url: string; mime: string }) => {
      // The statement file is already saved in the Space; the server
      // cannot read blob bytes back, so the page fetches the saved
      // file and hands its content to the reparse action — the user
      // never has to upload it again.
      const resp = await fetch(args.url);
      if (!resp.ok) throw new Error("讀取已保存嘅檔案失敗，請稍後再試。");
      const bytes = new Uint8Array(await resp.arrayBuffer());
      return await api.reparseStatement({
        statementId,
        file: { dataBase64: bytesToBase64(bytes), mimeType: args.mime },
      });
    },
    onSuccess: (res) => {
      invalidate();
      if (res.status === "failed") {
        setError(res.errorNote ?? "重新解析都係失敗");
        setReparseMsg(null);
      } else {
        setError(null);
        setReparseMsg(
          `重新解析成功：讀取 ${res.lineCount} 行交易，自動對到 ${res.matchedCount} 行。${
            res.viaScannedImages && res.pdfPagesFailed > 0
              ? `其中 ${res.pdfPagesFailed} 頁讀唔到，嗰幾頁嘅交易可能未入齊 — 對照原單檢查。`
              : ""
          }`,
        );
      }
    },
    onError: (e) =>
      setError(e instanceof Error ? e.message : "重新解析失敗"),
  });

  if (detail.isPending) return <p className="py-4">載入月結單中…</p>;
  if (detail.error || !detail.data)
    return (
      <p role="alert" className="py-4 text-[var(--alert)]">
        載入月結單失敗。
      </p>
    );
  const { statement, lines } = detail.data;

  const statusBadge = (status: string) => {
    switch (status) {
      case "matched":
        return (
          <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
            已對數
          </span>
        );
      case "imported":
        return (
          <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
            已匯入
          </span>
        );
      case "ignored":
        return (
          <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
            已忽略
          </span>
        );
      default:
        return (
          <span className="rounded-full bg-[var(--alert)] px-2 py-0.5 text-xs font-bold text-white">
            未對到
          </span>
        );
    }
  };

  return (
    <section className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-lg font-bold">
          {statement.label || "月結單"}
          {statement.cardName && (
            <span className="ml-2 text-sm font-medium text-[var(--dim)]">
              {statement.cardName}
            </span>
          )}
          {statement.statementDate && (
            <span className="ml-2 text-sm font-medium text-[var(--dim)]">
              出單日期 {fmtDateZh(statement.statementDate)}
            </span>
          )}
        </h3>
        <button type="button" className={btnGhost} onClick={onClose}>
          ← 返回列表
        </button>
      </div>
      {statement.status === "failed" && (
        <div className="space-y-2">
          {statement.errorNote && (
            <p role="alert" className="text-sm text-[var(--alert)]">
              {statement.errorNote}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={reparse.isPending || !statement.fileUrl}
              onClick={() => {
                if (statement.fileUrl && statement.fileMime) {
                  reparse.mutate({
                    url: statement.fileUrl,
                    mime: statement.fileMime,
                  });
                }
              }}
            >
              {reparse.isPending ? "重新解析中…" : "重新解析"}
            </button>
            <span className="text-sm text-[var(--dim)]">
              對住已保存嘅檔案再讀一次，唔使重新上載。
            </span>
          </div>
          {reparseMsg && <p className="text-sm">{reparseMsg}</p>}
        </div>
      )}
      {statement.cardId == null && (
        <AssignStatementCard statementId={statement.id} />
      )}
      {statement.fileUrl && statement.fileMime === "application/pdf" && (
        <PdfViewer
          src={statement.fileUrl}
          ariaLabel="月結單 PDF"
          labels={{
            loading: "載入月結單中…",
            loadError: "未能載入月結單 PDF",
            pageError: "未能顯示這一頁",
            previousPage: "上一頁",
            nextPage: "下一頁",
            pageIndicator: (p, t) => `第 ${p} / ${t} 頁`,
            navigationAriaLabel: "月結單頁面切換",
            pageAriaLabel: (p) => `月結單第 ${p} 頁`,
          }}
        />
      )}
      {statement.fileUrl &&
        statement.fileMime &&
        statement.fileMime.startsWith("image/") && (
          <img
            src={statement.fileUrl}
            alt="月結單影像"
            className="max-h-96 w-full rounded-lg object-contain"
          />
        )}
      {error && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {error}
        </p>
      )}
      <StatementTotalsPanel totals={statement.totals} />
      <StatementRewardsPanel
        key={statement.id}
        statementId={statement.id}
        actualRewards={statement.actualRewards}
        verification={statement.verification}
      />
      <ul className="divide-y divide-[var(--border)]">
        {lines.map((line) => {
          const candidates =
            allTxns.data?.transactions.filter(
              (t) =>
                t.currency === line.currency &&
                Math.abs(t.amount - line.amount) < 0.005,
            ) ?? [];
          return (
            <li key={line.id} className="py-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate font-medium">{line.description}</p>
                  <p className="text-sm text-[var(--dim)]">
                    {line.date}
                    {line.matchedMerchant &&
                      ` · 對應記錄：${line.matchedMerchant}`}
                  </p>
                  {line.foreignAmount != null && line.foreignCurrency && (
                    <p className="text-sm tabular-nums text-[var(--dim)]">
                      外幣：{fmtMoney(line.foreignAmount, line.foreignCurrency)}
                    </p>
                  )}
                  {line.rewardAmount != null && line.rewardUnit && (
                    <p className="text-sm font-medium tabular-nums text-[var(--reward)]">
                      計算回贈 {fmtReward(line.rewardAmount, line.rewardUnit)}
                      {line.matchedOfferTitle &&
                        `（${line.matchedOfferTitle}）`}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-bold tabular-nums">
                    {fmtMoney(line.amount, line.currency)}
                  </span>
                  {statusBadge(line.status)}
                </div>
              </div>
              {line.status === "unmatched" && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={btnGhost}
                    disabled={importLine.isPending}
                    onClick={() => importLine.mutate(line.id)}
                  >
                    匯入為簽賬
                  </button>
                  <button
                    type="button"
                    className={btnGhost}
                    disabled={setStatus.isPending}
                    onClick={() =>
                      setStatus.mutate({ lineId: line.id, status: "ignored" })
                    }
                  >
                    忽略
                  </button>
                  {candidates.length > 0 && (
                    <>
                      <select
                        aria-label="選擇要連結的簽賬記錄"
                        className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm"
                        value={linkChoice[line.id] ?? ""}
                        onChange={(e) =>
                          setLinkChoice((prev) => ({
                            ...prev,
                            [line.id]: e.target.value,
                          }))
                        }
                      >
                        <option value="">揀一筆同金額記錄連結…</option>
                        {candidates.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.date} · {t.merchant} · {t.cardName ?? "未配對"}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className={btnGhost}
                        disabled={!linkChoice[line.id] || link.isPending}
                        onClick={() =>
                          link.mutate({
                            lineId: line.id,
                            transactionId: Number(linkChoice[line.id]),
                          })
                        }
                      >
                        連結
                      </button>
                    </>
                  )}
                </div>
              )}
              {line.status === "ignored" && (
                <div className="mt-2">
                  <button
                    type="button"
                    className={btnGhost}
                    disabled={setStatus.isPending}
                    onClick={() =>
                      setStatus.mutate({
                        lineId: line.id,
                        status: "unmatched",
                      })
                    }
                  >
                    改回未對到
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {lines.length === 0 && statement.status === "parsed" && (
        <p className="text-sm text-[var(--dim)]">
          未能從這份月結單讀到任何交易行。
        </p>
      )}
    </section>
  );
}

function reminderBadge(r: StatementReminder) {
  switch (r.status) {
    case "overdue":
      return (
        <span className="rounded-full bg-[var(--alert)] px-2 py-0.5 text-xs font-bold text-white">
          已過提醒日
        </span>
      );
    case "due":
      return (
        <span className="rounded-full bg-[var(--alert)] px-2 py-0.5 text-xs font-bold text-white">
          今日要 Check
        </span>
      );
    case "due_soon":
      return (
        <span className="rounded-full bg-[var(--reward)] px-2 py-0.5 text-xs font-bold text-white">
          新月結單已出
        </span>
      );
    case "checked":
      return (
        <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
          今期已 Check
        </span>
      );
    case "upcoming":
      return (
        <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
          未到
        </span>
      );
    default:
      return (
        <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--dim)]">
          未有出單日
        </span>
      );
  }
}

function StatementRemindersSection() {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [dayDraft, setDayDraft] = useState<Record<number, string>>({});
  const reminders = useQuery({
    queryKey: ["statement-reminders"],
    queryFn: () => api.getStatementReminders({}),
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: ["statement-reminders"],
    });
    void queryClient.invalidateQueries({ queryKey: ["cards"] });
    void queryClient.invalidateQueries({ queryKey: ["summary"] });
    void queryClient.invalidateQueries({ queryKey: ["statements"] });
  };
  const markChecked = useMutation({
    mutationFn: async (r: StatementReminder) =>
      await api.markStatementChecked({
        cardId: r.cardId,
        nextStatementDate: r.nextStatementDate ?? "",
      }),
    onSuccess: invalidate,
    onError: (e) =>
      setError(e instanceof Error ? e.message : "標記失敗，請再試一次"),
  });
  const saveDay = useMutation({
    mutationFn: async (args: { cardId: number; day: string }) => {
      const trimmed = args.day.trim();
      return await api.setCardStatementDay({
        cardId: args.cardId,
        statementDayOfMonth: trimmed ? Number(trimmed) : null,
      });
    },
    onSuccess: invalidate,
    onError: (e) =>
      setError(e instanceof Error ? e.message : "儲存失敗，請再試一次"),
  });

  if (reminders.isPending) return null;
  if (!reminders.data || reminders.data.reminders.length === 0) return null;

  return (
    <section className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <h2 className="text-lg font-bold">下次 Check 月結單提醒</h2>
      <p className="text-sm text-[var(--dim)]">
        每張卡記低每月出月結單嗰日（上載月結單嗰陣自動記低出單日期）；下個月同一日出下一期，嗰日之後兩日就係提醒日，到時返嚟呢頁或者總覽就會見到提示。月尾日子會自動夾到嗰個月最後一日（例如 31 號遇上 2 月會變 28 號）。
      </p>
      {error && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {error}
        </p>
      )}
      <ul className="divide-y divide-[var(--border)]">
        {reminders.data.reminders.map((r) => {
          const needsAction =
            r.status === "due_soon" ||
            r.status === "due" ||
            r.status === "overdue";
          const draft =
            dayDraft[r.cardId] ??
            (r.statementDayOfMonth != null
              ? String(r.statementDayOfMonth)
              : "");
          return (
            <li key={r.cardId} className="py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-bold">{r.cardName}</p>
                  {r.status === "unknown" ? (
                    <p className="text-sm text-[var(--dim)]">
                      未記錄出單日 — 上載月結單嗰陣填出單日期就會自動記低，或者喺下面直接入每月幾號出月結單。
                    </p>
                  ) : (
                    <p className="text-sm text-[var(--dim)]">
                      每月 {r.statementDayOfMonth} 號出月結單
                      {r.latestStatementDate &&
                        ` · 最近出單：${fmtDateZh(r.latestStatementDate)}`}
                      {r.nextStatementDate &&
                        ` · 下期：${fmtDateZh(r.nextStatementDate)}`}
                      {r.checkDate &&
                        ` · 提醒日：${fmtDateZh(r.checkDate)}`}
                    </p>
                  )}
                  {r.status === "upcoming" &&
                    r.daysUntilCheck != null && (
                      <p className="text-sm">
                        仲有 {r.daysUntilCheck} 日到提醒日。
                      </p>
                    )}
                  {r.status === "due_soon" && (
                    <p className="text-sm font-bold">
                      新一期月結單應該已經出咗，
                      {r.daysUntilCheck != null &&
                        r.daysUntilCheck > 0 &&
                        ` ${r.daysUntilCheck} 日後到提醒日，`}
                      得閒就去 check 吓。
                    </p>
                  )}
                  {r.status === "due" && (
                    <p className="text-sm font-bold text-[var(--alert)]">
                      今日係提醒日，去 check 吓新一期月結單喇。
                    </p>
                  )}
                  {r.status === "overdue" && (
                    <p className="text-sm font-bold text-[var(--alert)]">
                      提醒日已經過咗
                      {r.daysOverdue != null && ` ${r.daysOverdue} 日`}
                      ，仲未 mark 已 check — 去睇吓新一期月結單喇。
                    </p>
                  )}
                  {r.status === "checked" && (
                    <p className="text-sm text-[var(--dim)]">
                      今期已經 mark 咗已 check，下一期會再提醒。
                    </p>
                  )}
                </div>
                <div className="shrink-0">{reminderBadge(r)}</div>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {needsAction && r.nextStatementDate && (
                  <button
                    type="button"
                    className={btnPrimary}
                    disabled={markChecked.isPending}
                    onClick={() => markChecked.mutate(r)}
                    aria-label={`將 ${r.cardName} 今期月結單標記為已 Check`}
                  >
                    已 Check
                  </button>
                )}
                <label
                  className="text-sm text-[var(--dim)]"
                  htmlFor={`stmt-day-${r.cardId}`}
                >
                  每月出單日
                </label>
                <input
                  id={`stmt-day-${r.cardId}`}
                  className="w-20 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm"
                  {...FIELDS.setCardStatementDay.statementDayOfMonth}
                  inputMode="numeric"
                  placeholder="幾號"
                  value={draft}
                  onChange={(e) =>
                    setDayDraft((prev) => ({
                      ...prev,
                      [r.cardId]: e.target.value,
                    }))
                  }
                />
                <button
                  type="button"
                  className={btnGhost}
                  disabled={saveDay.isPending}
                  onClick={() => {
                    const v = draft.trim();
                    if (v) {
                      const n = Number(v);
                      if (!Number.isInteger(n) || n < 1 || n > 31) {
                        setError("出單日須為 1–31 號");
                        return;
                      }
                    }
                    setError(null);
                    saveDay.mutate({ cardId: r.cardId, day: draft });
                  }}
                >
                  儲存出單日
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function StatementsView() {
  const queryClient = useQueryClient();
  const [cardId, setCardId] = useState("");
  const [label, setLabel] = useState("");
  const [statementDate, setStatementDate] = useState(todayStr());
  const [uploadRewards, setUploadRewards] = useState<RewardDraft[]>([]);
  const [uploadMsg, setUploadMsg] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const [dateDraft, setDateDraft] = useState<Record<number, string>>({});
  const [dateError, setDateError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** Whether the in-flight upload had a card chosen — read by the
   *  success handler to warn when the statement landed card-less. */
  const uploadHadCardRef = useRef(false);
  /** Whether the user has actually edited the statement-date field.
   *  The field is pre-filled with today, so for CSV uploads (which
   *  carry no statement date) an untouched field must not override
   *  the server's inference from the transaction dates. */
  const dateTouchedRef = useRef(false);

  const cards = useQuery({
    queryKey: ["cards"],
    queryFn: () => api.listCards({}),
  });
  const statements = useQuery({
    queryKey: ["statements"],
    queryFn: () => api.listStatements({}),
  });

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const { dataBase64, mimeType } = await fileToBase64(file);
      // Some systems report an empty or generic MIME type for .csv
      // files; the extension is the reliable signal, and the server
      // accepts the upload as CSV either way.
      const isCsvFile = file.name.toLowerCase().endsWith(".csv");
      const effectiveMime =
        mimeType || (isCsvFile ? "text/csv" : mimeType);
      return await api.uploadStatement({
        cardId: cardId ? Number(cardId) : null,
        label: label.trim(),
        statementDate:
          isCsvFile && !dateTouchedRef.current
            ? null
            : statementDate
              ? statementDate
              : null,
        actualRewards: actualFromDrafts(uploadRewards),
        file: { dataBase64, mimeType: effectiveMime, filename: file.name },
      });
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
      void queryClient.invalidateQueries({
        queryKey: ["statement-reminders"],
      });
      void queryClient.invalidateQueries({ queryKey: ["cards"] });
      if (res.status === "failed") {
        setUploadError(res.errorNote ?? "月結單解析失敗");
        setUploadMsg(null);
      } else {
        setUploadError(null);
        const datePart = res.statementDate
          ? res.statementDateInferred
            ? `出單日期未有提供，已用檔案入面最遲一筆交易日期 ${fmtDateZh(res.statementDate)} 推斷（唔係銀行印嘅出單日期，唔啱可以喺下面份月結單改返）。`
            : `出單日期已記錄：${fmtDateZh(res.statementDate)}。`
          : "今次未能記錄出單日期 — 喺下面嗰份月結單補填返，先推算到下期提醒。";
        const skippedPart =
          res.csvSkippedRows > 0
            ? `另有 ${res.csvSkippedRows} 行 CSV 格式有問題（日期或金額讀唔到）被跳過，對照原單檢查吓。`
            : "";
        const nextPart =
          res.nextStatementDate && res.checkDate
            ? `下期出單：${fmtDateZh(res.nextStatementDate)}，提醒日：${fmtDateZh(res.checkDate)}。`
            : "";
        const rewardPart =
          res.actualRewards.length > 0
            ? `實際回贈已記錄（${res.actualRewards
                .map((r) => `${fmtPlainAmount(r.amount)} ${r.unit}`)
                .join("、")}）：${
                res.verification.status === "match"
                  ? "同已對到簽賬嘅計算值吻合。"
                  : res.verification.status === "mismatch"
                    ? "同計算值有出入 — 撳開份月結單睇差異（未匯入嘅行入齊後會再對過）。"
                    : "已記錄，撳開份月結單睇對數。"
              }`
            : "今次未有實際回贈記錄 — 撳開份月結單可以入返今期實際積分／里數嚟對數。";
        const scanPart = res.viaScannedImages
          ? `呢份 PDF 冇文字層，已當圖片逐頁讀取。${
              res.pdfPageCount > res.pdfPagesRead
                ? `不過只讀咗頭 ${res.pdfPagesRead} 頁（全份共 ${res.pdfPageCount} 頁），之後頁數嘅交易可能未入齊。`
                : ""
            }${
              res.pdfPagesFailed > 0
                ? `其中 ${res.pdfPagesFailed} 頁讀唔到，嗰幾頁嘅交易可能未入齊 — 對照原單檢查，或者將嗰幾頁影相再上載。`
                : ""
            }`
          : "";
        const cardPart =
          res.resolvedCardId == null
            ? "今次未有指定信用卡（CSV 嘅卡號亦對唔返任何已記錄嘅卡）：匯入嘅簽賬唔會記錄低屬於邊張卡，提醒日子亦唔會自動更新 — 喺下面份月結單補返揀卡就會一次過補返。"
            : !uploadHadCardRef.current && res.resolvedCardName
              ? `已按 CSV 入面嘅卡號（頭 6 尾 4）自動對返「${res.resolvedCardName}」。`
              : "";
        setUploadMsg(
          `${scanPart}已讀取 ${res.lineCount} 行交易，自動對到 ${res.matchedCount} 行。${skippedPart}${cardPart}${datePart}${nextPart}${rewardPart}撳開下面嗰份月結單可以睇明細同金額對數。`,
        );
      }
    },
    onError: (e) =>
      setUploadError(e instanceof Error ? e.message : "上載失敗"),
  });

  const saveStatementDate = useMutation({
    mutationFn: async (args: { id: number; date: string }) =>
      await api.updateStatementDate({
        id: args.id,
        statementDate: args.date ? args.date : null,
      }),
    onSuccess: () => {
      setDateError(null);
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
      void queryClient.invalidateQueries({
        queryKey: ["statement-reminders"],
      });
      void queryClient.invalidateQueries({ queryKey: ["cards"] });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
    },
    onError: (e) =>
      setDateError(e instanceof Error ? e.message : "儲存出單日期失敗"),
  });

  const remove = useMutation({
    mutationFn: async (id: number) => await api.deleteStatement({ id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
      setConfirmDelete(null);
      setOpenId(null);
    },
    onError: (e) =>
      setUploadError(e instanceof Error ? e.message : "刪除失敗"),
  });

  // Drill-down: opening a statement swaps the whole list for that
  // statement's own detail screen (counts, amount check, lines), so
  // a long list of statements and lines never piles onto one page.
  if (openId != null) {
    return (
      <div className="space-y-4">
        <StatementDetailView
          statementId={openId}
          onClose={() => setOpenId(null)}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <StatementRemindersSection />
      <section className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="text-lg font-bold">上載月結單對數</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls} htmlFor="stmt-card">
              屬於邊張卡（揀咗對數會更準）
            </label>
            <select
              id="stmt-card"
              className={inputCls}
              value={cardId}
              onChange={(e) => setCardId(e.target.value)}
            >
              <option value="">未指定</option>
              {cards.data?.cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}（尾 {c.last4}）
                </option>
              ))}
            </select>
            <p className="mt-1 text-sm text-[var(--dim)]">
              唔揀卡嘅話，匯入嘅簽賬唔會記錄低屬於邊張卡，張卡嘅出單日提醒亦唔會自動更新；之後喺下面份月結單補揀返都得，會一次過補返晒。
            </p>
          </div>
          <div>
            <label className={labelCls} htmlFor="stmt-label">
              標籤
            </label>
            <input
              id="stmt-label"
              className={inputCls}
              {...FIELDS.uploadStatement.label}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="例如：2026 年 11 月月結單"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="stmt-date">
              出單日期（月結單上面印嗰日）
            </label>
            <input
              id="stmt-date"
              type="date"
              className={inputCls}
              {...FIELDS.uploadStatement.statementDate}
              value={statementDate}
              onChange={(e) => {
                dateTouchedRef.current = true;
                setStatementDate(e.target.value);
              }}
            />
            <p className="mt-1 text-sm text-[var(--dim)]">
              會記低呢日做嗰張卡每月出月結單嗰日；下個月同一日之後兩日會提醒你去 check 下一期月結單。唔肯定就留返月結單上面印嗰日，之後都可以改。上載 CSV 嗰陣如果你冇改呢個日期，系統會用 CSV 入面最遲一筆交易日期推斷出單日期，並會標明係推斷。
            </p>
          </div>
          <div className="sm:col-span-2">
            <p className={labelCls}>
              月結單實際回贈（選填，入嚟自動同計算值對數）
            </p>
            <RewardDraftRows
              drafts={uploadRewards}
              setDrafts={setUploadRewards}
              idPrefix="upload-rewards"
            />
            <p className="mt-1 text-sm text-[var(--dim)]">
              照月結單回贈摘要入返今期實際賺到嘅積分／里數／回贈（唔係結餘總數）。留空都得：系統會嘗試喺月結單摘要自動讀，讀唔到之後撳開份月結單補入都得。入咗之後，系統會同已連結簽賬計出嚟嘅回贈對數，有出入會標出嚟。
            </p>
          </div>
        </div>
        <button
          type="button"
          className={btnPrimary}
          disabled={upload.isPending}
          onClick={() => fileRef.current?.click()}
        >
          {upload.isPending ? "讀取月結單中…" : "選擇月結單檔案（PDF／相片／CSV）"}
        </button>
        <p className="text-sm text-[var(--dim)]">
          PDF 如果冇文字層（例如掃描版月結單），系統會自動將每一頁當圖片逐頁讀取，唔使另外影相或者截圖。如果 PDF 點都讀唔到，可以用其他 AI 將 PDF 轉成 CSV 再上載（格式見下面），CSV 會直接解析，唔經影像讀取。
        </p>
        <div className="rounded-lg border border-[var(--border)] p-3">
          <p className="text-sm font-bold">CSV 格式（第一行必須係 header）</p>
          <p className="mt-1 overflow-x-auto whitespace-nowrap rounded bg-[var(--bg)] px-2 py-1 font-mono text-xs">
            card_first6,card_last4,transaction_date,merchant,currency,amount,hkd_amount
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-[var(--dim)]">
            <li>card_first6／card_last4：信用卡頭 6 位同尾 4 位 — 上載嗰陣會自動對返你記錄嘅卡，對唔到會提示你揀卡，唔會亂入。</li>
            <li>transaction_date：交易日期，YYYY-MM-DD。</li>
            <li>currency／amount：交易原幣同原幣金額；hkd_amount：港幣結算金額。港幣交易 currency 填 HKD，amount 同 hkd_amount 相同。</li>
            <li>付款、退款、回贈等入賬（credit）金額用負數。</li>
            <li>CSV 冇出單日期：可以喺上面填，或者由系統用最遲一筆交易日期推斷（會標明係推斷）。</li>
          </ul>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="application/pdf,image/jpeg,image/png,.csv,text/csv"
          className="hidden"
          aria-label="上載月結單檔案"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              uploadHadCardRef.current = cardId !== "";
              upload.mutate(file);
            }
            e.target.value = "";
          }}
        />
        {uploadMsg && (
          <p className="text-sm font-medium text-[var(--accent)]">
            {uploadMsg}
          </p>
        )}
        {uploadError && (
          <p role="alert" className="text-sm text-[var(--alert)]">
            {uploadError}
          </p>
        )}
      </section>

      {statements.isPending && <p>載入中…</p>}
      {statements.data && statements.data.statements.length === 0 && (
        <p className="rounded-xl border border-dashed border-[var(--border)] p-6 text-center text-sm text-[var(--dim)]">
          未上載過月結單。上載之後會自動同你記錄嘅簽賬對數，對唔到嘅行可以一鍵匯入；入埋月結單上面嘅實際積分／里數，仲會自動同計算出嚟嘅回贈對數，有出入即刻標出嚟。
        </p>
      )}
      <div className="space-y-2">
        {statements.data?.statements.map((s) => (
          <div key={s.id}>
            <article className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3">
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                onClick={() => setOpenId(s.id)}
                aria-label={`打開月結單明細：${s.label || s.fileName || "月結單"}`}
              >
                <p className="truncate font-bold">
                  {s.label || s.fileName || "月結單"}
                  <span className="ml-1 text-[var(--dim)]">›</span>
                </p>
                <p className="text-sm text-[var(--dim)]">
                  {s.cardName ?? "未指定信用卡"} ·{" "}
                  {s.statementDate
                    ? `出單日期 ${fmtDateZh(s.statementDate)}`
                    : "未記錄出單日期"}{" "}
                  · 上載於{" "}
                  {new Date(s.createdAt).toLocaleDateString("zh-HK")} ·{" "}
                  {s.status === "failed"
                    ? "解析失敗 — 撳入去可重新解析"
                    : `${s.lineCount} 行 · 已連結 ${s.linkedCount} 筆`}
                  {s.unmatchedCount > 0 &&
                    ` · ${s.unmatchedCount} 行未對到`}
                </p>
                {s.status !== "failed" && s.totals.length > 0 && (
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                    {amountBadge(s)}
                    <span className="tabular-nums text-[var(--dim)]">
                      {s.totals
                        .map(
                          (t) =>
                            `${t.currency} 總額 ${fmtMoney(t.statementTotal, t.currency)}／已記錄 ${fmtMoney(t.linkedTotal, t.currency)}`,
                        )
                        .join(" · ")}
                    </span>
                  </p>
                )}
                {s.status !== "failed" &&
                  (s.verification.entries.length > 0 ||
                    s.actualRewards.length > 0) && (
                    <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                      {verificationBadge(s.verification)}
                      <span className="tabular-nums text-[var(--dim)]">
                        {s.verification.entries
                          .map(
                            (e) =>
                              `${e.unit}：計算 ${fmtPlainAmount(e.calculatedAmount)}` +
                              (e.actualAmount != null
                                ? `／實際 ${fmtPlainAmount(e.actualAmount)}`
                                : ""),
                          )
                          .join(" · ")}
                      </span>
                    </p>
                  )}
              </button>
              {confirmDelete === s.id ? (
                <span className="flex gap-2">
                  <button
                    type="button"
                    className={btnDanger}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(s.id)}
                  >
                    確認刪除
                  </button>
                  <button
                    type="button"
                    className={btnGhost}
                    onClick={() => setConfirmDelete(null)}
                  >
                    唔刪
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className={btnGhost}
                  onClick={() => setConfirmDelete(s.id)}
                >
                  刪除
                </button>
              )}
            </article>
            {s.cardId == null && (
              <div className="mt-1 px-1">
                <AssignStatementCard statementId={s.id} />
              </div>
            )}
            <div className="mt-1 flex flex-wrap items-center gap-2 px-1">
              <label
                className="text-sm text-[var(--dim)]"
                htmlFor={`stmt-date-edit-${s.id}`}
              >
                出單日期
              </label>
              <input
                id={`stmt-date-edit-${s.id}`}
                type="date"
                className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
                {...FIELDS.updateStatementDate.statementDate}
                value={dateDraft[s.id] ?? s.statementDate ?? ""}
                onChange={(e) =>
                  setDateDraft((prev) => ({
                    ...prev,
                    [s.id]: e.target.value,
                  }))
                }
              />
              <button
                type="button"
                className={btnGhost}
                disabled={saveStatementDate.isPending}
                onClick={() =>
                  saveStatementDate.mutate({
                    id: s.id,
                    date: dateDraft[s.id] ?? s.statementDate ?? "",
                  })
                }
              >
                儲存出單日期
              </button>
              {!s.statementDate && (
                <span className="text-sm text-[var(--alert)]">
                  未填出單日期，填咗先推算到下期提醒。
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
      {dateError && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {dateError}
        </p>
      )}
    </div>
  );
}
