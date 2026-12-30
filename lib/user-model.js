// Homestead user-model data layer (v0.0.5; v0.3.0).
//
// Pure DB logic — no HTTP, no express. Imported by:
//   * server.js (runs `migrate(db)` at boot, then `provisionOrClaim` /
//     `reconcileGroups` from the auth middleware)
//   * scripts/test-user-model.js (acceptance tests)
//
// Contract:
//   * `users` is a PROFILE CACHE keyed on `username` (UNIQUE COLLATE
//     NOCASE so 'Jordan' and 'jordan' resolve to the same row at the
//     SQLite layer).
//   * `groups` is a string cache of group names. Authentik owns the
//     lifecycle; Homestead reconciles `user_groups` from the
//     `X-authentik-groups` header on every authenticated request.
//   * CLAIM-first provisioning: a seeded profile (admin, plus any
//     SEED_MEMBERS) is the canonical row for its username. The first request
//     carrying `X-authentik-username: jordan` attaches the auth
//     provider identity to that row instead of creating a duplicate.

'use strict';

const bcrypt = require('bcryptjs');

const USER_COLORS = ['#8a9ec4', '#c48a9e', '#9eb48a', '#d4a85c', '#a87cc4', '#7c9eb8', '#c47c7c', '#7cc4a8'];

// Seed passwords are only read when the users table is empty (first boot).
// Refuse a missing value or a README placeholder instead of seeding an
// admin anyone can guess.
const SEED_PASSWORD_PLACEHOLDERS = new Set([
  'changeme', 'CHANGEME', 'change-me', 'password', 'admin',
  'choose-a-strong-password', 'replace-me', 'REPLACE_ME',
]);
const SEED_PASSWORD_MIN = 8;
const SEED_PASSWORD_WHERE =
  ' Set it in the Unraid container template (Docker tab → homestead → Edit) ' +
  'or in docker-compose.yml, then restart. It is read only when the database is first created.';
function seedPassword(name, raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`${name} is not set. Homestead refuses to create the first admin account without a password.` + SEED_PASSWORD_WHERE);
  }
  if (SEED_PASSWORD_PLACEHOLDERS.has(raw)) {
    throw new Error(`${name} is set to a known placeholder ("${raw}"). Choose a real password.` + SEED_PASSWORD_WHERE);
  }
  if (raw.length < SEED_PASSWORD_MIN) {
    throw new Error(`${name} is shorter than ${SEED_PASSWORD_MIN} characters.` + SEED_PASSWORD_WHERE);
  }
  return raw;
}

// SEED_MEMBERS: optional comma/space-separated usernames seeded as
// household members on a fresh database only (demo installs, local dev,
// the test suite). Each gets `<USERNAME>_PASSWORD` or ADMIN_PASSWORD.
// Invalid names, duplicates and `admin` are skipped.
function parseSeedMembers(raw) {
  const out = [];
  const seen = new Set(['admin']);
  for (const part of String(raw || '').split(/[\s,]+/)) {
    const username = validateUsername(part);
    if (!username || seen.has(username)) continue;
    seen.add(username);
    out.push({ username, display: username.charAt(0).toUpperCase() + username.slice(1) });
  }
  return out;
}

function validateUsername(u) {
  const clean = (u || '').toLowerCase().trim();
  if (!/^[a-z0-9_-]{2,32}$/.test(clean)) return null;
  return clean;
}

function nextColor(db) {
  const idx = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  return USER_COLORS[idx % USER_COLORS.length];
}

