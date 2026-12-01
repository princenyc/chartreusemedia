-- Chartreuse Media subscriber list. This database is the source of truth.
-- Buttondown is the sending service and gets a copy of each subscriber.

CREATE TABLE IF NOT EXISTS subscribers (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  email            TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  -- pending: signed up, has not clicked the confirmation email
  -- active: confirmed
  -- unsubscribed: opted out (honor this everywhere, including any export)
  status           TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'active', 'unsubscribed')),
  source           TEXT,               -- where the form lives, e.g. 'homepage'
  referrer         TEXT,               -- page the visitor came from
  utm_source       TEXT,
  utm_medium       TEXT,
  utm_campaign     TEXT,
  country          TEXT,               -- Cloudflare country code. The IP itself is not stored.
  buttondown_id    TEXT,
  buttondown_sync  TEXT    NOT NULL DEFAULT 'pending'
                   CHECK (buttondown_sync IN ('pending', 'ok', 'failed')),
  buttondown_error TEXT,
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  confirmed_at     TEXT,
  unsubscribed_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_subscribers_buttondown_id ON subscribers (buttondown_id);
CREATE INDEX IF NOT EXISTS idx_subscribers_sync ON subscribers (buttondown_sync);

-- One row per subscriber per product. Only the free Sunday roundup is used now.
-- The paid products get rows here once trials and billing exist.
CREATE TABLE IF NOT EXISTS subscriptions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id  INTEGER NOT NULL REFERENCES subscribers (id) ON DELETE CASCADE,
  product        TEXT    NOT NULL
                 CHECK (product IN ('sunday_roundup', 'daily_briefing', 'culture_radar', 'field_guides')),
  status         TEXT    NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'trialing', 'past_due', 'canceled')),
  trial_ends_at  TEXT,
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (subscriber_id, product)
);
