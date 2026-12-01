import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { fileToBase64 } from "@hatch/space-sdk/client";
import { api } from "./api";
import {
btnDanger,
btnGhost,
btnPrimary,
CATEGORIES,
CURRENCIES,
FIELDS,
fmtMoney,
fmtReward,
inputCls,
labelCls,
methodLabel,
MonthFilter,
monthLabel,
PAYMENT_METHODS,
type ReceiptResult,
todayStr,
type Txn,
useRevealOnMount,
} from "./ui";

type TxnDraft = {
  cardId: string;
  date: string;
  merchant: string;
  amount: string;
  currency: string;
  /** Original foreign-currency amount + currency for a foreign
   *  purchase (both "" for a plain domestic transaction). */
  foreignAmount: string;
  foreignCurrency: string;
  paymentMethod: string;
  category: string;
  owner: string;
  splitWith: string;
  splitPercent: string;
  note: string;
  /** Statement this transaction belongs to ("" = not linked). */
  statementId: string;
  receiptBlobKey: string | null;
  source: "manual" | "receipt" | "statement";
};

function emptyDraft(): TxnDraft {
  return {
    cardId: "",
    date: todayStr(),
    merchant: "",
    amount: "",
    currency: "HKD",
    foreignAmount: "",
    foreignCurrency: "",
    paymentMethod: "in_store",
    category: "其他",
    owner: "自己",
    splitWith: "",
    splitPercent: "",
    note: "",
    statementId: "",
    receiptBlobKey: null,
    source: "manual",
  };
}