// `migrate` is idempotent: it runs the CREATE TABLE statements (guarded
// by IF NOT EXISTS) and the additive ALTER TABLE migrations (guarded by
// PRAGMA table_info checks). Safe to call on every boot, including over
// live data from v0.0.x.
//
// (identity foundation): after creating the legacy `users`
// shape and backfilling its v0.0.x columns, delegate to
// `lib/identity.js` so the `local_credentials` and `identity_links`
// tables are created and backfilled exactly once per installation.
// The two migration steps are independent — `user-model.migrate` can
// run on a DB with NO identity tables yet, and `identity.migrate`
// creates them with FKs pointing at the already-existing `users(id)`.
function migrate(db) {
  db.pragma('journal_mode = WAL');

  // comment block — keep the legacy `users` schema as the
  // permanent product-identity surface. New code reads/writes password
  // state through `local_credentials` and identity info through
  // `identity_links` (lib/identity.js). The columns below stay as
  // deprecated shadow columns until a future migration drops them.

  db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE COLLATE NOCASE NOT NULL,
  display TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#7c9a72',
  pass_hash TEXT NOT NULL DEFAULT '',
  is_admin INTEGER NOT NULL DEFAULT 0,
  avatar_url TEXT,
  preferences TEXT NOT NULL DEFAULT '{}',
  auth_provider TEXT,
  provider_subject TEXT,
  claimed_at TEXT,
  last_seen_at TEXT,
  first_run_completed_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT DEFAULT '',
  assignee TEXT DEFAULT 'all',
  alt_assignee TEXT DEFAULT NULL,
  due_date TEXT,
  recur TEXT DEFAULT '',
  rotate INTEGER DEFAULT 0,
  done INTEGER DEFAULT 0,
  done_by TEXT,
  done_at TEXT,
  created_by TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  date TEXT NOT NULL,
  time TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  owner TEXT DEFAULT 'all',
  created_by TEXT
);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  icon TEXT DEFAULT '🔗',
  descr TEXT DEFAULT '',
  sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE COLLATE NOCASE NOT NULL,
  display_name TEXT,
  source_provider TEXT,
  synced_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS user_groups (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  granted_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, group_id)
);
CREATE TABLE IF NOT EXISTS tile_visibility_groups (
  tile_kind TEXT NOT NULL,
  tile_id INTEGER NOT NULL,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (tile_kind, tile_id, group_id)
);
CREATE TABLE IF NOT EXISTS tile_visibility_users (
  tile_kind TEXT NOT NULL,
  tile_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (tile_kind, tile_id, user_id)
);
`);

  // v2 migrations: per-person ownership + open mode
  const svcCols = db.prepare("PRAGMA table_info(services)").all().map(c => c.name);
  if (!svcCols.includes('owner')) db.exec("ALTER TABLE services ADD COLUMN owner TEXT DEFAULT 'all'");
  if (!svcCols.includes('open_mode')) db.exec("ALTER TABLE services ADD COLUMN open_mode TEXT DEFAULT 'frame'");

  // per-service health checks. health_url NULL = use the tile
  // URL. health_interval_sec 0 = opt out of checking. Runtime state lives
  // in service_health_state so the checker can UPDATE without touching
  // tile config, and so state can be wiped independently.
  if (!svcCols.includes('health_url')) db.exec("ALTER TABLE services ADD COLUMN health_url TEXT DEFAULT NULL");
  if (!svcCols.includes('health_interval_sec')) db.exec("ALTER TABLE services ADD COLUMN health_interval_sec INTEGER NOT NULL DEFAULT 60");
  db.exec(`
