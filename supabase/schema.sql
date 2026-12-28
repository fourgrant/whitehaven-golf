-- ============================================================
-- Sheila (Whitehaven Sunday League) — Supabase Schema
-- Run this in the Supabase SQL editor after creating your project
-- ============================================================

-- PLAYERS
CREATE TABLE IF NOT EXISTS players (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text UNIQUE NOT NULL,
  avg_score     numeric DEFAULT 40.0,
  rounds_played integer DEFAULT 0,
  active        boolean NOT NULL DEFAULT true,
  email         text,
  phone         text,
  groupme_user_id text UNIQUE,          -- set the first time Sheila matches a GroupMe sender to this player
  is_commish    boolean NOT NULL DEFAULT false, -- listed in the Lead Commish dropdown
  venmo         text,                  -- Venmo handle without the @; Sheila posts it as "who to pay"
  base_avg      numeric,               -- DEPRECATED: historical-baseline blend removed; averages come from finalized app rounds only
  base_rounds   integer NOT NULL DEFAULT 0, -- DEPRECATED: see base_avg
  created_at    timestamptz DEFAULT now()
);

-- ROUNDS
CREATE TABLE IF NOT EXISTS rounds (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  date             date NOT NULL,
  course           text NOT NULL DEFAULT 'Whitehaven',
  buyin_per_player numeric NOT NULL DEFAULT 12,
  cth_per_player   numeric NOT NULL DEFAULT 2,
  status           text NOT NULL DEFAULT 'setup' CHECK (status IN ('setup','in_progress','complete')),
  lead_commish_id  uuid REFERENCES players(id),
  team_scores      jsonb DEFAULT '{}'::jsonb,  -- map of team letter -> score, e.g. {"A":107,"B":112}
  round_state      jsonb DEFAULT '{}'::jsonb,  -- draft state: {holeWinners, cthWinners, tiebreakerScores}
  max_players      int DEFAULT 24,             -- RSVP cap; later RSVPs go on the waitlist. NULL = no cap
  rsvp_list_sig    text,                       -- who was on the last list Sheila posted (evening list skips if unchanged)
  created_at       timestamptz DEFAULT now()
);

-- ROUND_PLAYERS
CREATE TABLE IF NOT EXISTS round_players (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id    uuid NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  player_id   uuid NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  team        text,
  score       integer,
  holes_won   integer NOT NULL DEFAULT 0,
  cth_winner  boolean NOT NULL DEFAULT false,
  cth_count   integer NOT NULL DEFAULT 0,  -- # of CTH holes won this round (0, 1, or 2)
  paid_in     boolean NOT NULL DEFAULT false,
  paid_out    boolean NOT NULL DEFAULT false,
  UNIQUE(round_id, player_id)
);

-- ROUND_RESULTS
CREATE TABLE IF NOT EXISTS round_results (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id       uuid NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  player_id      uuid NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  team_winnings  numeric NOT NULL DEFAULT 0,
  skin_winnings  numeric NOT NULL DEFAULT 0,
  cth_winnings   numeric NOT NULL DEFAULT 0,
  total_winnings numeric NOT NULL DEFAULT 0,
  UNIQUE(round_id, player_id)
);

-- SEASONS
-- The Stats tab shows the newest season with is_public = true. Read-only to the
-- site's public key; flip is_public from the Supabase dashboard or a server function.
CREATE TABLE IF NOT EXISTS seasons (
  year       integer PRIMARY KEY,
  starts_on  date NOT NULL,
  ends_on    date NOT NULL,
  is_public  boolean NOT NULL DEFAULT false,
  CHECK (ends_on >= starts_on)
);
ALTER TABLE seasons ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Public read" ON seasons FOR SELECT USING (true);  -- no write policy on purpose
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON seasons FROM anon, authenticated;
GRANT SELECT ON seasons TO anon, authenticated;
INSERT INTO seasons (year, starts_on, ends_on, is_public) VALUES
  (2026, '2026-01-01', '2026-12-31', true),
  (2027, '2027-01-01', '2027-12-31', false)
ON CONFLICT (year) DO NOTHING;

-- ============================================================
-- ROW LEVEL SECURITY
-- ============================================================

ALTER TABLE players      ENABLE ROW LEVEL SECURITY;
ALTER TABLE rounds       ENABLE ROW LEVEL SECURITY;
ALTER TABLE round_players ENABLE ROW LEVEL SECURITY;
ALTER TABLE round_results ENABLE ROW LEVEL SECURITY;

-- Public read
CREATE POLICY "Public read" ON players      FOR SELECT USING (true);
CREATE POLICY "Public read" ON rounds       FOR SELECT USING (true);
CREATE POLICY "Public read" ON round_players FOR SELECT USING (true);
CREATE POLICY "Public read" ON round_results FOR SELECT USING (true);

-- Public write (commish auth is client-side; fine for private friend-group app)
CREATE POLICY "Public write" ON players      FOR ALL USING (true);
CREATE POLICY "Public write" ON rounds       FOR ALL USING (true);
CREATE POLICY "Public write" ON round_players FOR ALL USING (true);
CREATE POLICY "Public write" ON round_results FOR ALL USING (true);

-- ============================================================
-- INDEXES
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_round_players_round_id  ON round_players(round_id);
CREATE INDEX IF NOT EXISTS idx_round_players_player_id ON round_players(player_id);
CREATE INDEX IF NOT EXISTS idx_round_results_round_id  ON round_results(round_id);
CREATE INDEX IF NOT EXISTS idx_round_results_player_id ON round_results(player_id);
CREATE INDEX IF NOT EXISTS idx_rounds_status           ON rounds(status);
CREATE INDEX IF NOT EXISTS idx_rounds_date             ON rounds(date DESC);

