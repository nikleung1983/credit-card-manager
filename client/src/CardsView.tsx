import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api";
import {
btnDanger,
btnGhost,
btnPrimary,
CARD_COLORS,
CATEGORIES,
type Card,
FIELDS,
inputCls,
labelCls,
OFFER_METHODS,
type Offer,
useRevealOnMount,
} from "./ui";

/* ------------------------------ card form ------------------------------- */

type DeviceDraft = { label: string; last4: string };

/** Card network from the first digits of the card number: 4 = Visa,
 *  51–55 / 2221–2720 = Mastercard, 34/37 = American Express, 62 = 銀聯,
 *  35 = JCB, 300–305 / 36 / 38 = Diners Club. Mirrors the server rule. */
function detectNetwork(digits: string): string {
  if (!digits) return "";
  const two = Number(digits.slice(0, 2));
  const three = Number(digits.slice(0, 3));
  const four = Number(digits.slice(0, 4));
  if (digits.startsWith("4")) return "Visa";
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720))
    return "Mastercard";
  if (two === 34 || two === 37) return "American Express";
  if (digits.startsWith("62")) return "UnionPay 銀聯";
  if (digits.startsWith("35")) return "JCB";
  if ((three >= 300 && three <= 305) || two === 36 || two === 38)
    return "Diners Club";
  return "";
}