CREATE TABLE IF NOT EXISTS service_health_state (
  service_id INTEGER PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'unknown',
  last_status_code INTEGER,
  last_checked_at TEXT,
  last_ok_at TEXT,
  down_since TEXT,
  consecutive_fails INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);`);

  // v0.0.2: users.is_admin
  const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
  if (!userCols.includes('is_admin')) db.exec("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0");

  // v0.0.5: extend users with profile-cache fields.
  const addUserCol = (name, ddl) => {
    if (!userCols.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${ddl}`);
  };
  addUserCol('avatar_url', "avatar_url TEXT");
  addUserCol('preferences', "preferences TEXT NOT NULL DEFAULT '{}'");
  addUserCol('auth_provider', "auth_provider TEXT");
  addUserCol('provider_subject', "provider_subject TEXT");
  addUserCol('claimed_at', "claimed_at TEXT");
  addUserCol('last_seen_at', "last_seen_at TEXT");
  // updated_at needs a constant default at ALTER time (SQLite refuses
  // expression defaults on ADD COLUMN against tables that have rows).
  // The schema-side default is set on fresh CREATE TABLE installs.
  addUserCol('updated_at', "updated_at TEXT");

  // v0.3.0: first-run-completion marker. NULL
  // means "first run not yet completed" — the SPA bootstrap
  // uses this to show the welcome screen. Set to a UTC timestamp once
  // the user finishes the first-run flow; the API surface (GET /api/me)
  // exposes the boolean `first_run = first_run_completed_at IS NULL`.
  addUserCol('first_run_completed_at', "first_run_completed_at TEXT");

  // v0.0.2: tasks.alt_assignee + shift legacy 'both' → 'all'
  const taskCols = db.prepare("PRAGMA table_info(tasks)").all().map(c => c.name);
  if (!taskCols.includes('alt_assignee')) db.exec("ALTER TABLE tasks ADD COLUMN alt_assignee TEXT DEFAULT NULL");
  db.exec("UPDATE tasks SET assignee = 'all' WHERE assignee = 'both'");
  db.exec("UPDATE events SET owner = 'all' WHERE owner = 'both'");
  db.exec("UPDATE services SET owner = 'all' WHERE owner = 'both'");

  // v0.3.0: per-user module enablement.
  // `user_modules` is the toggle table for the Modular Homestead work
  //. Each (user, module) row carries `enabled_at`:
  //   * NULL    → module disabled (kept so data tables survive a toggle)
  //   * <iso>   → module enabled at that timestamp
  // The CHECK constraint enforces the module whitelist at the SQLite
  // layer so any registry drift fails loudly instead of
  // silently storing junk keys. ON DELETE CASCADE mirrors the existing
  // `user_groups`/PK → FK pattern; if a user is purged, their module
  // rows go with them.
  //
  // CREATE TABLE happens here (early) so the table exists before any
  // code path that might insert users on a first boot. The backfill
  // SELECT runs LATER, after the user-seed block, so it picks up
  // freshly inserted users on the same boot.
  //
  // `user_modulesExistedBefore` records whether this is the very first
  // time this migration has ever run against this DB. It gates the
  // one-time grandfather backfill below (from a review
  // finding): existing users at migration time
  // get all six modules (they already had access to everything), but
  // any user created AFTER that point must only get the registry's
  // DEFAULT_ENABLED set ('wall'), never the full six, on every
  // subsequent boot.
  const userModulesExistedBefore = !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_modules'"
  ).get();
  // the CHECK list is now DERIVED from the registry rather
  // than typed out. The original hardcoded six-key literal was exactly
  // the drift this CHECK was meant to prevent — adding a module to
  // lib/modules.js left the DB rejecting the new key until someone
  // remembered to edit this string too. Deriving it makes the registry
  // the single source of truth for both layers.
  //
  // Keys are registry identifiers from a frozen source literal, so
  // interpolating them into DDL is safe; the guard below is
  // belt-and-braces so a future third-party manifest merge can never
  // smuggle a quote into the schema.
  const badKey = modules.MODULE_KEYS.find(k => !/^[a-z0-9_]+$/.test(k));
  if (badKey) {
    throw new Error(`unsafe module key for user_modules CHECK: ${JSON.stringify(badKey)}`);
  }
  const checkList = modules.MODULE_KEYS.map(k => `'${k}'`).join(',');
  db.exec(`
CREATE TABLE IF NOT EXISTS user_modules (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  module_key  TEXT    NOT NULL CHECK (module_key IN (${checkList})),
  enabled_at  TEXT,
  PRIMARY KEY (user_id, module_key)
);
CREATE INDEX IF NOT EXISTS idx_user_modules_user ON user_modules(user_id);
`);

  // rebuild an EXISTING user_modules whose CHECK predates a
  // registry addition. SQLite cannot ALTER a CHECK constraint in place,
  // so widening the whitelist on a live DB needs the standard table
  // rebuild: new table with the current CHECK, copy rows, drop, rename,
  // recreate the index. (The CREATE above is a no-op on such a DB —
  // IF NOT EXISTS does not reconcile a changed definition.)
  //
  // Detection compares the key set inside the stored `module_key IN
  // (...)` clause against the registry, so this is idempotent — a DB
  // already at the current registry rebuilds nothing — and it repairs
  // drift in either direction.
  //
  // `foreign_keys` must be OFF across the DROP so the users(id) FK
  // isn't enforced against the momentarily-absent table. Homestead's
  // better-sqlite3 build defaults that pragma ON (unlike stock SQLite),
  // so it genuinely needs toggling, and SQLite ignores pragma changes
  // inside a transaction — hence the toggle outside the transaction.
  const existingDDL = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_modules'"
  ).get();
  if (existingDDL && existingDDL.sql) {
    const clause = /module_key\s+IN\s*\(([^)]*)\)/i.exec(existingDDL.sql);
    const storedKeys = clause
      ? (clause[1].match(/'([^']*)'/g) || []).map(s => s.slice(1, -1))
      : [];
    const wanted = modules.MODULE_KEYS;
    const drifted = storedKeys.length !== wanted.length
      || wanted.some(k => !storedKeys.includes(k));
    if (drifted) {
      const fkWasOn = db.pragma('foreign_keys', { simple: true }) === 1;
      if (fkWasOn) db.pragma('foreign_keys = OFF');
      try {
        db.transaction(() => {
          // Rows whose key has LEFT the registry are dropped rather
          // than copied — they would violate the new CHECK, and
          // getUserModules() already ignores unknown keys, so such a
          // row was inert before this ran too.
          db.exec(`
CREATE TABLE user_modules__new (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  module_key  TEXT    NOT NULL CHECK (module_key IN (${checkList})),
  enabled_at  TEXT,
  PRIMARY KEY (user_id, module_key)
);
INSERT INTO user_modules__new (user_id, module_key, enabled_at)
SELECT user_id, module_key, enabled_at FROM user_modules
 WHERE module_key IN (${checkList});
DROP TABLE user_modules;
ALTER TABLE user_modules__new RENAME TO user_modules;
CREATE INDEX IF NOT EXISTS idx_user_modules_user ON user_modules(user_id);
`);
        })();
      } finally {
        if (fkWasOn) db.pragma('foreign_keys = ON');
      }
      console.log(`[migrate] user_modules CHECK rebuilt for registry keys: ${wanted.join(', ')}`);
    }
  }

  // v0.0.5 preflight: refuse to boot if the existing user table has
  // case-collisions. SQLite's UNIQUE constraint treats 'Jordan' and
  // 'jordan' as distinct unless the column carries COLLATE NOCASE,
  // which CREATE TABLE IF NOT EXISTS only applies on first install.
  // Existing v0.0.x deployments may have both casings — surface them.
  const dupLower = db.prepare(`
    SELECT LOWER(username) AS u, COUNT(*) AS c, GROUP_CONCAT(username, ', ') AS variants
    FROM users
    GROUP BY LOWER(username)
    HAVING c > 1
  `).all();
  if (dupLower.length > 0) {
    const detail = dupLower.map(d => `${d.u} (${d.variants})`).join('; ');
    throw new Error(
      `users.username has case collisions: ${detail}. Rename the duplicates in the database ` +
      `before restarting Homestead. Homestead cannot tighten the unique constraint until the ` +
      `collisions are resolved.`
    );
  }

  // Seed: admin, plus the optional SEED_MEMBERS household (CLAIM-ready
  // profiles). A fresh install gets only `admin`; real people are added
  // in Settings → Users or arrive through the auth provider. On first
  // X-authentik-username request, the matching seeded row is claimed —
  // id / display / color / preferences stay put; only auth_provider /
  // provider_subject / claimed_at are populated. LAN passwords default
  // to env seeds so /api/login keeps working as the LAN-password fallback.
  const userCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (userCount === 0) {
    // Fail closed, same posture as SESSION_SECRET: no public default
    // password for a freshly seeded admin. Checked before any insert so a
    // refused boot leaves the users table empty and the next boot retries.
    const adminPw = seedPassword('ADMIN_PASSWORD', process.env.ADMIN_PASSWORD);
    const members = parseSeedMembers(process.env.SEED_MEMBERS).map((m) => {
      const name = `${m.username.toUpperCase().replace(/-/g, '_')}_PASSWORD`;
      return { ...m, pw: process.env[name] ? seedPassword(name, process.env[name]) : adminPw };
    });
    const ins = db.prepare('INSERT INTO users (username, display, color, pass_hash, is_admin) VALUES (?,?,?,?,0)');
    ins.run('admin', 'Admin', '#7c9a72', bcrypt.hashSync(adminPw, 10));
    members.forEach((m, i) => {
      ins.run(m.username, m.display, USER_COLORS[i % USER_COLORS.length], bcrypt.hashSync(m.pw, 10));
    });
    const seeded = ['admin', ...members.map(m => m.username)];
    console.log(`[seed] Created CLAIM-ready profiles: ${seeded.join(', ')}. First authentik login will attach identity to the matching row.`);

    // Seed the four canonical groups. household is the
    // shared default; family / media-club / admins slot in as the auth
    // provider's group claim starts arriving.
    const insGroup = db.prepare('INSERT INTO groups (name, display_name, source_provider) VALUES (?,?,?)');
    insGroup.run('household', 'Household', 'authentik');
    insGroup.run('family', 'Family', 'authentik');
    insGroup.run('media-club', 'Media Club', 'authentik');
    insGroup.run('admins', 'Admins', 'authentik');

    // reconcileGroups seeds both the user_groups M2M and the
    // denormalized `is_admin` flag (admin → admins → is_admin=1).
    const idOf = (u) => db.prepare('SELECT id FROM users WHERE username = ?').get(u).id;
    reconcileGroups(db, idOf('admin'), ['admins', 'household']);
    for (const m of members) reconcileGroups(db, idOf(m.username), ['household']);
  } else {
    // Backfill admin flag for existing installations.
    db.exec("UPDATE users SET is_admin = 1 WHERE username = 'admin' AND is_admin = 0");
  }

  // Seed services (replace these with your own URLs in the app).
  if (db.prepare('SELECT COUNT(*) c FROM services').get().c === 0) {
    const ins = db.prepare('INSERT INTO services (name,url,icon,descr,sort) VALUES (?,?,?,?,?)');
    ins.run('Example', '/placeholder-app.html', '🔗', 'Replace with your own services', 1);
  }

  // v0.3.0 backfill, phase 2, corrected per a
  // review finding: the original version
  // ran the full six-module grant unconditionally on EVERY boot, which
  // silently gave all six modules to any user created after this
  // migration shipped — contradicting the design note's §2 / Amendment 2
  // / acceptance criterion 2, all of which require brand-new accounts
  // to start with 'wall' only.
  //
  // Split into two passes:
  //   1. One-time grandfather (gated on `userModulesExistedBefore` being
  //      false, i.e. this is the first boot this migration has ever
  //      run): every user that exists RIGHT NOW — including ones just
  //      seeded above on a fresh install — gets all six modules, since
  //      they already had access to everything pre-modularity. This
  //      pass never runs again once the table exists.
  //   2. Ongoing new-user default (runs every boot): any user with ZERO
  //      rows in user_modules — i.e. created after the grandfather pass
  //      already ran — gets only the registry's DEFAULT_ENABLED set.
  //      INSERT OR IGNORE keeps both passes idempotent and never
  //      clobbers a user-toggled row.
  //
  // The portable UNION ALL subquery is used in place of the newer
  // `VALUES (...) AS alias(col)` syntax: better-sqlite3 ships a
  // SQLite build that doesn't accept the VALUES table-alias form via
  // `db.exec` (the SELECT-from-VALUES form does not parse in this
  // build). Semantically identical and supported on every SQLite since
  // 3.7.
  if (!userModulesExistedBefore) {
    db.exec(`
INSERT OR IGNORE INTO user_modules (user_id, module_key, enabled_at)
SELECT u.id, m.module_key, datetime('now')
  FROM users u
  CROSS JOIN (
    SELECT 'wall'    AS module_key UNION ALL
    SELECT 'lists'   UNION ALL
    SELECT 'calendar' UNION ALL
    SELECT 'chores'  UNION ALL
    SELECT 'apps'    UNION ALL
    SELECT 'agent'
  ) AS m;
`);
  }

  const defaultEnabled = modules.getDefaultEnabled();
  if (defaultEnabled.length > 0) {
    db.prepare(`
INSERT OR IGNORE INTO user_modules (user_id, module_key, enabled_at)
SELECT u.id, d.module_key, datetime('now')
  FROM users u
  JOIN (${defaultEnabled.map(() => "SELECT ? AS module_key").join(' UNION ALL ')}) AS d
  WHERE u.id NOT IN (SELECT DISTINCT user_id FROM user_modules)
`).run(...defaultEnabled);
  }

  // (identity foundation): delegate to lib/identity.js for the
  // canonical local_credentials + identity_links table creation and
  // one-time backfill. Idempotent on every boot. The call sits last so
  // users(id) is guaranteed to exist before the FK is created.
  require('./identity').migrate(db);
}

