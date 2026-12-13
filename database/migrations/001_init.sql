-- ARENA X — PostgreSQL schema (production target)
-- Local development runs the API against a JSON file store (apps/api/data/db.json)
-- so `npm run dev:api` needs zero infrastructure. Apply this schema when
-- DATABASE_URL points at PostgreSQL and migrate the API store seam (see docs/DEPLOYMENT.md).

BEGIN;

CREATE TABLE IF NOT EXISTS users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username      TEXT NOT NULL,
    username_ci   TEXT NOT NULL UNIQUE,           -- lowercased unique callsign
    password_hash TEXT NOT NULL,                  -- scrypt salt:hash, never plaintext
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS users_username_ci_idx ON users (username_ci);

CREATE TABLE IF NOT EXISTS player_profiles (
    username          TEXT PRIMARY KEY REFERENCES users (username_ci) ON DELETE CASCADE,
    rank_rr           INTEGER NOT NULL DEFAULT 0 CHECK (rank_rr >= 0),
    mmr               INTEGER NOT NULL DEFAULT 1000,
    wins              INTEGER NOT NULL DEFAULT 0,
    losses            INTEGER NOT NULL DEFAULT 0,
    kills             INTEGER NOT NULL DEFAULT 0,
    deaths            INTEGER NOT NULL DEFAULT 0,
    headshots         INTEGER NOT NULL DEFAULT 0,
    matches_played    INTEGER NOT NULL DEFAULT 0,
    placement_matches INTEGER NOT NULL DEFAULT 0,
    credits           INTEGER NOT NULL DEFAULT 250 CHECK (credits >= 0),
    favorite_operator TEXT NOT NULL DEFAULT 'BREACHER',
    primary_weapon    TEXT NOT NULL DEFAULT 'AR-01',
    secondary_weapon  TEXT NOT NULL DEFAULT 'P-01',
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cosmetic_inventory (
    username TEXT NOT NULL REFERENCES users (username_ci) ON DELETE CASCADE,
    cosmetic_id TEXT NOT NULL,
    equipped BOOLEAN NOT NULL DEFAULT FALSE,
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (username, cosmetic_id)
);

CREATE TABLE IF NOT EXISTS matches (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username        TEXT NOT NULL REFERENCES users (username_ci) ON DELETE CASCADE,
    mode            TEXT NOT NULL DEFAULT 'xcore',
    won             BOOLEAN NOT NULL,
    rounds_for      INTEGER NOT NULL,
    rounds_against  INTEGER NOT NULL,
    kills           INTEGER NOT NULL,
    deaths          INTEGER NOT NULL,
    headshots       INTEGER NOT NULL,
    objectives_done INTEGER NOT NULL DEFAULT 0,
    rr_delta        INTEGER NOT NULL,             -- computed server-side, never client-supplied
    mmr_delta       INTEGER NOT NULL,
    room_id         TEXT,                         -- Colyseus room id for audit/replay linkage
    played_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS matches_username_idx ON matches (username, played_at DESC);
CREATE INDEX IF NOT EXISTS matches_leaderboard_idx ON player_profiles (rank_rr DESC);

CREATE TABLE IF NOT EXISTS friend_requests (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    from_user  TEXT NOT NULL REFERENCES users (username_ci) ON DELETE CASCADE,
    to_user    TEXT NOT NULL REFERENCES users (username_ci) ON DELETE CASCADE,
    status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (from_user, to_user)
);

CREATE TABLE IF NOT EXISTS friendships (
    user_a TEXT NOT NULL REFERENCES users (username_ci) ON DELETE CASCADE,
    user_b TEXT NOT NULL REFERENCES users (username_ci) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_a, user_b),
    CHECK (user_a < user_b)
);

CREATE TABLE IF NOT EXISTS clans (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name       TEXT NOT NULL UNIQUE,
    leader     TEXT NOT NULL REFERENCES users (username_ci),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS clan_members (
    clan_id   UUID NOT NULL REFERENCES clans (id) ON DELETE CASCADE,
    username  TEXT NOT NULL REFERENCES users (username_ci) ON DELETE CASCADE,
    role      TEXT NOT NULL DEFAULT 'member',
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (clan_id, username)
);

CREATE TABLE IF NOT EXISTS tournaments (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name       TEXT NOT NULL,
    format     TEXT NOT NULL DEFAULT 'single-elimination',
    bracket_size INTEGER NOT NULL DEFAULT 8,
    host       TEXT NOT NULL REFERENCES users (username_ci),
    state      TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','running','finished')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tournament_teams (
    tournament_id UUID NOT NULL REFERENCES tournaments (id) ON DELETE CASCADE,
    team_name TEXT NOT NULL,
    captain   TEXT REFERENCES users (username_ci),
    PRIMARY KEY (tournament_id, team_name)
);
CREATE TABLE IF NOT EXISTS tournament_matches (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tournament_id UUID NOT NULL REFERENCES tournaments (id) ON DELETE CASCADE,
    round_index   INTEGER NOT NULL,
    match_index   INTEGER NOT NULL,
    team_a        TEXT NOT NULL,
    team_b        TEXT NOT NULL,
    winner        TEXT,
    room_id       TEXT,
    verified_by   TEXT,                           -- host/admin who reported the result
    reported_at   TIMESTAMPTZ,
    UNIQUE (tournament_id, round_index, match_index)
);

CREATE TABLE IF NOT EXISTS player_reports (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reporter   TEXT NOT NULL REFERENCES users (username_ci),
    target     TEXT NOT NULL,
    reason     TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewing','actioned','dismissed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS anti_cheat_events (
    id         BIGSERIAL PRIMARY KEY,
    room_id    TEXT,
    username   TEXT,
    event_type TEXT NOT NULL,                     -- e.g. invalid_input, impossible_movement, fire_rate_violation
    detail     JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