function CardForm({
  initial,
  onDone,
}: {
  initial: Card | null;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(initial?.name ?? "");
  const [bank, setBank] = useState(initial?.bank ?? "");
  const [last4, setLast4] = useState(initial?.last4 ?? "");
  const [first6, setFirst6] = useState(initial?.first6 ?? "");
  const [devices, setDevices] = useState<DeviceDraft[]>(
    initial?.applePayNumbers.map((d) => ({
      label: d.label,
      last4: d.last4,
    })) ?? [],
  );
  const detectedNetwork = detectNetwork(first6.trim());
  const [statementDay, setStatementDay] = useState(
    initial?.statementDayOfMonth != null
      ? String(initial.statementDayOfMonth)
      : "",
  );
  const [color, setColor] = useState(initial?.color ?? CARD_COLORS[0]);
  const [note, setNote] = useState(initial?.note ?? "");
  const [error, setError] = useState<string | null>(null);
  const formRef = useRevealOnMount<HTMLFormElement>();

  const setDevice = (i: number, patch: Partial<DeviceDraft>) =>
    setDevices((ds) => ds.map((d, j) => (j === i ? { ...d, ...patch } : d)));

  const save = useMutation({
    mutationFn: async () => {
      const payload = {
        name: name.trim(),
        bank: bank.trim(),
        network: detectedNetwork || (initial?.network ?? ""),
        last4: last4.trim(),
        first6: first6.trim() ? first6.trim() : null,
        applePayNumbers: devices
          .filter((d) => d.last4.trim() || d.label.trim())
          .map((d) => ({
            last4: d.last4.trim(),
            first6: null,
            label: d.label.trim(),
          })),
        statementDayOfMonth: statementDay.trim()
          ? Number(statementDay.trim())
          : null,
        color: color ?? "#0c3b2e",
        note: note.trim(),
      };
      return initial
        ? await api.updateCard({ id: initial.id, ...payload })
        : await api.createCard(payload);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cards"] });
      onDone();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "儲存失敗"),
  });

  const submit = () => {
    if (!name.trim()) {
      setError("請輸入卡名（例如：恒生 MMPOWER World Mastercard）");
      return;
    }
    if (!/^\d{4}$/.test(last4.trim())) {
      setError("實體卡尾號須為 4 位數字");
      return;
    }
    if (first6.trim() && !/^\d{6}$/.test(first6.trim())) {
      setError("實體卡頭號須為 6 位數字");
      return;
    }
    if (statementDay.trim()) {
      const dayNum = Number(statementDay.trim());
      if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) {
        setError("每月出月結單日子須為 1–31 號");
        return;
      }
    }
    for (const d of devices) {
      if (!d.last4.trim() && !d.label.trim()) continue;
      if (!/^\d{4}$/.test(d.last4.trim())) {
        setError("每部裝置嘅 Apple Pay 號碼尾號須為 4 位數字");
        return;
      }
    }
    setError(null);
    save.mutate();
  };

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
        {initial ? "編輯信用卡" : "新增信用卡"}
      </h3>
      <div>
        <label className={labelCls} htmlFor="card-name">
          卡名
        </label>
        <input
          id="card-name"
          className={inputCls}
          {...FIELDS.createCard.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例如：恒生 MMPOWER World Mastercard"
        />
      </div>
      <div>
        <label className={labelCls} htmlFor="card-bank">
          發卡銀行
        </label>
        <input
          id="card-bank"
          className={inputCls}
          {...FIELDS.createCard.bank}
          value={bank}
          onChange={(e) => setBank(e.target.value)}
          placeholder="例如：恒生銀行"
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelCls} htmlFor="card-first6">
            實體卡頭 6 位（可留空）
          </label>
          <input
            id="card-first6"
            className={inputCls}
            {...FIELDS.createCard.first6}
            inputMode="numeric"
            value={first6}
            onChange={(e) => setFirst6(e.target.value)}
            placeholder="123456"
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="card-last4">
            實體卡尾 4 位
          </label>
          <input
            id="card-last4"
            className={inputCls}
            {...FIELDS.createCard.last4}
            inputMode="numeric"
            value={last4}
            onChange={(e) => setLast4(e.target.value)}
            placeholder="1234"
          />
        </div>
      </div>
      <p className="-mt-1 text-sm text-[var(--dim)]">
        卡組織會由頭 6 位第一個數字自動判斷（4 字頭係 Visa、5／2 字頭係
        Mastercard、34／37 係 American Express、62 係銀聯）：
        {detectedNetwork ? (
          <>
            呢張係 <strong>{detectedNetwork}</strong>。
          </>
        ) : (
          "入咗頭 6 位就會顯示。"
        )}
        收據對數：實體卡用頭 6 位／尾 4 位對（只印到其中一樣都對得到）；Apple Pay 只對尾 4 位。只要冇兩張卡都中就會直接配對。
      </p>
      <div>
        <label className={labelCls} htmlFor="card-stmt-day">
          每月出月結單日子（幾號，可留空）
        </label>
        <input
          id="card-stmt-day"
          className={inputCls}
          {...FIELDS.createCard.statementDayOfMonth}
          inputMode="numeric"
          value={statementDay}
          onChange={(e) => setStatementDay(e.target.value)}
          placeholder="例如：15"
        />
        <p className="mt-1 text-sm text-[var(--dim)]">
          上載月結單嗰陣會自動記低出單日期，呢度會跟住更新；系統會推算下個月同一日出下一期月結單，嗰日加兩日就會提醒你去 check 月結單。未上載過都可以預先入定。
        </p>
      </div>
      <fieldset className="space-y-3">
        <legend className={labelCls}>Apple Pay 裝置帳號號碼</legend>
        <p className="text-sm text-[var(--dim)]">
          同一張卡裝落唔同 iPhone、iPad 或 Apple Watch，每部裝置嘅虛擬號碼都唔同，可以逐部加入。喺 Wallet 撳開張卡、點右上角「…」就見到該裝置嘅帳號號碼。裝置號碼頭幾位同實體卡唔同（係 Apple 派嘅），所以對收據嗰陣 Apple Pay 只睇尾 4 位，你只需入尾 4 位就得。
        </p>
        {devices.map((d, i) => (
          <div
            key={i}
            className="space-y-2 rounded-lg border border-[var(--border)] p-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-bold">裝置 {i + 1}</span>
              <button
                type="button"
                className={btnGhost}
                aria-label={`移除裝置 ${i + 1} 嘅 Apple Pay 號碼`}
                onClick={() =>
                  setDevices((ds) => ds.filter((_, j) => j !== i))
                }
              >
                移除
              </button>
            </div>
            <div>
              <label className={labelCls} htmlFor={`ap-label-${i}`}>
                裝置名稱
              </label>
              <input
                id={`ap-label-${i}`}
                className={inputCls}
                maxLength={60}
                value={d.label}
                onChange={(e) => setDevice(i, { label: e.target.value })}
                placeholder="例如：iPhone 13 mini"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor={`ap-last4-${i}`}>
                號碼尾 4 位
              </label>
              <input
                id={`ap-last4-${i}`}
                className={inputCls}
                inputMode="numeric"
                maxLength={4}
                value={d.last4}
                onChange={(e) => setDevice(i, { last4: e.target.value })}
                placeholder="6789"
              />
            </div>
          </div>
        ))}
        <button
          type="button"
          className={btnGhost}
          disabled={devices.length >= 12}
          onClick={() =>
            setDevices((ds) => [...ds, { label: "", last4: "" }])
          }
        >
          ＋ 加多一部裝置嘅 Apple Pay 號碼
        </button>
      </fieldset>
      <div>
        <span className={labelCls}>卡面顏色</span>
        <div className="flex flex-wrap gap-2">
          {CARD_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`顏色 ${c}`}
              onClick={() => setColor(c)}
              className="h-9 w-9 rounded-full border-2"
              style={{
                backgroundColor: c,
                borderColor: color === c ? "var(--reward)" : "transparent",
              }}
            />
          ))}
        </div>
      </div>
      <div>
        <label className={labelCls} htmlFor="card-note">
          備註
        </label>
        <input
          id="card-note"
          className={inputCls}
          {...FIELDS.createCard.note}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" className={btnPrimary} disabled={save.isPending}>
          {save.isPending ? "儲存中…" : "儲存"}
        </button>
        <button type="button" className={btnGhost} onClick={onDone}>
          取消
        </button>
      </div>
    </form>
  );
}