function TxnForm({
  draft,
  setDraft,
  editing,
  onDone,
  receiptInfo,
}: {
  draft: TxnDraft;
  setDraft: (d: TxnDraft) => void;
  editing: Txn | null;
  onDone: () => void;
  receiptInfo: ReceiptResult | null;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [savedReward, setSavedReward] = useState<string | null>(null);
  const formRef = useRevealOnMount<HTMLFormElement>();
  const cards = useQuery({
    queryKey: ["cards"],
    queryFn: () => api.listCards({}),
  });
  const statements = useQuery({
    queryKey: ["statements"],
    queryFn: () => api.listStatements({}),
  });
  // Statements the user can file this transaction under: the chosen
  // card's statements first (plus unassigned ones); with no card
  // chosen, every statement is offered.
  const statementOptions = (statements.data?.statements ?? []).filter(
    (s) =>
      !draft.cardId ||
      s.cardId == null ||
      s.cardId === Number(draft.cardId),
  );
  // Suggestions for the free-text owner / split fields come from labels
  // the user has already used — the values themselves are never fixed.
  const allTxns = useQuery({
    queryKey: ["transactions", "owner-suggestions"],
    queryFn: () => api.listTransactions({ limit: 500 }),
  });
  const peopleSuggestions = [
    ...new Set(
      (allTxns.data?.transactions ?? []).flatMap((t) =>
        [t.owner, t.splitWith].filter((x): x is string => !!x),
      ),
    ),
  ];
  const set = <K extends keyof TxnDraft>(key: K, value: TxnDraft[K]) =>
    setDraft({ ...draft, [key]: value });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    void queryClient.invalidateQueries({ queryKey: ["summary"] });
  };

  const save = useMutation({
    mutationFn: async () => {
      const payload = {
        cardId: draft.cardId ? Number(draft.cardId) : null,
        date: draft.date,
        merchant: draft.merchant.trim(),
        amount: Number(draft.amount),
        currency: draft.currency,
        foreignAmount:
          draft.foreignAmount !== "" ? Number(draft.foreignAmount) : null,
        foreignCurrency: draft.foreignCurrency || null,
        paymentMethod: draft.paymentMethod as
          | "online"
          | "apple_pay"
          | "in_store"
          | "overseas"
          | "other",
        category: draft.category,
        owner: draft.owner.trim() || "自己",
        splitWith: draft.splitWith.trim() || null,
        splitPercent:
          draft.splitWith.trim() && draft.splitPercent !== ""
            ? Number(draft.splitPercent)
            : null,
        note: draft.note.trim(),
        statementId: draft.statementId ? Number(draft.statementId) : null,
      };
      if (editing) {
        return await api.updateTransaction({ id: editing.id, ...payload });
      }
      return await api.createTransaction({
        ...payload,
        receiptBlobKey: draft.receiptBlobKey,
        source: draft.source,
      });
    },
    onSuccess: (res) => {
      invalidate();
      if (!editing && "rewardAmount" in res && res.rewardAmount != null) {
        setSavedReward(
          `已記錄，預計回贈 ${fmtReward(res.rewardAmount, res.rewardUnit ?? "現金回贈")}${(res.rewardUnit === "里數" || res.rewardUnit === "積分") && res.rewardValueHkd != null ? `（折合約 $${res.rewardValueHkd.toLocaleString("en-HK")} 等值）` : ""}${res.matchedOfferTitle ? `（${res.matchedOfferTitle}）` : ""}`,
        );
        setDraft(emptyDraft());
      } else if (!editing && "rewardNote" in res && res.rewardNote) {
        setSavedReward(`已記錄。${res.rewardNote}`);
        setDraft(emptyDraft());
      } else {
        onDone();
      }
    },
    onError: (e) => setError(e instanceof Error ? e.message : "儲存失敗"),
  });

  const submit = () => {
    if (!draft.merchant.trim()) {
      setError("請輸入商戶名稱");
      return;
    }
    if (draft.amount === "" || Number.isNaN(Number(draft.amount))) {
      setError("請輸入正確金額");
      return;
    }
    if (!draft.date) {
      setError("請選擇日期");
      return;
    }
    if (draft.splitPercent !== "" && !draft.splitWith.trim()) {
      setError("填咗分賬百分比，就要填埋同邊個分賬");
      return;
    }
    if (draft.splitWith.trim() && draft.splitPercent === "") {
      setError("填咗分賬對象，就要填埋對方佔嘅百分比（例如 50）");
      return;
    }
    if (
      draft.splitPercent !== "" &&
      (Number.isNaN(Number(draft.splitPercent)) ||
        Number(draft.splitPercent) < 0 ||
        Number(draft.splitPercent) > 100)
    ) {
      setError("分賬百分比要喺 0 至 100 之間");
      return;
    }
    if (
      (draft.foreignAmount !== "") !== (draft.foreignCurrency !== "")
    ) {
      setError("外幣金額同外幣幣種要一齊填（或者兩個都留空）");
      return;
    }
    if (
      draft.foreignAmount !== "" &&
      Number.isNaN(Number(draft.foreignAmount))
    ) {
      setError("請輸入正確外幣金額");
      return;
    }
    setError(null);
    setSavedReward(null);
    save.mutate();
  };

  const unmatchedReceipt =
    receiptInfo != null && receiptInfo.matchedCardId == null;
  // The receipt may print only the first 6, only the last 4, or both —
  // show whichever digits were actually read.
  const receiptDigits = receiptInfo
    ? [
        receiptInfo.cardFirst6 ? `頭 ${receiptInfo.cardFirst6}` : null,
        receiptInfo.cardLast4 ? `尾 ${receiptInfo.cardLast4}` : null,
      ]
        .filter((x): x is string => x != null)
        .join("、")
    : "";

  return (
    <form
      ref={formRef}
      className="scroll-mt-40 space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h3 className="text-lg font-bold">
        {editing ? "編輯簽賬" : "記錄簽賬"}
      </h3>

      {receiptInfo && receiptInfo.matchedCardId != null && (
        <p className="rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-medium text-[var(--accent-text)]">
          收據已自動配對到「{receiptInfo.matchedCardName}」
          {receiptInfo.matchType === "apple_pay"
            ? `（經 Apple Pay${receiptInfo.matchedDeviceLabel ? `「${receiptInfo.matchedDeviceLabel}」` : ""}號碼${receiptDigits ? ` ${receiptDigits}` : ""}）`
            : `（卡號${receiptDigits ? ` ${receiptDigits}` : ""}）`}
        </p>
      )}
      {unmatchedReceipt && (
        <p
          role="alert"
          className="rounded-lg border border-[var(--alert)] px-3 py-2 text-sm font-medium text-[var(--alert)]"
        >
          {receiptInfo.matchAmbiguous ? (
            <>
              收據上讀到嘅卡號{receiptDigits ? `「${receiptDigits}」` : ""}
              有兩張或以上已記錄嘅信用卡都對得上，分唔到係邊張。請喺下面揀返呢筆簽賬係用邊張卡。
            </>
          ) : (
            <>
              收據上讀到嘅卡號{receiptDigits ? `「${receiptDigits}」` : ""}
              對唔到任何已記錄嘅信用卡（Apple Pay
              只對尾 4 位）。請喺下面揀返呢筆簽賬係用邊張卡，或者去「信用卡」頁補返張卡嘅尾 4 位或 Apple Pay 號碼。
            </>
          )}
        </p>
      )}
      {receiptInfo && !receiptInfo.cardLast4 && !receiptInfo.cardFirst6 && (
        <p className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]">
          收據上讀唔到卡號（頭 6 位同尾 4 位都冇），請喺下面揀返用邊張卡。
        </p>
      )}

      <div>
        <label className={labelCls} htmlFor="txn-card">
          信用卡 {unmatchedReceipt && <span className="text-[var(--alert)]">（需要你揀）</span>}
        </label>
        <select
          id="txn-card"
          className={inputCls}
          value={draft.cardId}
          onChange={(e) => set("cardId", e.target.value)}
        >
          <option value="">未配對（之後再揀）</option>
          {cards.data?.cards.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}（尾 {c.last4}）
            </option>
          ))}
        </select>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelCls} htmlFor="txn-date">
            日期
          </label>
          <input
            id="txn-date"
            className={inputCls}
            type="date"
            value={draft.date}
            onChange={(e) => set("date", e.target.value)}
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="txn-merchant">
            商戶
          </label>
          <input
            id="txn-merchant"
            className={inputCls}
            {...FIELDS.createTransaction.merchant}
            value={draft.merchant}
            onChange={(e) => set("merchant", e.target.value)}
            placeholder="例如：Amazon"
          />
        </div>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <div className="col-span-2">
          <label className={labelCls} htmlFor="txn-amount">
            金額
          </label>
          <input
            id="txn-amount"
            className={inputCls}
            {...FIELDS.createTransaction.amount}
            step="0.01"
            value={draft.amount}
            onChange={(e) => set("amount", e.target.value)}
            placeholder="0.00"
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="txn-currency">
            貨幣
          </label>
          <select
            id="txn-currency"
            className={inputCls}
            value={draft.currency}
            onChange={(e) => set("currency", e.target.value)}
          >
            {CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <div className="col-span-2">
          <label className={labelCls} htmlFor="txn-foreign-amount">
            外幣金額（外幣簽賬先填）
          </label>
          <input
            id="txn-foreign-amount"
            className={inputCls}
            {...FIELDS.createTransaction.foreignAmount}
            step="0.01"
            value={draft.foreignAmount}
            onChange={(e) => set("foreignAmount", e.target.value)}
            placeholder="例如：12800"
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="txn-foreign-currency">
            外幣幣種
          </label>
          <select
            id="txn-foreign-currency"
            className={inputCls}
            value={draft.foreignCurrency}
            onChange={(e) => set("foreignCurrency", e.target.value)}
          >
            <option value="">未有外幣</option>
            {CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      </div>
      <p className="-mt-1 text-sm text-[var(--dim)]">
        外幣簽賬：「金額」照填記賬／月結單金額（通常港幣），呢度填返原始外幣金額同幣種（例如去日本簽 JPY 12,800）。兩個都留空即係本地簽賬。
      </p>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelCls} htmlFor="txn-method">
            付款方式
          </label>
          <select
            id="txn-method"
            className={inputCls}
            value={draft.paymentMethod}
            onChange={(e) => set("paymentMethod", e.target.value)}
          >
            {PAYMENT_METHODS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="txn-category">
            類別
          </label>
          <select
            id="txn-category"
            className={inputCls}
            value={draft.category}
            onChange={(e) => set("category", e.target.value)}
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelCls} htmlFor="txn-owner">
            呢筆係邊個嘅／邊個負責
          </label>
          <input
            id="txn-owner"
            className={inputCls}
            {...FIELDS.createTransaction.owner}
            list="txn-people-list"
            value={draft.owner}
            onChange={(e) => set("owner", e.target.value)}
            placeholder="自己"
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="txn-split-with">
            同邊個分賬（冇分賬就留空）
          </label>
          <input
            id="txn-split-with"
            className={inputCls}
            {...FIELDS.createTransaction.splitWith}
            list="txn-people-list"
            value={draft.splitWith}
            onChange={(e) => set("splitWith", e.target.value)}
            placeholder="例如：Joe"
          />
        </div>
      </div>
      <datalist id="txn-people-list">
        {["自己", "屋企", ...peopleSuggestions].filter(
          (v, i, a) => a.indexOf(v) === i,
        ).map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      {(draft.splitWith.trim() || draft.splitPercent !== "") && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="txn-split-percent">
              對方佔百分比 %
            </label>
            <input
              id="txn-split-percent"
              className={inputCls}
              {...FIELDS.createTransaction.splitPercent}
              step="1"
              value={draft.splitPercent}
              onChange={(e) => set("splitPercent", e.target.value)}
              placeholder="50"
            />
          </div>
          <div className="flex items-end pb-2 text-sm text-[var(--dim)]">
            {draft.amount !== "" &&
            !Number.isNaN(Number(draft.amount)) &&
            draft.splitPercent !== "" &&
            !Number.isNaN(Number(draft.splitPercent))
              ? (() => {
                  const amt = Number(draft.amount);
                  const partner = Math.round(((amt * Number(draft.splitPercent)) / 100) * 100) / 100;
                  return (
                    <p>
                      {draft.splitWith.trim() || "對方"} 佔{" "}
                      {fmtMoney(partner, draft.currency)} ·{" "}
                      {draft.owner.trim() || "自己"} 佔{" "}
                      {fmtMoney(amt - partner, draft.currency)}
                    </p>
                  );
                })()
              : "填百分比之後會即刻計到每人佔幾多。"}
          </div>
        </div>
      )}
      <div>
        <label className={labelCls} htmlFor="txn-statement">
          所屬月結單（對數嗰陣自動連結，亦可人手揀）
        </label>
        <select
          id="txn-statement"
          className={inputCls}
          value={draft.statementId}
          onChange={(e) => set("statementId", e.target.value)}
        >
          <option value="">未連結月結單</option>
          {statementOptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label || s.fileName || "月結單"}
              {s.cardName ? `（${s.cardName}）` : ""}
              {s.statementDate ? ` · 出單 ${s.statementDate}` : ""}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className={labelCls} htmlFor="txn-note">
          備註
        </label>
        <input
          id="txn-note"
          className={inputCls}
          {...FIELDS.createTransaction.note}
          value={draft.note}
          onChange={(e) => set("note", e.target.value)}
        />
      </div>
      {savedReward && (
        <p className="rounded-lg bg-[var(--bg)] px-3 py-2 text-sm font-bold text-[var(--reward)]">
          {savedReward}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" className={btnPrimary} disabled={save.isPending}>
          {save.isPending ? "儲存中…" : editing ? "儲存修改" : "記錄簽賬"}
        </button>
        <button type="button" className={btnGhost} onClick={onDone}>
          {editing ? "取消" : "收起"}
        </button>
      </div>
    </form>
  );
}

function TxnRow({
  txn,
  onEdit,
  selected,
  onToggleSelect,
}: {
  txn: Txn;
  onEdit: () => void;
  selected: boolean;
  onToggleSelect: () => void;
}) {
  const queryClient = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: async () => await api.deleteTransaction({ id: txn.id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "刪除失敗"),
  });
  const claimed = txn.claimStatus === "claimed";
  const toggleClaim = useMutation({
    mutationFn: async () =>
      await api.setTransactionClaimed({ id: txn.id, claimed: !claimed }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : "更新 Claim 狀態失敗"),
  });

  return (
    <article
      className={`rounded-xl border bg-[var(--surface)] p-3 ${
        selected
          ? "border-[var(--accent)]"
          : "border-[var(--border)]"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 font-bold">
            <input
              type="checkbox"
              className="h-5 w-5 shrink-0 accent-[var(--accent)]"
              checked={selected}
              onChange={onToggleSelect}
              aria-label={`選取「${txn.merchant}」作批量更新`}
            />
            <span className="truncate">{txn.merchant}</span>
          </p>
          <p className="text-sm text-[var(--dim)]">
            {txn.date} · {txn.cardName ?? "未配對信用卡"} ·{" "}
            {methodLabel(txn.paymentMethod)} · {txn.category}
          </p>
          <p className="text-sm text-[var(--dim)]">
            <span className="font-medium text-[var(--text)]">{txn.owner}</span>{" "}
            嘅簽賬
            {txn.splitWith && txn.splitPercent != null && (
              <>
                {" "}· 同 {txn.splitWith} 分賬（對方佔 {txn.splitPercent}%）：
                {txn.owner} 實際佔{" "}
                {fmtMoney(txn.ownerShareAmount, txn.currency)}，{txn.splitWith}{" "}
                佔 {fmtMoney(txn.splitShareAmount, txn.currency)}
              </>
            )}
          </p>
          <p className="mt-0.5 text-sm">
            {claimed ? (
              <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
                已 Claim 返
                {txn.claimedAt
                  ? `（${txn.claimedAt.slice(0, 10)}）`
                  : ""}
              </span>
            ) : (
              <span className="rounded-full border border-[var(--alert)] px-2 py-0.5 text-xs font-bold text-[var(--alert)]">
                未 Claim
              </span>
            )}
          </p>
          {txn.statementId != null && (
            <p className="mt-0.5 text-sm">
              <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs font-medium text-[var(--dim)]">
                月結單：{txn.statementLabel ?? "已連結"}
              </span>
            </p>
          )}
          {txn.note && (
            <p className="text-sm text-[var(--dim)]">{txn.note}</p>
          )}
        </div>
        <div className="text-right">
          <p className="font-black tabular-nums">
            {fmtMoney(txn.amount, txn.currency)}
          </p>
          {txn.foreignAmount != null && txn.foreignCurrency && (
            <p className="text-xs font-medium tabular-nums text-[var(--dim)]">
              外幣：{fmtMoney(txn.foreignAmount, txn.foreignCurrency)}
            </p>
          )}
          {txn.rewardAmount != null && (
            <p className="text-sm font-bold tabular-nums text-[var(--reward)]">
              {fmtReward(txn.rewardAmount, txn.rewardUnit ?? "現金回贈")}
              {(txn.rewardUnit === "里數" || txn.rewardUnit === "積分") && txn.rewardValueHkd != null && (
                <span className="block text-xs font-medium text-[var(--dim)]">
                  折合約 ${txn.rewardValueHkd.toLocaleString("en-HK")} 等值
                </span>
              )}
              {txn.matchedOfferTitle && (
                <span className="block text-xs font-medium text-[var(--dim)]">
                  {txn.matchedOfferTitle}
                </span>
              )}
            </p>
          )}
        </div>
      </div>
      {txn.rewardNote && (
        <p className="mt-1 text-sm text-[var(--alert)]">{txn.rewardNote}</p>
      )}
      {txn.cardId == null && (
        <p className="mt-1 text-sm font-medium text-[var(--alert)]">
          未配對信用卡 — 撳「編輯」揀返張卡，先會計到回贈。
        </p>
      )}
      {error && (
        <p role="alert" className="mt-1 text-sm text-[var(--alert)]">
          {error}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {txn.receiptUrl && (
          <a
            className={btnGhost}
            href={txn.receiptUrl}
            target="_blank"
            rel="noreferrer"
          >
            睇收據
          </a>
        )}
        <button
          type="button"
          className={btnGhost}
          disabled={toggleClaim.isPending}
          onClick={() => toggleClaim.mutate()}
          aria-label={
            claimed
              ? `將「${txn.merchant}」退回未 Claim`
              : `將「${txn.merchant}」標記為已 Claim`
          }
        >
          {toggleClaim.isPending
            ? "更新中…"
            : claimed
              ? "退回未 Claim"
              : "標記已 Claim"}
        </button>
        <button type="button" className={btnGhost} onClick={onEdit}>
          編輯
        </button>
        {confirmDelete ? (
          <>
            <button
              type="button"
              className={btnDanger}
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              確認刪除
            </button>
            <button
              type="button"
              className={btnGhost}
              onClick={() => setConfirmDelete(false)}
            >
              唔刪
            </button>
          </>
        ) : (
          <button
            type="button"
            className={btnGhost}
            onClick={() => setConfirmDelete(true)}
          >
            刪除
          </button>
        )}
      </div>
    </article>
  );
}

export function TransactionsView() {
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [draft, setDraft] = useState<TxnDraft>(emptyDraft);
  const [editing, setEditing] = useState<Txn | null>(null);
  const [receiptInfo, setReceiptInfo] = useState<ReceiptResult | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Filters. Month "" = all months (the list is not paged by month
  // any more; month is just one filter among the others). Owner
  // "__blank__" = responsible party left blank; statement "__none__"
  // = not linked to any statement.
  const [fMonth, setFMonth] = useState("");
  const [fSearch, setFSearch] = useState("");
  const [fCard, setFCard] = useState("");
  const [fOwner, setFOwner] = useState("");
  const [fCategory, setFCategory] = useState("");
  const [fClaim, setFClaim] = useState("");
  const [fStatement, setFStatement] = useState("");
  const filtersActive =
    fMonth !== "" ||
    fSearch !== "" ||
    fCard !== "" ||
    fOwner !== "" ||
    fCategory !== "" ||
    fClaim !== "" ||
    fStatement !== "";

  // Bulk-update selection + field drafts.
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkCard, setBulkCard] = useState("");
  const [bulkOwner, setBulkOwner] = useState("");
  const [bulkSplitWith, setBulkSplitWith] = useState("");
  const [bulkSplitPercent, setBulkSplitPercent] = useState("");
  const [bulkCategory, setBulkCategory] = useState("");
  const [bulkMethod, setBulkMethod] = useState("");
  const [bulkClaim, setBulkClaim] = useState("");
  const [bulkStatement, setBulkStatement] = useState("");
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkMsg, setBulkMsg] = useState<string | null>(null);

  const cardsQ = useQuery({
    queryKey: ["cards"],
    queryFn: () => api.listCards({}),
  });
  const statementsQ = useQuery({
    queryKey: ["statements"],
    queryFn: () => api.listStatements({}),
  });
  const allTxnsQ = useQuery({
    queryKey: ["transactions", "filter-options"],
    queryFn: () => api.listTransactions({ limit: 500 }),
  });
  const ownerOptions = [
    ...new Set(
      (allTxnsQ.data?.transactions ?? [])
        .map((t) => t.owner)
        .filter((o) => !!o && !!o.trim()),
    ),
  ];
  const peopleOptions = [
    ...new Set(
      (allTxnsQ.data?.transactions ?? []).flatMap((t) =>
        [t.owner, t.splitWith].filter((x): x is string => !!x),
      ),
    ),
  ];

  const txns = useQuery({
    queryKey: ["transactions", fMonth, fSearch, fCard, fOwner, fCategory, fClaim, fStatement],
    queryFn: () =>
      api.listTransactions({
        limit: 500,
        ...(fMonth ? { month: fMonth } : {}),
        ...(fSearch.trim() ? { search: fSearch.trim() } : {}),
        ...(fCard ? { cardId: Number(fCard) } : {}),
        ...(fOwner === "__blank__"
          ? { ownerBlank: true }
          : fOwner
            ? { owner: fOwner }
            : {}),
        ...(fCategory ? { category: fCategory } : {}),
        ...(fClaim
          ? { claimStatus: fClaim as "claimed" | "unclaimed" }
          : {}),
        ...(fStatement === "__none__"
          ? { noStatement: true }
          : fStatement
            ? { statementId: Number(fStatement) }
            : {}),
      }),
  });

  const clearSelection = () => setSelected(new Set());
  const changeFilter = (apply: () => void) => {
    apply();
    clearSelection();
    setBulkMsg(null);
  };
  const toggleSelect = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const bulk = useMutation({
    mutationFn: async (args: Parameters<typeof api.bulkUpdateTransactions>[0]) =>
      await api.bulkUpdateTransactions(args),
    onSuccess: (res) => {
      setBulkError(null);
      setBulkMsg(`已批量更新 ${res.updated} 筆簽賬。`);
      clearSelection();
      setBulkCard("");
      setBulkOwner("");
      setBulkSplitWith("");
      setBulkSplitPercent("");
      setBulkCategory("");
      setBulkMethod("");
      setBulkClaim("");
      setBulkStatement("");
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
    },
    onError: (e) =>
      setBulkError(e instanceof Error ? e.message : "批量更新失敗"),
  });

  const applyBulk = () => {
    setBulkMsg(null);
    const args: Parameters<typeof api.bulkUpdateTransactions>[0] = {
      ids: [...selected],
    };
    if (bulkCard === "__clear__") args.cardId = null;
    else if (bulkCard) args.cardId = Number(bulkCard);
    if (bulkOwner.trim()) args.owner = bulkOwner.trim();
    if (bulkSplitWith.trim()) {
      if (bulkSplitPercent === "" || Number.isNaN(Number(bulkSplitPercent))) {
        setBulkError("填咗分賬對象，就要填埋對方佔嘅百分比（例如 50）");
        return;
      }
      args.splitWith = bulkSplitWith.trim();
      args.splitPercent = Number(bulkSplitPercent);
    }
    if (bulkCategory) args.category = bulkCategory;
    if (bulkMethod)
      args.paymentMethod = bulkMethod as
        | "online"
        | "apple_pay"
        | "in_store"
        | "overseas"
        | "other";
    if (bulkClaim) args.claimStatus = bulkClaim as "claimed" | "unclaimed";
    if (bulkStatement === "__clear__") args.statementId = null;
    else if (bulkStatement) args.statementId = Number(bulkStatement);
    if (Object.keys(args).length <= 1) {
      setBulkError(
        "請先填要改嘅欄位（信用卡／負責人／分賬／類別／付款方式／Claim／月結單），或者用下面嘅快捷掣。",
      );
      return;
    }
    setBulkError(null);
    bulk.mutate(args);
  };

  const analyze = useMutation({
    mutationFn: async (file: File) => {
      const { dataBase64, mimeType } = await fileToBase64(file);
      return await api.analyzeReceipt({ image: { dataBase64, mimeType } });
    },
    onSuccess: (res) => {
      setReceiptInfo(res);
      setReceiptError(null);
      setEditing(null);
      setShowForm(true);
      setDraft({
        cardId: res.matchedCardId != null ? String(res.matchedCardId) : "",
        date: res.date ?? todayStr(),
        merchant: res.merchant ?? "",
        amount: res.amount != null ? String(res.amount) : "",
        currency: res.currency ?? "HKD",
        foreignAmount:
          res.foreignAmount != null ? String(res.foreignAmount) : "",
        foreignCurrency: res.foreignCurrency ?? "",
        paymentMethod: res.paymentMethod ?? "in_store",
        category: "其他",
        owner: "自己",
        splitWith: "",
        splitPercent: "",
        note: "",
        statementId: "",
        receiptBlobKey: res.receiptBlobKey,
        source: "receipt",
      });
    },
    onError: (e) =>
      setReceiptError(
        e instanceof Error ? e.message : "讀取收據失敗，請再試一次",
      ),
  });

  const startEdit = (txn: Txn) => {
    setEditing(txn);
    setReceiptInfo(null);
    setShowForm(true);
    setDraft({
      cardId: txn.cardId != null ? String(txn.cardId) : "",
      date: txn.date,
      merchant: txn.merchant,
      amount: String(txn.amount),
      currency: txn.currency,
      foreignAmount:
        txn.foreignAmount != null ? String(txn.foreignAmount) : "",
      foreignCurrency: txn.foreignCurrency ?? "",
      paymentMethod: txn.paymentMethod,
      category: txn.category,
      owner: txn.owner,
      splitWith: txn.splitWith ?? "",
      splitPercent: txn.splitPercent != null ? String(txn.splitPercent) : "",
      note: txn.note,
      statementId: txn.statementId != null ? String(txn.statementId) : "",
      receiptBlobKey: txn.receiptBlobKey,
      source: txn.source as TxnDraft["source"],
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={btnPrimary}
          onClick={() => {
            setEditing(null);
            setReceiptInfo(null);
            setDraft(emptyDraft());
            setShowForm((v) => !v);
          }}
        >
          ＋ 記錄簽賬
        </button>
        <button
          type="button"
          className={btnGhost}
          disabled={analyze.isPending}
          onClick={() => fileRef.current?.click()}
        >
          {analyze.isPending ? "讀取收據中…" : "影收據自動記賬"}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/jpeg,image/png"
          className="hidden"
          aria-label="上載收據相片"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) analyze.mutate(file);
            e.target.value = "";
          }}
        />
      </div>
      {receiptError && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {receiptError}
        </p>
      )}
      {showForm && (
        <TxnForm
          draft={draft}
          setDraft={setDraft}
          editing={editing}
          receiptInfo={receiptInfo}
          onDone={() => {
            setShowForm(false);
            setEditing(null);
            setReceiptInfo(null);
          }}
        />
      )}

      <section className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-bold">篩選</h3>
          {filtersActive && (
            <button
              type="button"
              className={btnGhost}
              onClick={() =>
                changeFilter(() => {
                  setFMonth("");
                  setFSearch("");
                  setFCard("");
                  setFOwner("");
                  setFCategory("");
                  setFClaim("");
                  setFStatement("");
                })
              }
            >
              清除篩選
            </button>
          )}
        </div>
        <div>
          <label className={labelCls} htmlFor="filter-search">
            搜尋商戶／名稱
          </label>
          <input
            id="filter-search"
            className={inputCls}
            type="search"
            value={fSearch}
            onChange={(e) =>
              changeFilter(() => setFSearch(e.target.value))
            }
            placeholder="輸入商戶名一部分，例如 Amazon、Aeon…"
          />
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <MonthFilter
            id="filter-month"
            value={fMonth}
            onChange={(v) => changeFilter(() => setFMonth(v))}
          />
          <div>
            <label className={labelCls} htmlFor="filter-card">
              信用卡
            </label>
            <select
              id="filter-card"
              className={inputCls}
              value={fCard}
              onChange={(e) =>
                changeFilter(() => setFCard(e.target.value))
              }
            >
              <option value="">全部信用卡</option>
              {cardsQ.data?.cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="filter-owner">
              負責人
            </label>
            <select
              id="filter-owner"
              className={inputCls}
              value={fOwner}
              onChange={(e) =>
                changeFilter(() => setFOwner(e.target.value))
              }
            >
              <option value="">全部負責人</option>
              <option value="__blank__">（空白）</option>
              {ownerOptions.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="filter-category">
              類別
            </label>
            <select
              id="filter-category"
              className={inputCls}
              value={fCategory}
              onChange={(e) =>
                changeFilter(() => setFCategory(e.target.value))
              }
            >
              <option value="">全部類別</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="filter-claim">
              Claim 狀態
            </label>
            <select
              id="filter-claim"
              className={inputCls}
              value={fClaim}
              onChange={(e) =>
                changeFilter(() => setFClaim(e.target.value))
              }
            >
              <option value="">全部</option>
              <option value="unclaimed">未 Claim</option>
              <option value="claimed">已 Claim</option>
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="filter-statement">
              月結單
            </label>
            <select
              id="filter-statement"
              className={inputCls}
              value={fStatement}
              onChange={(e) =>
                changeFilter(() => setFStatement(e.target.value))
              }
            >
              <option value="">全部</option>
              <option value="__none__">未連結月結單</option>
              {statementsQ.data?.statements.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label || s.fileName || "月結單"}
                  {s.cardName ? `（${s.cardName}）` : ""}
                </option>
              ))}
            </select>
          </div>
        </div>
        <p className="text-sm text-[var(--dim)]">
          例：揀「HSBC EveryMile」＋負責人「（空白）」，就淨係出嗰張卡未填負責人嘅簽賬；勾選之後可以喺下面一次過改。
        </p>
      </section>

      {selected.size > 0 && (
        <section className="space-y-3 rounded-xl border-2 border-[var(--accent)] bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-bold">
              批量更新（已選 {selected.size} 筆）
            </h3>
            <button type="button" className={btnGhost} onClick={clearSelection}>
              取消選取
            </button>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div>
              <label className={labelCls} htmlFor="bulk-card">
                信用卡
              </label>
              <select
                id="bulk-card"
                className={inputCls}
                value={bulkCard}
                onChange={(e) => setBulkCard(e.target.value)}
              >
                <option value="">不更改</option>
                <option value="__clear__">改為未配對信用卡</option>
                {cardsQ.data?.cards.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}（尾 {c.last4}）
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="bulk-owner">
                負責人（留空＝不更改）
              </label>
              <input
                id="bulk-owner"
                className={inputCls}
                {...FIELDS.bulkUpdateTransactions.owner}
                list="bulk-people-list"
                value={bulkOwner}
                onChange={(e) => setBulkOwner(e.target.value)}
                placeholder="例如：Joe"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="bulk-split-with">
                分賬對象（留空＝不更改）
              </label>
              <input
                id="bulk-split-with"
                className={inputCls}
                {...FIELDS.bulkUpdateTransactions.splitWith}
                list="bulk-people-list"
                value={bulkSplitWith}
                onChange={(e) => setBulkSplitWith(e.target.value)}
                placeholder="例如：Joe"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="bulk-split-percent">
                對方佔百分比 %
              </label>
              <input
                id="bulk-split-percent"
                className={inputCls}
                {...FIELDS.bulkUpdateTransactions.splitPercent}
                step="1"
                value={bulkSplitPercent}
                onChange={(e) => setBulkSplitPercent(e.target.value)}
                placeholder="50"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="bulk-category">
                類別
              </label>
              <select
                id="bulk-category"
                className={inputCls}
                value={bulkCategory}
                onChange={(e) => setBulkCategory(e.target.value)}
              >
                <option value="">不更改</option>
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="bulk-method">
                付款方式
              </label>
              <select
                id="bulk-method"
                className={inputCls}
                value={bulkMethod}
                onChange={(e) => setBulkMethod(e.target.value)}
              >
                <option value="">不更改</option>
                {PAYMENT_METHODS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="bulk-claim">
                Claim 狀態
              </label>
              <select
                id="bulk-claim"
                className={inputCls}
                value={bulkClaim}
                onChange={(e) => setBulkClaim(e.target.value)}
              >
                <option value="">不更改</option>
                <option value="claimed">已 Claim</option>
                <option value="unclaimed">未 Claim</option>
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="bulk-statement">
                所屬月結單
              </label>
              <select
                id="bulk-statement"
                className={inputCls}
                value={bulkStatement}
                onChange={(e) => setBulkStatement(e.target.value)}
              >
                <option value="">不更改</option>
                <option value="__clear__">清除連結</option>
                {statementsQ.data?.statements.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label || s.fileName || "月結單"}
                    {s.cardName ? `（${s.cardName}）` : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <datalist id="bulk-people-list">
            {["自己", "屋企", ...peopleOptions]
              .filter((v, i, a) => a.indexOf(v) === i)
              .map((p) => (
                <option key={p} value={p} />
              ))}
          </datalist>
          {bulkError && (
            <p role="alert" className="text-sm text-[var(--alert)]">
              {bulkError}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={bulk.isPending}
              onClick={applyBulk}
            >
              {bulk.isPending ? "更新中…" : "套用批量更新"}
            </button>
            <button
              type="button"
              className={btnGhost}
              disabled={bulk.isPending}
              onClick={() => {
                setBulkError(null);
                setBulkMsg(null);
                bulk.mutate({ ids: [...selected], claimStatus: "claimed" });
              }}
            >
              全部標記已 Claim
            </button>
            <button
              type="button"
              className={btnGhost}
              disabled={bulk.isPending}
              onClick={() => {
                setBulkError(null);
                setBulkMsg(null);
                bulk.mutate({ ids: [...selected], claimStatus: "unclaimed" });
              }}
            >
              全部退回未 Claim
            </button>
            <button
              type="button"
              className={btnGhost}
              disabled={bulk.isPending}
              onClick={() => {
                setBulkError(null);
                setBulkMsg(null);
                bulk.mutate({ ids: [...selected], splitWith: null });
              }}
            >
              清除分賬
            </button>
          </div>
        </section>
      )}
      {bulkMsg && selected.size === 0 && (
        <p className="text-sm font-medium text-[var(--accent)]">{bulkMsg}</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-black">
          {fMonth ? `${monthLabel(fMonth)} 簽賬` : "全部簽賬"}
          {txns.data && (
            <span className="ml-2 text-sm font-medium text-[var(--dim)]">
              {filtersActive
                ? `篩選後 ${txns.data.transactions.length} 筆`
                : `共 ${txns.data.transactions.length} 筆`}
            </span>
          )}
        </h2>
        {txns.data && txns.data.transactions.length > 0 && (
          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              className="h-5 w-5 accent-[var(--accent)]"
              checked={txns.data.transactions.every((t) =>
                selected.has(t.id),
              )}
              onChange={(e) =>
                setSelected(
                  e.target.checked
                    ? new Set(
                        txns.data.transactions.map((t) => t.id),
                      )
                    : new Set(),
                )
              }
            />
            全選（目前顯示）
          </label>
        )}
      </div>
      {txns.isPending && <p>載入中…</p>}
      {txns.error && (
        <p role="alert" className="text-[var(--alert)]">
          載入簽賬失敗，請重新整理。
        </p>
      )}
      {txns.data && txns.data.transactions.length === 0 && (
        <p className="rounded-xl border border-dashed border-[var(--border)] p-6 text-center text-sm text-[var(--dim)]">
          {filtersActive
            ? "冇簽賬符合目前篩選條件 — 試吓清除篩選。"
            : "未有簽賬記錄。撳「記錄簽賬」人手入，或者影張收據自動讀。"}
        </p>
      )}
      <div className="space-y-2">
        {txns.data?.transactions.map((txn) => (
          <TxnRow
            key={txn.id}
            txn={txn}
            onEdit={() => startEdit(txn)}
            selected={selected.has(txn.id)}
            onToggleSelect={() => toggleSelect(txn.id)}
          />
        ))}
      </div>
    </div>
  );
}