function getMe(db, username) {
  return db.prepare('SELECT id, username, display, color, is_admin FROM users WHERE username = ?').get(username);
}

function getOrCreateGroupId(db, name) {
  const clean = (name || '').toLowerCase().trim();
  if (!/^[a-z0-9_-]{2,32}$/.test(clean)) return null;
  const existing = db.prepare('SELECT id FROM groups WHERE name = ?').get(clean);
  if (existing) return existing.id;
  const r = db.prepare('INSERT INTO groups (name, display_name, source_provider) VALUES (?, ?, ?)').run(clean, clean, 'authentik');
  return r.lastInsertRowid;
}

// `reconcileGroups` replaces the user's full M2M membership with the
// groups asserted by the auth provider on this request. It also keeps
// the legacy `is_admin` denormalized flag in sync so admin-only HTTP
// endpoints don't need to walk the M2M on every check.
function reconcileGroups(db, userId, groupsFromProvider) {
  const validNames = (Array.isArray(groupsFromProvider) ? groupsFromProvider : [])
    .map(n => (n || '').toLowerCase().trim())
    .filter(n => /^[a-z0-9_-]{2,32}$/.test(n));
  const groupIds = validNames.map(n => getOrCreateGroupId(db, n)).filter(Boolean);
  const tx = db.transaction((uid, gids) => {
    db.prepare('DELETE FROM user_groups WHERE user_id = ?').run(uid);
    const ins = db.prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)');
    for (const gid of gids) ins.run(uid, gid);
    db.prepare(`UPDATE users SET updated_at = datetime('now') WHERE id = ?`).run(uid);
  });
  tx(userId, groupIds);
  const inAdmins = validNames.includes('admins');
  db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(inAdmins ? 1 : 0, userId);
}