/* ------------------------------ offer form ------------------------------ */

type OfferDraft = {
  title: string;
  description: string;
  mode: "percent" | "points";
  ratePercent: string;
  pointsPerUnit: string;
  rewardUnit: string;
  paymentMethods: string[];
  merchantKeywords: string;
  categories: string[];
  minMonthlySpend: string;
  monthlyCap: string;
  poolKey: string;
  poolMinSpend: string;
  poolMonthlyCap: string;
  requiresRegistration: boolean;
  validFrom: string;
  validTo: string;
  sourceUrl: string;
  sourceName: string;
};

function draftFromOffer(o: Offer | null): OfferDraft {
  return {
    title: o?.title ?? "",
    description: o?.description ?? "",
    mode: o?.pointsPerUnit != null ? "points" : "percent",
    ratePercent: o?.ratePercent != null ? String(o.ratePercent) : "",
    pointsPerUnit: o?.pointsPerUnit != null ? String(o.pointsPerUnit) : "",
    rewardUnit: o?.rewardUnit ?? "現金回贈",
    paymentMethods: o?.paymentMethods.length ? o.paymentMethods : ["any"],
    merchantKeywords: o?.merchantKeywords.join(", ") ?? "",
    categories: o?.categories ?? [],
    minMonthlySpend: o?.minMonthlySpend != null ? String(o.minMonthlySpend) : "",
    monthlyCap: o?.monthlyCap != null ? String(o.monthlyCap) : "",
    poolKey: o?.poolKey ?? "",
    poolMinSpend: o?.poolMinSpend != null ? String(o.poolMinSpend) : "",
    poolMonthlyCap: o?.poolMonthlyCap != null ? String(o.poolMonthlyCap) : "",
    requiresRegistration: o?.requiresRegistration ?? false,
    validFrom: o?.validFrom ?? "",
    validTo: o?.validTo ?? "",
    sourceUrl: o?.sourceUrl ?? "",
    sourceName: o?.sourceName ?? "",
  };
}