-- ============================================================
-- SEED DATA — 50 Players
-- ============================================================

INSERT INTO players (name, avg_score, rounds_played) VALUES
('Burton', 34.0, 1),
('Jon Murdock', 34.2, 10),
('Randy K.', 35.1, 24),
('Corey', 35.5, 4),
('Terry W.', 36.5, 8),
('Terrence (T$)', 36.8, 37),
('Larry', 37.5, 13),
('William W.', 37.7, 11),
('Jay Sheffield', 37.75, 8),
('Justin G', 37.89, 9),
('Dick', 38.1, 31),
('Nathan', 38.1, 49),
('Andy', 38.25, 8),
('Ben M.', 38.33, 3),
('Robin', 38.4, 40),
('Justin D', 38.43, 7),
('Billie W.', 38.5, 13),
('Lee', 38.8, 36),
('Rich P', 38.9, 29),
('Stuart', 38.9, 14),
('Matt W', 39.0, 5),
('Zac', 39.2, 41),
('Chris Lareau', 39.33, 3),
('Spencer T', 39.33, 3),
('Trey', 39.33, 3),
('Arthur', 39.4, 32),
('Benton', 39.5, 52),
('Bill S.', 39.6, 46),
('Harry O', 39.8, 28),
('Joe Jones', 40.1, 39),
('Webb Playford', 40.33, 9),
('David T.', 40.6, 5),
('Will Goodwin', 40.7, 47),
('Cary', 40.8, 25),
('Ricky', 40.86, 7),
('Ben H.', 41.0, 1),
('Robby', 41.1, 42),
('John G.', 41.33, 3),
('Brent P', 41.5, 2),
('JC Youngblood', 41.5, 2),
('Bryan H.', 41.6, 43),
('Joe Boone', 41.6, 5),
('Iain', 41.9, 25),
('Latty', 42.0, 5),
('John Markham', 42.1, 46),
('Hugh', 42.3, 14),
('Chip', 43.2, 12),
('Whitten S.', 43.33, 3),
('Colin', 44.0, 1),
('Sam G.', 44.0, 7)
ON CONFLICT (name) DO NOTHING;

-- ============================================================
-- RSVPS
-- ============================================================

CREATE TABLE IF NOT EXISTS rsvps (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id   uuid NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  player_id  uuid REFERENCES players(id) ON DELETE SET NULL,
  name       text NOT NULL,
  email      text,                     -- legacy: no longer collected (RSVPs come from the web page or GroupMe)
  phone      text,                     -- legacy
  waitlisted boolean,                  -- set on insert by rsvps_waitlist when the round is full; pass false to force in
  created_at timestamptz DEFAULT now(),
  UNIQUE(round_id, player_id)
);

-- New RSVPs past the round's max_players go on the waitlist.
CREATE OR REPLACE FUNCTION rsvps_set_waitlisted() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cap int; n int;
BEGIN
  IF NEW.waitlisted IS NULL THEN
    SELECT max_players INTO cap FROM rounds WHERE id = NEW.round_id;
    SELECT count(*) INTO n FROM rsvps WHERE round_id = NEW.round_id AND NOT waitlisted;
    NEW.waitlisted := cap IS NOT NULL AND n >= cap;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS rsvps_waitlist ON rsvps;
CREATE TRIGGER rsvps_waitlist BEFORE INSERT ON rsvps FOR EACH ROW EXECUTE FUNCTION rsvps_set_waitlisted();

ALTER TABLE rsvps ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Public read"  ON rsvps FOR SELECT USING (true);
CREATE POLICY "Public write" ON rsvps FOR ALL    USING (true);
CREATE INDEX IF NOT EXISTS idx_rsvps_round_id ON rsvps(round_id);

-- ============================================================
-- MIGRATION (2026-10): GroupMe RSVPs — run once on existing databases
-- ============================================================
-- ALTER TABLE rsvps ALTER COLUMN email DROP NOT NULL;
-- ALTER TABLE rsvps ALTER COLUMN phone DROP NOT NULL;
-- ALTER TABLE rsvps DROP CONSTRAINT IF EXISTS rsvps_round_id_email_key;
-- ALTER TABLE rsvps ADD CONSTRAINT rsvps_round_id_player_id_key UNIQUE (round_id, player_id);
-- ALTER TABLE players ADD COLUMN IF NOT EXISTS groupme_user_id text UNIQUE;
--
-- MIGRATION (2026-11-22): commish list + Venmo
-- ALTER TABLE players ADD COLUMN IF NOT EXISTS is_commish boolean NOT NULL DEFAULT false;
-- ALTER TABLE players ADD COLUMN IF NOT EXISTS venmo text;
--
-- MIGRATION (2026-10-25): RSVP cap + waitlist
-- ALTER TABLE rounds ADD COLUMN IF NOT EXISTS max_players int DEFAULT 24;
-- ALTER TABLE rounds ADD COLUMN IF NOT EXISTS rsvp_list_sig text;
-- ALTER TABLE rsvps ADD COLUMN IF NOT EXISTS waitlisted boolean;
-- UPDATE rsvps SET waitlisted = false WHERE waitlisted IS NULL;
-- (then the rsvps_set_waitlisted function and rsvps_waitlist trigger above)