// `provisionOrClaim` is the canonical CREATE-or-CLAIM path for an
// EXTERNAL identity arriving at Homestead (e.g. an Authentik header).
//   * identity foundation: the canonical link mechanism is
//     `identity_links(provider, issuer, provider_subject) → users.id`.
//     Username is no longer the long-term link — it's a transitional
//     fallback for the bootstrap data we just backfilled above.
//   * Match path (in order):
//       1. identity_links lookup by (provider, issuer, provider_subject)
//       2. username COLLATE NOCASE match (transitional; preserved so
//          older Authentik logins don't get re-issued new rows)
//   * row exists → CLAIM (refresh last_seen_at, reconcile groups;
//     history stays). Also link the new (provider, issuer, subject)
//     to the user if no link exists yet — this is the path that
//     upgrades a "username-only" profile to a proper identity_links
//     row, after which future lookups hit branch (1) without the
//     username fallback.
//   * no row → CREATE with display=username, color from palette,
//     auth_provider=<provider>, claimed_at=now, AND link the new
//     identity in the same transaction.
//
// Returns the public-safe user row (no pass_hash, no
// auth_provider/provider_subject — those are now on identity_links).
function provisionOrClaim(db, username, provider, providerSubject, groups) {
  const clean = validateUsername(username);
  if (!clean) return null;
  const providerName = (provider || 'header_trust').toLowerCase();
  const subject = providerSubject || clean;
  const identity = require('./identity');

  // Step 1: identity_links match (the canonical lookup).
  const linked = identity.findUserByIdentityLink(db, providerName, 'legacy-bootstrap', subject);
  let user;
  if (linked) {
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(linked.userId);
    db.prepare(`UPDATE users SET
        auth_provider = ?,
        provider_subject = ?,
        claimed_at = COALESCE(claimed_at, datetime('now')),
        last_seen_at = datetime('now'),
        updated_at = datetime('now')
      WHERE id = ?`).run(providerName, subject, user.id);
    return finalizeProvision(db, user, groups);
  }

  // Step 2: username COLLATE NOCASE match (transitional bootstrap).
  user = db.prepare('SELECT * FROM users WHERE username = ?').get(clean);
  if (user) {
    db.prepare(`UPDATE users SET
        auth_provider = COALESCE(auth_provider, ?),
        provider_subject = COALESCE(provider_subject, ?),
        claimed_at = COALESCE(claimed_at, datetime('now')),
        last_seen_at = datetime('now'),
        updated_at = datetime('now')
      WHERE id = ?`).run(providerName, subject, user.id);
    // Upgrade: also create the identity_links row so future lookups
    // skip the username fallback. linkIdentity is a no-op if the
    // exact (provider, issuer, subject) already points at this user.
    try {
      identity.linkIdentity(db, user.id, providerName, 'legacy-bootstrap', subject);
    } catch (e) {
      // Collision with a different user: the username row wins for
      // THIS request (legacy compat), but we deliberately don't link
      // the new identity to it. The collision sits in identity_links
      // for admin review — the admin recovery flow will
      // resolve it. Swallow the collision here so the request still
      // succeeds; log it for the audit trail.
      console.warn(`[identity] provisionOrClaim collision for ${providerName}/${subject} vs user ${user.id}: ${e.message}`);
    }
    return finalizeProvision(db, user, groups);
  }

  // Step 3: CREATE the user + link the identity in one transaction.
  const tx = db.transaction(() => {
    const color = nextColor(db);
    const r = db.prepare(`INSERT INTO users
        (username, display, color, pass_hash, is_admin, auth_provider, provider_subject, claimed_at, last_seen_at)
        VALUES (?, ?, ?, '', 0, ?, ?, datetime('now'), datetime('now'))`)
      .run(clean, clean, color, providerName, subject);
    identity.linkIdentity(db, r.lastInsertRowid, providerName, 'legacy-bootstrap', subject);
    return r.lastInsertRowid;
  });
  const newId = tx();
  user = db.prepare('SELECT * FROM users WHERE id = ?').get(newId);
  return finalizeProvision(db, user, groups);
}

