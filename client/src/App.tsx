import { useState } from "react";
import { SafeAreaTopScrim, setFailureNoticeText } from "@hatch/space-sdk/client";
import { CardsView } from "./CardsView";
import { Dashboard } from "./Dashboard";
import { OffersView } from "./OffersView";
import { PartySummaryView } from "./PartySummaryView";
import { RecommendView } from "./RecommendView";
import { StatementsView } from "./StatementsView";
import { TransactionsView } from "./TransactionsView";

setFailureNoticeText((_error, message) =>
  /[一-鿿]/.test(message) ? message : "操作失敗，請稍後再試。",
);

type Tab = "home" | "cards" | "offers" | "ask" | "txns" | "party" | "stmts";

const TABS: { value: Tab; label: string }[] = [
  { value: "home", label: "總覽" },
  { value: "cards", label: "信用卡" },
  { value: "offers", label: "優惠" },
  { value: "ask", label: "用邊張卡" },
  { value: "txns", label: "簽賬" },
  { value: "party", label: "收錢總結" },
  { value: "stmts", label: "月結單" },
];

export function App() {
  const [tab, setTab] = useState<Tab>("home");

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <header className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--bg)] pt-safe">
        <nav
          className="mx-auto flex max-w-3xl items-center gap-2 overflow-x-auto px-3 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          aria-label="主要分頁"
        >
          {TABS.map((t) => (
            <button
              key={t.value}
              type="button"
              onClick={() => setTab(t.value)}
              aria-pressed={tab === t.value}
              className={`shrink-0 whitespace-nowrap rounded-full border px-4 py-2 text-sm font-bold shadow-sm ${
                tab === t.value
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-text)]"
                  : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)]"
              }`}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-3xl px-3 pb-10 pt-4">
        {tab === "home" && (
          <Dashboard
            goCards={() => setTab("cards")}
            goTxns={() => setTab("txns")}
            goStatements={() => setTab("stmts")}
            goParty={() => setTab("party")}
          />
        )}
        {tab === "cards" && <CardsView />}
        {tab === "offers" && <OffersView goCards={() => setTab("cards")} />}
        {tab === "ask" && <RecommendView />}
        {tab === "txns" && <TransactionsView />}
        {tab === "party" && <PartySummaryView />}
        {tab === "stmts" && <StatementsView />}
      </main>
    </div>
  );
}
