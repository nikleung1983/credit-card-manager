DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  bank TEXT NOT NULL DEFAULT '',
  network TEXT NOT NULL DEFAULT '',
  last4 TEXT NOT NULL,
  apple_pay_last4 TEXT,
  color TEXT NOT NULL DEFAULT '#0c3b2e',
  note TEXT NOT NULL DEFAULT '',
  research_status TEXT NOT NULL DEFAULT 'idle',
  researched_at INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  rate_percent REAL,
  points_per_unit REAL,
  reward_unit TEXT NOT NULL DEFAULT '現金回贈',
  payment_methods TEXT NOT NULL DEFAULT '["any"]',
  merchant_keywords TEXT NOT NULL DEFAULT '[]',
  categories TEXT NOT NULL DEFAULT '[]',
  min_monthly_spend REAL,
  monthly_cap REAL,
  requires_registration INTEGER NOT NULL DEFAULT 0,
  registered INTEGER NOT NULL DEFAULT 0,
  valid_from TEXT,
  valid_to TEXT,
  source_url TEXT,
  source_name TEXT,
  origin TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER REFERENCES cards(id) ON DELETE SET NULL,
  date TEXT NOT NULL,
  merchant TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'HKD',
  payment_method TEXT NOT NULL DEFAULT 'in_store',
  category TEXT NOT NULL DEFAULT '其他',
  note TEXT NOT NULL DEFAULT '',
  receipt_blob_key TEXT,
  matched_offer_id INTEGER REFERENCES offers(id) ON DELETE SET NULL,
  reward_amount REAL,
  reward_unit TEXT,
  reward_note TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE statements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER REFERENCES cards(id) ON DELETE SET NULL,
  label TEXT NOT NULL DEFAULT '',
  file_blob_key TEXT,
  file_mime TEXT,
  file_name TEXT,
  status TEXT NOT NULL DEFAULT 'parsed',
  error_note TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE statement_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  statement_id INTEGER NOT NULL REFERENCES statements(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'HKD',
  status TEXT NOT NULL DEFAULT 'unmatched',
  matched_transaction_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