function OfferForm({
  cardId,
  initial,
  onDone,
}: {
  cardId: number;
  initial: Offer | null;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<OfferDraft>(() => draftFromOffer(initial));
  const [error, setError] = useState<string | null>(null);
  const formRef = useRevealOnMount<HTMLFormElement>();
  const set = <K extends keyof OfferDraft>(key: K, value: OfferDraft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const save = useMutation({
    mutationFn: async () => {
      const payload = {
        title: draft.title.trim(),
        description: draft.description.trim(),
        ratePercent:
          draft.mode === "percent" && draft.ratePercent !== ""
            ? Number(draft.ratePercent)
            : null,
        pointsPerUnit:
          draft.mode === "points" && draft.pointsPerUnit !== ""
            ? Number(draft.pointsPerUnit)
            : null,
        rewardUnit: draft.rewardUnit.trim() || "現金回贈",
        paymentMethods: (draft.paymentMethods.length
          ? draft.paymentMethods
          : ["any"]) as ("any" | "online" | "apple_pay" | "in_store" | "overseas")[],
        merchantKeywords: draft.merchantKeywords
          .split(/[,，、]/)
          .map((s) => s.trim())
          .filter(Boolean),
        categories: draft.categories,
        minMonthlySpend:
          draft.minMonthlySpend !== "" ? Number(draft.minMonthlySpend) : null,
        monthlyCap: draft.monthlyCap !== "" ? Number(draft.monthlyCap) : null,
        poolKey: draft.poolKey.trim() || null,
        poolMinSpend:
          draft.poolMinSpend !== "" ? Number(draft.poolMinSpend) : null,
        poolMonthlyCap:
          draft.poolMonthlyCap !== "" ? Number(draft.poolMonthlyCap) : null,
        requiresRegistration: draft.requiresRegistration,
        validFrom: draft.validFrom || null,
        validTo: draft.validTo || null,
        sourceUrl: draft.sourceUrl.trim() || null,
        sourceName: draft.sourceName.trim() || null,
      };
      return initial
        ? await api.updateOffer({ id: initial.id, ...payload })
        : await api.createOffer({ cardId, ...payload });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["offers", cardId] });
      void queryClient.invalidateQueries({ queryKey: ["cards"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["summary"] });
      onDone();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "儲存失敗"),
  });

  const submit = () => {
    if (!draft.title.trim()) {
      setError("請輸入優惠名稱");
      return;
    }
    if (draft.mode === "percent" && draft.ratePercent === "") {
      setError("請輸入回贈百分比，或改用積分／里數模式");
      return;
    }
    if (draft.mode === "points" && draft.pointsPerUnit === "") {
      setError("請輸入每 $1 賺取的積分／里數");
      return;
    }
    if (
      draft.poolKey.trim() &&
      draft.poolMinSpend === "" &&
      draft.poolMonthlyCap === ""
    ) {
      setError("入咗共用組別就要同時入共用門檻或共用總上限");
      return;
    }
    setError(null);
    save.mutate();
  };

  const toggleMethod = (v: string) =>
    set(
      "paymentMethods",
      draft.paymentMethods.includes(v)
        ? draft.paymentMethods.filter((m) => m !== v)
        : [...draft.paymentMethods, v],
    );
  const toggleCategory = (v: string) =>
    set(
      "categories",
      draft.categories.includes(v)
        ? draft.categories.filter((c) => c !== v)
        : [...draft.categories, v],
    );

  return (
    <form
      ref={formRef}
      className="scroll-mt-40 space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h3 className="text-lg font-bold">{initial ? "編輯優惠" : "新增優惠"}</h3>
      <div>
        <label className={labelCls} htmlFor="offer-title">
          優惠名稱
        </label>
        <input
          id="offer-title"
          className={inputCls}
          {...FIELDS.createOffer.title}
          value={draft.title}
          onChange={(e) => set("title", e.target.value)}
          placeholder="例如：指定商戶 8% 回贈"
        />
      </div>
      <div>
        <label className={labelCls} htmlFor="offer-desc">
          說明
        </label>
        <textarea
          id="offer-desc"
          className={inputCls}
          {...FIELDS.createOffer.description}
          rows={2}
          value={draft.description}
          onChange={(e) => set("description", e.target.value)}
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelCls} htmlFor="offer-mode">
            回贈方式
          </label>
          <select
            id="offer-mode"
            className={inputCls}
            value={draft.mode}
            onChange={(e) =>
              set("mode", e.target.value as OfferDraft["mode"])
            }
          >
            <option value="percent">現金回贈 %</option>
            <option value="points">積分／里數（每 $1）</option>
          </select>
        </div>
        {draft.mode === "percent" ? (
          <div>
            <label className={labelCls} htmlFor="offer-rate">
              回贈百分比 %
            </label>
            <input
              id="offer-rate"
              className={inputCls}
              {...FIELDS.createOffer.ratePercent}
              step="0.1"
              value={draft.ratePercent}
              onChange={(e) => set("ratePercent", e.target.value)}
              placeholder="5"
            />
          </div>
        ) : (
          <div>
            <label className={labelCls} htmlFor="offer-points">
              每 $1 賺取
            </label>
            <input
              id="offer-points"
              className={inputCls}
              {...FIELDS.createOffer.pointsPerUnit}
              step="0.1"
              value={draft.pointsPerUnit}
              onChange={(e) => set("pointsPerUnit", e.target.value)}
              placeholder="1.5"
            />
          </div>
        )}
      </div>
      <div>
        <label className={labelCls} htmlFor="offer-unit">
          回贈單位
        </label>
        <input
          id="offer-unit"
          className={inputCls}
          {...FIELDS.createOffer.rewardUnit}
          value={draft.rewardUnit}
          onChange={(e) => set("rewardUnit", e.target.value)}
          placeholder="現金回贈 / +FUN Dollars / 里數 / 積分"
        />
      </div>
      <fieldset>
        <legend className={labelCls}>適用付款方式</legend>
        <div className="flex flex-wrap gap-2">
          {OFFER_METHODS.map((m) => (
            <label
              key={m.value}
              className="flex items-center gap-1 rounded-full border border-[var(--border)] px-3 py-1 text-sm"
            >
              <input
                type="checkbox"
                checked={draft.paymentMethods.includes(m.value)}
                onChange={() => toggleMethod(m.value)}
              />
              {m.label}
            </label>
          ))}
        </div>
      </fieldset>
      <div>
        <label className={labelCls} htmlFor="offer-merchants">
          指定商戶關鍵字（逗號分隔，留空＝任何商戶）
        </label>
        <input
          id="offer-merchants"
          className={inputCls}
          value={draft.merchantKeywords}
          onChange={(e) => set("merchantKeywords", e.target.value)}
          placeholder="例如：Amazon, Netflix"
        />
      </div>
      <fieldset>
        <legend className={labelCls}>適用簽賬類別（留空＝任何類別）</legend>
        <div className="flex flex-wrap gap-2">
          {CATEGORIES.map((c) => (
            <label
              key={c}
              className="flex items-center gap-1 rounded-full border border-[var(--border)] px-3 py-1 text-sm"
            >
              <input
                type="checkbox"
                checked={draft.categories.includes(c)}
                onChange={() => toggleCategory(c)}
              />
              {c}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelCls} htmlFor="offer-min">
            每月最低簽賬（HKD，留空＝無）
          </label>
          <input
            id="offer-min"
            className={inputCls}
            {...FIELDS.createOffer.minMonthlySpend}
            step="1"
            value={draft.minMonthlySpend}
            onChange={(e) => set("minMonthlySpend", e.target.value)}
            placeholder="3000"
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="offer-cap">
            每月回贈上限（留空＝無上限）
          </label>
          <input
            id="offer-cap"
            className={inputCls}
            {...FIELDS.createOffer.monthlyCap}
            step="1"
            value={draft.monthlyCap}
            onChange={(e) => set("monthlyCap", e.target.value)}
            placeholder="500"
          />
        </div>
      </div>
      <fieldset className="space-y-3 rounded-lg border border-[var(--border)] p-3">
        <legend className={labelCls}>共用門檻／共用總上限（同一推廣多條優惠共用）</legend>
        <p className="text-sm text-[var(--dim)]">
          有啲推廣係幾條優惠共用一個每月門檻同一個總上限（例如中銀 Cheers 餐飲＋外幣共用
          $5,000 門檻同 300,000 分總帽、恒生 MMPOWER 加碼類別共用 $3,000 門檻同 $500
          上限）。將呢啲優惠填同一個組別名，引擎就會合併計算：門檻用全月總簽賬一次過判斷，上限先扣每條自己嘅上限、再扣全組總帽。唔係共用嘅優惠留空就得。
        </p>
        <div>
          <label className={labelCls} htmlFor="offer-pool-key">
            共用組別名（留空＝獨立計算）
          </label>
          <input
            id="offer-pool-key"
            className={inputCls}
            {...FIELDS.createOffer.poolKey}
            value={draft.poolKey}
            onChange={(e) => set("poolKey", e.target.value)}
            placeholder="例如：boc-cheers-10x"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="offer-pool-min">
              共用每月最低簽賬（HKD）
            </label>
            <input
              id="offer-pool-min"
              className={inputCls}
              {...FIELDS.createOffer.poolMinSpend}
              step="1"
              value={draft.poolMinSpend}
              onChange={(e) => set("poolMinSpend", e.target.value)}
              placeholder="5000"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="offer-pool-cap">
              共用每月總上限（回贈單位）
            </label>
            <input
              id="offer-pool-cap"
              className={inputCls}
              {...FIELDS.createOffer.poolMonthlyCap}
              step="1"
              value={draft.poolMonthlyCap}
              onChange={(e) => set("poolMonthlyCap", e.target.value)}
              placeholder="300000"
            />
          </div>
        </div>
      </fieldset>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelCls} htmlFor="offer-from">
            生效日期
          </label>
          <input
            id="offer-from"
            className={inputCls}
            type="date"
            value={draft.validFrom}
            onChange={(e) => set("validFrom", e.target.value)}
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="offer-to">
            完結日期
          </label>
          <input
            id="offer-to"
            className={inputCls}
            type="date"
            value={draft.validTo}
            onChange={(e) => set("validTo", e.target.value)}
          />
        </div>
      </div>
      <label className="flex items-center gap-2 text-base">
        <input
          type="checkbox"
          className="h-5 w-5"
          checked={draft.requiresRegistration}
          onChange={(e) => set("requiresRegistration", e.target.checked)}
        />
        需要先登記／註冊先有呢個優惠
      </label>
      <div>
        <label className={labelCls} htmlFor="offer-source">
          來源連結（銀行官方頁面）
        </label>
        <input
          id="offer-source"
          className={inputCls}
          {...FIELDS.createOffer.sourceUrl}
          value={draft.sourceUrl}
          onChange={(e) => set("sourceUrl", e.target.value)}
          placeholder="https://…"
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" className={btnPrimary} disabled={save.isPending}>
          {save.isPending ? "儲存中…" : "儲存優惠"}
        </button>
        <button type="button" className={btnGhost} onClick={onDone}>
          取消
        </button>
      </div>
    </form>
  );
}

/* ------------------------------ offers list ----------------------------- */

function OfferCard({
  offer,
  onEdit,
}: {
  offer: Offer;
  onEdit: () => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["offers", offer.cardId] });
    void queryClient.invalidateQueries({ queryKey: ["cards"] });
    void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    void queryClient.invalidateQueries({ queryKey: ["summary"] });
  };
  const toggleReg = useMutation({
    mutationFn: async () =>
      await api.setOfferRegistered({
        id: offer.id,
        registered: !offer.registered,
      }),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "更新失敗"),
  });
  const [showRegForm, setShowRegForm] = useState(false);
  const [regRef, setRegRef] = useState("");
  const [regError, setRegError] = useState<string | null>(null);
  const register = useMutation({
    mutationFn: async () =>
      await api.setOfferRegistered({
        id: offer.id,
        registered: true,
        registrationRef: regRef.trim(),
      }),
    onSuccess: () => {
      invalidate();
      setShowRegForm(false);
      setRegRef("");
      setRegError(null);
    },
    onError: (e) => setRegError(e instanceof Error ? e.message : "儲存失敗"),
  });
  const submitRegistration = () => {
    if (!regRef.trim()) {
      setRegError("請輸入登記時嘅編號作紀錄，登記咗先會計呢個優惠嘅回贈");
      return;
    }
    setRegError(null);
    register.mutate();
  };
  const remove = useMutation({
    mutationFn: async () => await api.deleteOffer({ id: offer.id }),
    onSuccess: invalidate,
    onError: (e) => setError(e instanceof Error ? e.message : "刪除失敗"),
  });
  const [confirmDelete, setConfirmDelete] = useState(false);

  const rateLabel =
    offer.ratePercent != null
      ? `${offer.ratePercent}% ${offer.rewardUnit}`
      : offer.pointsPerUnit != null
        ? `每 $1 賺 ${offer.pointsPerUnit} ${offer.rewardUnit}`
        : offer.rewardUnit;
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
  const capLabel = (n: number) =>
    offer.rewardUnit === "現金回贈" || offer.rewardUnit.includes("Dollars")
      ? `$${n.toLocaleString("en-HK")}`
      : `${n.toLocaleString("en-HK")} ${offer.rewardUnit}`;
  if (offer.minMonthlySpend != null) {
    conditions.push(
      `每月簽滿 $${offer.minMonthlySpend.toLocaleString("en-HK")}`,
    );
  }
  if (offer.monthlyCap != null) {
    conditions.push(`呢條優惠每月上限 ${capLabel(offer.monthlyCap)}`);
  }
  if (offer.poolKey) {
    if (offer.poolMinSpend != null) {
      conditions.push(
        `共用門檻：同組優惠合併計算，每月總簽賬滿 $${offer.poolMinSpend.toLocaleString("en-HK")} 一齊觸發`,
      );
    }
    if (offer.poolMonthlyCap != null) {
      conditions.push(
        `共用總上限：同組優惠每月合共最多 ${capLabel(offer.poolMonthlyCap)}`,
      );
    }
  }
  if (offer.validFrom || offer.validTo) {
    conditions.push(
      `${offer.validFrom ?? "即日起"} 至 ${offer.validTo ?? "另行通知"}`,
    );
  }

  return (
    <article className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="font-bold">{offer.title}</h4>
          <p className="text-xl font-black tabular-nums text-[var(--reward)]">
            {rateLabel}
          </p>
        </div>
        {offer.requiresRegistration &&
          (offer.registered ? (
            <span className="rounded-full bg-[var(--accent)] px-2 py-1 text-xs font-bold text-[var(--accent-text)]">
              已登記
            </span>
          ) : (
            <span className="rounded-full bg-[var(--alert)] px-2 py-1 text-xs font-bold text-white">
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
      {offer.sourceUrl && (
        <p className="mt-2 text-sm">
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
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--alert)]">
          {error}
        </p>
      )}
      {offer.requiresRegistration && offer.registered && (
        <p className="mt-2 text-sm text-[var(--dim)]">
          登記編號：
          {offer.registrationRef ? (
            <span className="font-mono font-bold text-[var(--text)]">
              {offer.registrationRef}
            </span>
          ) : (
            "（未記錄編號）"
          )}
        </p>
      )}
      {showRegForm && (
        <form
          className="mt-3 space-y-2 rounded-lg border border-[var(--border)] p-3"
          onSubmit={(e) => {
            e.preventDefault();
            submitRegistration();
          }}
        >
          <div>
            <label className={labelCls} htmlFor={`reg-ref-${offer.id}`}>
              登記編號
            </label>
            <input
              id={`reg-ref-${offer.id}`}
              className={inputCls}
              {...FIELDS.setOfferRegistered.registrationRef}
              value={regRef}
              onChange={(e) => setRegRef(e.target.value)}
              placeholder="輸入登記時收到嘅編號"
            />
          </div>
          <p className="text-sm text-[var(--dim)]">
            記錄低編號之後，呢個優惠先會開始計回贈；未登記就唔計。
          </p>
          {regError && (
            <p role="alert" className="text-sm text-[var(--alert)]">
              {regError}
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="submit"
              className={btnPrimary}
              disabled={register.isPending}
            >
              {register.isPending ? "儲存中…" : "儲存登記"}
            </button>
            <button
              type="button"
              className={btnGhost}
              onClick={() => setShowRegForm(false)}
            >
              取消
            </button>
          </div>
        </form>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {offer.requiresRegistration && !offer.registered && (
          <button
            type="button"
            className={btnGhost}
            onClick={() => setShowRegForm((v) => !v)}
          >
            登記咗，輸入登記編號
          </button>
        )}
        {offer.requiresRegistration && offer.registered && (
          <button
            type="button"
            className={btnGhost}
            disabled={toggleReg.isPending}
            onClick={() => toggleReg.mutate()}
          >
            改為未登記
          </button>
        )}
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

/* ------------------------------- main view ------------------------------ */

export function CardsView() {
  const queryClient = useQueryClient();
  const [showCardForm, setShowCardForm] = useState(false);
  const [editingCard, setEditingCard] = useState<Card | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [showOfferForm, setShowOfferForm] = useState(false);
  const [editingOffer, setEditingOffer] = useState<Offer | null>(null);
  const [confirmDeleteCard, setConfirmDeleteCard] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const cards = useQuery({
    queryKey: ["cards"],
    queryFn: () => api.listCards({}),
    refetchInterval: (query) =>
      query.state.data?.cards.some((c) => c.researchStatus === "researching")
        ? 4000
        : false,
  });
  const selected =
    cards.data?.cards.find((c) => c.id === selectedId) ?? null;

  const offers = useQuery({
    queryKey: ["offers", selectedId],
    queryFn: () => api.listOffers({ cardId: selectedId as number }),
    enabled: selectedId != null,
  });

  const research = useMutation({
    mutationFn: async (cardId: number) =>
      await api.researchOffers({ cardId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cards"] });
    },
    onError: (e) =>
      setActionError(e instanceof Error ? e.message : "研究啟動失敗"),
  });
  const deleteCard = useMutation({
    mutationFn: async (cardId: number) => await api.deleteCard({ id: cardId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cards"] });
      setSelectedId(null);
      setConfirmDeleteCard(false);
    },
    onError: (e) =>
      setActionError(e instanceof Error ? e.message : "刪除失敗"),
  });

  if (cards.isPending) return <p className="py-8 text-center">載入中…</p>;
  if (cards.error)
    return (
      <p role="alert" className="py-8 text-center text-[var(--alert)]">
        載入信用卡失敗，請重新整理。
      </p>
    );

  return (
    <div className="space-y-4">
      {cards.data.cards.length === 0 && !showCardForm && (
        <div className="rounded-xl border border-dashed border-[var(--border)] p-6 text-center">
          <p className="font-bold">未有任何信用卡記錄</p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            新增你嘅信用卡，之後就可以研究每張卡嘅優惠、記錄簽賬同自動計回贈。
          </p>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        {cards.data.cards.map((card) => (
          <button
            key={card.id}
            type="button"
            onClick={() => {
              setSelectedId(card.id === selectedId ? null : card.id);
              setShowOfferForm(false);
              setEditingOffer(null);
              setConfirmDeleteCard(false);
            }}
            className="rounded-2xl p-4 text-left text-white shadow-sm"
            style={{ backgroundColor: card.color }}
            aria-pressed={selectedId === card.id}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-lg font-black leading-tight">{card.name}</p>
                <p className="text-sm opacity-80">
                  {[card.bank, card.network].filter(Boolean).join(" · ")}
                </p>
              </div>
              {card.unregisteredCount > 0 && (
                <span className="rounded-full bg-white px-2 py-1 text-xs font-bold text-[var(--alert)]">
                  {card.unregisteredCount} 個優惠未登記
                </span>
              )}
            </div>
            <p className="mt-4 font-mono text-base tracking-widest">
              {card.first6 ? `${card.first6} ` : ""}•••• {card.last4}
            </p>
            {card.applePayNumbers.length > 0 && (
              <ul className="mt-1 space-y-0.5 text-sm opacity-80">
                {card.applePayNumbers.map((d, i) => (
                  <li
                    key={`${d.last4}-${i}`}
                    className="font-mono tracking-wider"
                  >
                    Apple Pay{d.label ? `（${d.label}）` : ""}：•••• {d.last4}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-1 text-sm opacity-80">
              {card.offerCount} 條優惠規則
              {card.researchStatus === "researching" && " · 研究緊優惠…"}
              {card.researchedAt &&
                ` · 優惠更新於 ${new Date(card.researchedAt).toLocaleDateString("zh-HK")}`}
            </p>
            <p className="mt-1 text-sm opacity-80">
              {card.statementDayOfMonth != null
                ? `每月 ${card.statementDayOfMonth} 號出月結單`
                : "未記錄出月結單日子（上載月結單後自動記低）"}
            </p>
          </button>
        ))}
      </div>

      {!showCardForm && !editingCard && (
        <button
          type="button"
          className={btnPrimary}
          onClick={() => setShowCardForm(true)}
        >
          ＋ 新增信用卡
        </button>
      )}
      {showCardForm && (
        <CardForm initial={null} onDone={() => setShowCardForm(false)} />
      )}

      {actionError && (
        <p role="alert" className="text-sm text-[var(--alert)]">
          {actionError}
        </p>
      )}

      {selected && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-xl font-black">{selected.name} 嘅優惠</h2>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={
                research.isPending || selected.researchStatus === "researching"
              }
              onClick={() => research.mutate(selected.id)}
            >
              {selected.researchStatus === "researching"
                ? "研究緊最新優惠…"
                : "研究最新優惠"}
            </button>
            <button
              type="button"
              className={btnGhost}
              onClick={() => {
                setShowOfferForm(true);
                setEditingOffer(null);
              }}
            >
              ＋ 人手加優惠
            </button>
            <button
              type="button"
              className={btnGhost}
              onClick={() => setEditingCard(selected)}
            >
              編輯信用卡
            </button>
            {confirmDeleteCard ? (
              <>
                <button
                  type="button"
                  className={btnDanger}
                  disabled={deleteCard.isPending}
                  onClick={() => deleteCard.mutate(selected.id)}
                >
                  確認刪除此卡
                </button>
                <button
                  type="button"
                  className={btnGhost}
                  onClick={() => setConfirmDeleteCard(false)}
                >
                  唔刪
                </button>
              </>
            ) : (
              <button
                type="button"
                className={btnGhost}
                onClick={() => setConfirmDeleteCard(true)}
              >
                刪除此卡
              </button>
            )}
          </div>
          {editingCard && (
            <CardForm
              initial={editingCard}
              onDone={() => setEditingCard(null)}
            />
          )}
          {selected.researchStatus === "researching" && (
            <p className="text-sm text-[var(--dim)]">
              正在查閱發卡銀行官方資料，通常需時一兩分鐘，結果會自動出現喺下面。
            </p>
          )}
          {selected.researchStatus === "failed" && (
            <p className="text-sm text-[var(--alert)]">
              上次研究未能搵到可靠官方資料，你可以再試一次，或者人手加入優惠規則。
            </p>
          )}
          {showOfferForm && !editingOffer && (
            <OfferForm
              cardId={selected.id}
              initial={null}
              onDone={() => setShowOfferForm(false)}
            />
          )}
          {editingOffer && (
            <OfferForm
              cardId={selected.id}
              initial={editingOffer}
              onDone={() => setEditingOffer(null)}
            />
          )}
          {offers.isPending && <p>載入優惠中…</p>}
          {offers.data && offers.data.offers.length === 0 && !showOfferForm && (
            <p className="rounded-xl border border-dashed border-[var(--border)] p-4 text-center text-sm text-[var(--dim)]">
              未有優惠規則。撳「研究最新優惠」由銀行官方資料自動搵，或者人手加入。
            </p>
          )}
          <div className="space-y-3">
            {offers.data?.offers.map((offer) => (
              <OfferCard
                key={offer.id}
                offer={offer}
                onEdit={() => {
                  setEditingOffer(offer);
                  setShowOfferForm(false);
                }}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