function finalizeProvision(db, user, groups) {
  if (Array.isArray(groups) && groups.length) reconcileGroups(db, user.id, groups);
  return db.prepare('SELECT id, username, display, color, is_admin FROM users WHERE id = ?').get(user.id);
}

function touchLastSeen(db, userId) {
  db.prepare(`UPDATE users SET last_seen_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(userId);
}

function validateAssignee(db, value) {
  if (value === 'all' || value === null || value === undefined) return true;
  const u = db.prepare('SELECT id FROM users WHERE username = ?').get(value);
  return !!u;
}

// Canonical module whitelist. Mirrors the CHECK constraint on
// `user_modules.module_key`. Centralised here so the API surface
// and the SPA rendering read from the same
// source-of-truth without re-typing the six strings.
//
// the authoritative source is now
// `lib/modules.js` — USER_MODULE_KEYS is derived from
// modules.MODULE_KEYS at load time so the CHECK constraint, the
// registry, and any helpers reading the whitelist cannot drift.
const modules = require('./modules');
const USER_MODULE_KEYS = modules.MODULE_KEYS;

function isUserModuleKey(key) {
  return modules.isModuleKey(key);
}

// `getUserModules` returns the full { module_key, enabled } map for a
// user. Modules without a row (e.g. user inserted before the backfill
// ran) are returned as { enabled: false } so the SPA can render a
// predictable shape regardless of migration state.
function getUserModules(db, userId) {
  const rows = db.prepare('SELECT module_key, enabled_at FROM user_modules WHERE user_id = ?').all(userId);
  const byKey = Object.fromEntries(USER_MODULE_KEYS.map(k => [k, { module_key: k, enabled: false, enabled_at: null }]));
  for (const r of rows) {
    if (!Object.prototype.hasOwnProperty.call(byKey, r.module_key)) continue; // ignore legacy/unknown keys
    byKey[r.module_key] = {
      module_key: r.module_key,
      enabled: r.enabled_at !== null,
      enabled_at: r.enabled_at,
    };
  }
  return byKey;
}

// `setUserModule` toggles a single module for a user. enabled=true
// stamps `enabled_at` (UTC now); enabled=false clears it. Never deletes
// the row — that's the whole point of the table: disabling the
// `chores` module must NOT wipe the tasks table that chores writes to.
function setUserModule(db, userId, moduleKey, enabled) {
  if (!isUserModuleKey(moduleKey)) throw new Error(`unknown module_key: ${moduleKey}`);
  // Upsert via INSERT … ON CONFLICT to keep the row across toggles.
  if (enabled) {
    db.prepare(`INSERT INTO user_modules (user_id, module_key, enabled_at)
                VALUES (?, ?, datetime('now'))
                ON CONFLICT(user_id, module_key) DO UPDATE SET enabled_at = excluded.enabled_at`)
      .run(userId, moduleKey);
  } else {
    db.prepare(`INSERT INTO user_modules (user_id, module_key, enabled_at)
                VALUES (?, ?, NULL)
                ON CONFLICT(user_id, module_key) DO UPDATE SET enabled_at = NULL`)
      .run(userId, moduleKey);
  }
  return getUserModules(db, userId)[moduleKey];
}

// `getEnabledModules` returns the user's
// ENABLED modules as an ordered array of registered entries. Order
// follows `lib/modules.js` REGISTRY_ORDER so the SPA renders the home
// grid in a deterministic order regardless of which row order the
// DB returned them in. Unknown / legacy module_key rows in
// `user_modules` (e.g. from a future registry removal) are silently
// skipped — the API surface only ever sees registered modules.
//
// Returned shape: Array<{ key, name, description, icon, room, requires,
// tier, version, author, url, open_mode, scopes, mcp, webhooks,
// entity_kinds, default_enabled, enabled_at }>
// — i.e. the registry entry with `enabled_at` appended so the API
// and the SPA can show "enabled since …" without a
// second lookup.
function getEnabledModules(db, userId) {
  // Single query: pull every enabled row for the user, join in
  // registry order by sorting in JS (REGISTRY_ORDER is the canonical
  // order; SQLite has no stable ordering guarantee here).
  const rows = db.prepare(
    'SELECT module_key, enabled_at FROM user_modules WHERE user_id = ? AND enabled_at IS NOT NULL'
  ).all(userId);
  const enabledByKey = new Map();
  for (const r of rows) {
    if (!modules.isModuleKey(r.module_key)) continue; // skip legacy/unknown
    enabledByKey.set(r.module_key, r.enabled_at);
  }
  const result = [];
  for (const key of modules.REGISTRY_ORDER) {
    if (!enabledByKey.has(key)) continue;
    const entry = modules.getModule(key);
    result.push({ ...entry, enabled_at: enabledByKey.get(key) });
  }
  return result;
}

// `getDefaultEnabledModules` is the new-user provisioning helper:
// returns the default-enabled set in registry order, fully resolved
// (registry entries, no DB lookup needed). Used by the user-seeding
// path in v0.4+ when CLAIM-first provisioning auto-enables modules
// per the registry's DEFAULT_ENABLED list.
function getDefaultEnabledModules() {
  const defs = modules.getDefaultEnabled();
  const out = [];
  for (const key of defs) {
    const entry = modules.getModule(key);
    if (entry) out.push(entry);
  }
  return out;
}

// `getRequiredModules` returns the closure of `requires[]` for a
// given module key — i.e. the set of registered keys that MUST be
// enabled for `key` to be usable. Recursive: if a requirement
// itself has requirements, those are folded in too. Returns the
// keys in registry order, with `key` itself excluded from the
// result. Returns [] if `key` is unknown or has no requirements.
//
// Used by `enableModule`/`disableModule` to compute the cascade set
// — e.g. enabling `chores` needs `lists` (and only `lists`, since
// `lists` has no `requires[]` of its own).
function getRequiredModules(key) {
  if (!modules.isModuleKey(key)) return [];
  const seen = new Set();
  const stack = [key];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue; // cycle guard (none today, defensive)
    seen.add(cur);
    const entry = modules.getModule(cur);
    if (!entry || !Array.isArray(entry.requires)) continue;
    for (const req of entry.requires) {
      if (!modules.isModuleKey(req)) continue; // silently skip unknown refs
      if (!seen.has(req)) stack.push(req);
    }
  }
  seen.delete(key); // caller wants only the dependencies, not the target
  const result = [];
  for (const k of modules.REGISTRY_ORDER) {
    if (seen.has(k)) result.push(k);
  }
  return result;
}

// `getDependentModules` returns the CLOSURE of `requires[]` reverse
// references — i.e. registered keys that depend on `key`, transitively.
// Returns keys in registry order, with `key` itself excluded.
//
// Used by `disableModule` so that disabling `lists` also disables
// `chores` (since `chores.requires = ['lists']`). The reverse lookup
// walks the full registry once.
function getDependentModules(key) {
  if (!modules.isModuleKey(key)) return [];
  const dependents = new Set();
  const stack = [key];
  while (stack.length) {
    const cur = stack.pop();
    for (const k of modules.REGISTRY_ORDER) {
      const entry = modules.getModule(k);
      if (!entry || !Array.isArray(entry.requires)) continue;
      if (!entry.requires.includes(cur)) continue;
      if (k === key) continue; // never include the target itself
      if (dependents.has(k)) continue;
      dependents.add(k);
      stack.push(k);
    }
  }
  const result = [];
  for (const k of modules.REGISTRY_ORDER) {
    if (dependents.has(k)) result.push(k);
  }
  return result;
}

// `enableModule` — enable a single module for
// a user. Idempotent: enabling an already-enabled module is a no-op
// (still returns the current shape so the caller doesn't have to
// branch on prior state).
//
// `withRequirements` controls the cascade behavior:
//   * false (default) — if the target has unmet requirements, throw
//     `Error('requires: ["lists"]')` so the API layer can surface a
//     409 with the dependency list. Caller can retry with
//     `withRequirements: true`.
//   * true            — enable the target AND all unmet requirements
//     in one transaction. Order is resolved depth-first via
//     `getRequiredModules` so a transitive chain like
//     `a → b → c` enables c, b, then a.
//
// Returns `{ enabled: <module>, also_enabled: [<modules>] }` where
// `also_enabled` lists the cascade that was applied (empty when
// no cascade was needed or requested).
function enableModule(db, userId, moduleKey, { withRequirements = false } = {}) {
  if (!modules.isModuleKey(moduleKey)) {
    throw new Error(`unknown module_key: ${moduleKey}`);
  }
  const needed = getRequiredModules(moduleKey); // dependencies
  const tx = db.transaction(() => {
    if (withRequirements) {
      for (const req of needed) {
        db.prepare(`INSERT INTO user_modules (user_id, module_key, enabled_at)
                    VALUES (?, ?, datetime('now'))
                    ON CONFLICT(user_id, module_key) DO UPDATE SET enabled_at = excluded.enabled_at`)
          .run(userId, req);
      }
    } else if (needed.length > 0) {
      // Check whether ALL dependencies are already enabled. If any is
      // missing, refuse the enable and surface the unmet list. We
      // walk `needed` against the current user_modules rows.
      const rows = db.prepare(
        'SELECT module_key, enabled_at FROM user_modules WHERE user_id = ?'
      ).all(userId);
      const enabledNow = new Set(
        rows.filter(r => r.enabled_at !== null).map(r => r.module_key)
      );
      const unmet = needed.filter(k => !enabledNow.has(k));
      if (unmet.length > 0) {
        const err = new Error(`requires: ${JSON.stringify(unmet)}`);
        err.code = 'requires_unmet';
        err.unmet = unmet;
        throw err;
      }
    }
    db.prepare(`INSERT INTO user_modules (user_id, module_key, enabled_at)
                VALUES (?, ?, datetime('now'))
                ON CONFLICT(user_id, module_key) DO UPDATE SET enabled_at = excluded.enabled_at`)
      .run(userId, moduleKey);
  });
  tx();
  return {
    enabled: getUserModules(db, userId)[moduleKey],
    also_enabled: withRequirements ? needed : [],
  };
}

// `disableModule` — disable a single module
// for a user. Idempotent: disabling an already-disabled module is
// a no-op. The data tables that the module writes to (tasks, events,
// posts, etc.) are NOT touched — disabling `chores` must not wipe
// the tasks table.
//
// `withDependents` controls the cascade behavior:
//   * false (default) — if any other enabled module depends on this
//     one (transitively, via `requires[]`), throw
//     `Error('dependents: ["chores"]')` so the API layer can surface
//     a 409 with the dependent list. Caller can retry with
//     `withDependents: true`.
//   * true            — disable the target AND all enabled dependents
//     in one transaction (cascade order is reverse-dependency).
//
// Returns `{ disabled: <module>, also_disabled: [<modules>] }`.
function disableModule(db, userId, moduleKey, { withDependents = false } = {}) {
  if (!modules.isModuleKey(moduleKey)) {
    throw new Error(`unknown module_key: ${moduleKey}`);
  }
  const dependents = getDependentModules(moduleKey); // things that need this key
  const tx = db.transaction(() => {
    if (!withDependents && dependents.length > 0) {
      // Refuse if any dependent is currently enabled.
      const rows = db.prepare(
        'SELECT module_key, enabled_at FROM user_modules WHERE user_id = ?'
      ).all(userId);
      const enabledNow = new Set(
        rows.filter(r => r.enabled_at !== null).map(r => r.module_key)
      );
      const blocking = dependents.filter(k => enabledNow.has(k));
      if (blocking.length > 0) {
        const err = new Error(`dependents: ${JSON.stringify(blocking)}`);
        err.code = 'dependents_active';
        err.dependents = blocking;
        throw err;
      }
    }
    // If cascading, disable dependents first (in registry order, which
    // is reverse-dependency-safe because dependents appear AFTER their
    // requirements in REGISTRY_ORDER — e.g. `chores` is after `lists`).
    if (withDependents) {
      for (const dep of dependents) {
        db.prepare(`INSERT INTO user_modules (user_id, module_key, enabled_at)
                    VALUES (?, ?, NULL)
                    ON CONFLICT(user_id, module_key) DO UPDATE SET enabled_at = NULL`)
          .run(userId, dep);
      }
    }
    db.prepare(`INSERT INTO user_modules (user_id, module_key, enabled_at)
                VALUES (?, ?, NULL)
                ON CONFLICT(user_id, module_key) DO UPDATE SET enabled_at = NULL`)
      .run(userId, moduleKey);
  });
  tx();
  return {
    disabled: getUserModules(db, userId)[moduleKey],
    also_disabled: withDependents ? dependents : [],
  };
}

// `completeFirstRun` — stamp the
// `first_run_completed_at` column with the current UTC timestamp.
// Idempotent: re-calling on an already-completed user is a no-op
// (the original timestamp is preserved). Used by the SPA's
// "I'm done setting up" path. Returns the new
// boolean `first_run` state.
function completeFirstRun(db, userId) {
  const row = db.prepare('SELECT first_run_completed_at FROM users WHERE id = ?').get(userId);
  if (!row) throw new Error(`user not found: ${userId}`);
  if (row.first_run_completed_at === null) {
    db.prepare(`UPDATE users SET first_run_completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(userId);
  }
  return isFirstRun(db, userId);
}

// `isFirstRun` returns true when the user has not yet completed the
// first-run flow. The /api/me response uses this directly.
function isFirstRun(db, userId) {
  const row = db.prepare('SELECT first_run_completed_at FROM users WHERE id = ?').get(userId);
  if (!row) return true;
  return row.first_run_completed_at === null;
}

module.exports = {
  USER_COLORS,
  USER_MODULE_KEYS,
  validateUsername,
  parseSeedMembers,
  nextColor,
  migrate,
  getMe,
  getOrCreateGroupId,
  reconcileGroups,
  provisionOrClaim,
  touchLastSeen,
  validateAssignee,
  isUserModuleKey,
  getUserModules,
  setUserModule,
  getEnabledModules,
  getDefaultEnabledModules,
  getRequiredModules,
  getDependentModules,
  enableModule,
  disableModule,
  completeFirstRun,
  isFirstRun,
};