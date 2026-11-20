// Homestead — The Forum. Porch's old-school forum
// skin: boards (walls), threads (wall_posts), replies (post_comments).
//
// There is deliberately no second content store. A "board" is a wall, a
// "thread" is a wall post, a "reply" is a post comment — so membership,
// opt-out, notifications and live events keep working unchanged. This
// module adds only what the Woodgrain UI needs on top:
//
//   * thread polls (lib/forum-polls.js): a wall post has nowhere to keep
//     options and votes
//   * member karma (lib/forum-karma.js): a score on a person, which
//     per-post reactions can't express
//   * Forum Games (lib/forum-games.js): the Fun Zone board, and reply
//     rules for count-to-1000 threads
//   * additive columns: wall_posts.sticky/views, users.signature /
//     birthday / last_active_at / last_visit_at / now_playing* /
//     forum_mood*
//   * read models: board index, thread list, thread view, who's online,
//     stats + birthdays
//   * derived data (never stored): post counts and ranks
//   * "now playing": a manual, self-set status line. It expires on read
//     after NOW_PLAYING_TTL_HOURS so a forgotten "listening to …" doesn't
//     haunt the postbit for weeks. Plex auto-fill is a deliberate
//     non-feature for now: lib/sync/plex.js syncs libraries, not sessions,
//     and has no Plex-account → Homestead-user mapping (PHA-4420).
//   * mood: one emoji + a short text ("😤 suspicious"), self-set, never
//     expires — it is a profile attribute, not a status (PHA-4422).
//
// Every read goes through walls.assertMember / walls.listForUser, so a
// board a caller can't see doesn't exist for them (404, not 403).

'use strict';

const walls = require('./walls');
const hearthCharacters = require('./hearth-characters');
const polls = require('./forum-polls');
const karma = require('./forum-karma');
const games = require('./forum-games');

const ONLINE_WINDOW_MIN = 15;
// A "visit" ends after this much inactivity; the next request starts a new
// one and the previous visit's end becomes the "new since last visit" cut.
const VISIT_GAP_MIN = 30;
const ACTIVITY_THROTTLE_SEC = 60;
const THREADS_DEFAULT_LIMIT = 25;
const THREADS_MAX_LIMIT = 50;
const SIGNATURE_MAX_LEN = 200;
const TOP_POSTERS_LIMIT = 5;
const NOW_PLAYING_MAX_LEN = 120;
const NOW_PLAYING_TTL_HOURS = 12;
// Verb the UI renders: "is listening to: …". Order is the picker order.
const NOW_PLAYING_KINDS = Object.freeze(['listening', 'watching', 'reading', 'playing']);
const MOOD_MAX_LEN = 40;

// Switchable skins. NULL in users.forum_skin means the default.
const SKINS = Object.freeze(['woodgrain', 'classic', 'clubhouse']);
const DEFAULT_SKIN = 'woodgrain';
const TITLE_FALLBACK_LEN = 80;

// Post-count ladder (threads + replies authored). vBulletin-flavoured on
// purpose — the nostalgia is the feature.
const RANKS = Object.freeze([
  { min: 0, name: 'Newcomer' },
  { min: 5, name: 'Junior Member' },
  { min: 25, name: 'Member' },
  { min: 100, name: 'Senior Member' },
  { min: 300, name: 'Elite Member' },
]);

// Starter boards, seeded once per install. Deliberately few (the owner,
// board shape is still unknown). `household` is the pre-existing
// Porch wall: it keeps its slug and every post, just gains a category.
const SEED_BOARDS = Object.freeze([
  { slug: 'announcements', name: 'Announcements', category: 'Homestead', sort: 10,
    description: 'News from the house — Gazette editions land here.' },
  { slug: 'household', name: 'General Chit-Chat', category: 'Community', sort: 20,
    description: 'Anything and everything.' },
  { slug: 'introductions', name: 'Introduce Yourself', category: 'Community', sort: 30,
    description: 'New here? Say hello.' },
]);

let _db = null;

function httpError(status, code) {
  const err = new Error(code);
  err.status = status;
  err.code = code;
  return err;
}

function migrate(db) {
  _db = db;
  // walls.migrate owns wall_posts.title and walls.category/sort (createPost
  // needs them even when forum.js isn't loaded). Run it defensively so this
  // module can be migrated standalone in narrow tests.
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const addCol = (table, name, ddl) => {
    if (!cols(table).includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  addCol('wall_posts', 'sticky', 'sticky INTEGER NOT NULL DEFAULT 0');
  addCol('wall_posts', 'views', 'views INTEGER NOT NULL DEFAULT 0');
  addCol('users', 'signature', 'signature TEXT');
  addCol('users', 'birthday', 'birthday TEXT'); // 'MM-DD', year deliberately not stored
  addCol('users', 'last_active_at', 'last_active_at TEXT');
  addCol('users', 'last_visit_at', 'last_visit_at TEXT');
  addCol('users', 'forum_skin', 'forum_skin TEXT'); // NULL = DEFAULT_SKIN
  addCol('users', 'now_playing', 'now_playing TEXT');
  addCol('users', 'now_playing_kind', 'now_playing_kind TEXT');
  addCol('users', 'now_playing_at', 'now_playing_at TEXT'); // when it was set; drives expiry
  addCol('users', 'forum_mood', 'forum_mood TEXT');             // short text, <= MOOD_MAX_LEN
  addCol('users', 'forum_mood_emoji', 'forum_mood_emoji TEXT'); // exactly one emoji grapheme
  db.exec('CREATE INDEX IF NOT EXISTS idx_users_last_active ON users(last_active_at)');
  polls.migrate(db);
  karma.migrate(db);
  games.migrate(db);
}

// seed(db): first forum boot only. Gated on "no wall has a category yet"
// rather than per-slug so an admin who later deletes or renames a starter
// board doesn't see it resurrected on the next restart.
function seed(db) {
  const already = db.prepare('SELECT 1 FROM walls WHERE category IS NOT NULL LIMIT 1').get();
  if (already) return;
  const crypto = require('crypto');
  const tx = db.transaction(() => {
    for (const b of SEED_BOARDS) {
      const existing = db.prepare('SELECT id, name FROM walls WHERE slug = ?').get(b.slug);
      if (existing) {
        // Only the legacy seed name is rewritten; anything custom is kept.
        const name = existing.name === 'Household Porch' ? b.name : existing.name;
        db.prepare('UPDATE walls SET category = ?, sort = ?, name = ? WHERE id = ?').run(b.category, b.sort, name, existing.id);
      } else {
        db.prepare(`INSERT INTO walls (id, slug, name, visibility, group_name, category, sort)
                    VALUES (?, ?, ?, 'group', 'household', ?, ?)`).run(crypto.randomUUID(), b.slug, b.name, b.category, b.sort);
      }
    }
  });
  tx();
}

// ---- activity / visits ----

// touchActivity(userId): stamp "this user is here now" and roll the visit
// window. Throttled in SQL so a chatty page doesn't write on every request.
// SQLite evaluates every SET expression against the pre-update row, so
// last_visit_at sees the OLD last_active_at — that is the point.
function touchActivity(userId) {
  _db.prepare(`
    UPDATE users SET
      last_visit_at = CASE
        WHEN last_active_at IS NULL THEN last_visit_at
        WHEN last_active_at < datetime('now', '-${VISIT_GAP_MIN} minutes') THEN last_active_at
        ELSE last_visit_at END,
      last_active_at = datetime('now')
    WHERE id = ? AND (last_active_at IS NULL OR last_active_at < datetime('now', '-${ACTIVITY_THROTTLE_SEC} seconds'))
  `).run(userId);
}

function lastVisitFor(userId) {
  const r = _db.prepare('SELECT last_visit_at FROM users WHERE id = ?').get(userId);
  return (r && r.last_visit_at) || null;
}

// ---- derived identity: post counts, ranks ----

function postCountFor(userId) {
  const t = _db.prepare('SELECT COUNT(*) c FROM wall_posts WHERE author_user_id = ?').get(userId).c;
  const r = _db.prepare('SELECT COUNT(*) c FROM post_comments WHERE author_user_id = ?').get(userId).c;
  return t + r;
}

function rankFor(userRow, postCount) {
  if (hearthCharacters.isBuiltinAgentUserId(_db, userRow.id)) return 'Moderator · House Agent';
  if (walls.isAgentUserId(userRow.id)) return 'House Agent';
  if (userRow.is_admin) return 'Administrator';
  let name = RANKS[0].name;
  for (const r of RANKS) if (postCount >= r.min) name = r.name;
  return name;
}

// nowPlayingFor(row): the live status, or null once it has expired. The
// stored row is left alone — expiry is a read-side rule, so changing the
// TTL never needs a migration.
const NOW_PLAYING_LIVE_SQL = `now_playing_at >= datetime('now', '-${NOW_PLAYING_TTL_HOURS} hours')`;
function nowPlayingFor(row) {
  if (!row || !row.now_playing || !row.np_live) return null;
  return { kind: row.now_playing_kind || 'listening', text: row.now_playing, setAt: row.now_playing_at };
}
const NOW_PLAYING_COLS = `now_playing, now_playing_kind, now_playing_at, (${NOW_PLAYING_LIVE_SQL}) AS np_live`;

// moodFor(row): { emoji, text } or null. Either half may be null.
function moodFor(row) {
  if (!row || !(row.forum_mood || row.forum_mood_emoji)) return null;
  return { emoji: row.forum_mood_emoji || null, text: row.forum_mood || null };
}

// One user-perceived character that is an emoji: covers ZWJ sequences
// (woman technologist), flags, keycaps and skin tones, rejects letters and markup.
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
function isSingleEmoji(s) {
  if ([...segmenter.segment(s)].length !== 1) return false;
  if (/^[#*0-9]\u{FE0F}?\u{20E3}$/u.test(s)) return true; // keycap sequences (digit/#/* + U+20E3)
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(s) && !/[\p{L}\p{N}<>&"']/u.test(s);
}

// viewerId (optional): adds the viewer's own karma vote and canVote.
function memberView(userId, viewerId) {
  const u = _db.prepare(`SELECT id, username, display, color, is_admin, signature, birthday, forum_skin, created_at,
                                forum_mood, forum_mood_emoji, ${NOW_PLAYING_COLS}
                         FROM users WHERE id = ?`).get(userId);
  if (!u) return null;
  const postCount = postCountFor(u.id);
  return {
    username: u.username,
    display: u.display,
    color: u.color,
    isAgent: walls.isAgentUserId(u.id),
    rank: rankFor(u, postCount),
    postCount,
    signature: u.signature || null,
    nowPlaying: nowPlayingFor(u),
    mood: moodFor(u),
    birthday: u.birthday || null,
    forumSkin: u.forum_skin || DEFAULT_SKIN,
    joinedAt: u.created_at || null,
    karma: karma.forMember(u.id, viewerId),
  };
}

function skinFor(userId) {
  const r = _db.prepare('SELECT forum_skin FROM users WHERE id = ?').get(userId);
  return (r && r.forum_skin) || DEFAULT_SKIN;
}

// ---- titles ----

function threadTitle(row) {
  if (row.title) return row.title;
  const firstLine = String(row.text_body || '').split('\n').map((l) => l.trim()).find(Boolean);
  if (firstLine) return firstLine.length > TITLE_FALLBACK_LEN ? firstLine.slice(0, TITLE_FALLBACK_LEN - 1) + '…' : firstLine;
  if (row.link_title) return row.link_title;
  if (row.link_url) return row.link_url;
  return `[${row.kind}]`;
}

// ---- board index ----

function visibleWallRows(userId) {
  const slugs = new Set(walls.listForUser(userId).map((w) => w.slug));
  return _db.prepare('SELECT * FROM walls ORDER BY sort ASC, name ASC').all().filter((w) => slugs.has(w.slug));
}

function lastPostFor(wallId) {
  const t = _db.prepare(`SELECT id, title, text_body, link_title, link_url, kind, author_user_id, created_at
                         FROM wall_posts WHERE wall_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(wallId);
  const c = _db.prepare(`SELECT c.created_at, c.author_user_id, p.id AS post_id, p.title, p.text_body, p.link_title, p.link_url, p.kind
                         FROM post_comments c JOIN wall_posts p ON p.id = c.post_id
                         WHERE p.wall_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT 1`).get(wallId);
  if (!t && !c) return null;
  // >= : timestamps are second-resolution, and a reply can't precede its thread.
  const useReply = c && (!t || c.created_at >= t.created_at);
  const src = useReply ? c : t;
  const author = walls.userView(src.author_user_id);
  return {
    threadId: useReply ? c.post_id : t.id,
    title: threadTitle(src),
    author: author && { username: author.username, display: author.display },
    at: src.created_at,
    isReply: !!useReply,
  };
}

function boardCounts(wallId, since) {
  const threads = _db.prepare('SELECT COUNT(*) c FROM wall_posts WHERE wall_id = ?').get(wallId).c;
  const replies = _db.prepare(`SELECT COUNT(*) c FROM post_comments c JOIN wall_posts p ON p.id = c.post_id
                               WHERE p.wall_id = ?`).get(wallId).c;
  let fresh = 0;
  if (since) {
    fresh = _db.prepare('SELECT COUNT(*) c FROM wall_posts WHERE wall_id = ? AND created_at > ?').get(wallId, since).c
      + _db.prepare(`SELECT COUNT(*) c FROM post_comments c JOIN wall_posts p ON p.id = c.post_id
                     WHERE p.wall_id = ? AND c.created_at > ?`).get(wallId, since).c;
  }
  return { threads, posts: threads + replies, newSinceVisit: fresh };
}

function boardIndex(userId) {
  const since = lastVisitFor(userId);
  const categories = [];
  const byName = new Map();
  for (const w of visibleWallRows(userId)) {
    const cat = w.category || 'Boards';
    if (!byName.has(cat)) { const c = { name: cat, boards: [] }; byName.set(cat, c); categories.push(c); }
    const counts = boardCounts(w.id, since);
    const seeded = SEED_BOARDS.find((b) => b.slug === w.slug) || (w.slug === games.FUN_ZONE_BOARD.slug ? games.FUN_ZONE_BOARD : null);
    byName.get(cat).boards.push({
      slug: w.slug,
      name: w.name,
      description: (seeded && seeded.description) || null,
      threadCount: counts.threads,
      postCount: counts.posts,
      newSinceVisit: counts.newSinceVisit,
      lastPost: lastPostFor(w.id),
    });
  }
  return { lastVisitAt: since, categories };
}

// ---- thread list ----

function threadList(slug, userId, { page, limit } = {}) {
  const { wall } = walls.assertMember(slug, userId);
  const cap = Math.min(Math.max(parseInt(limit, 10) || THREADS_DEFAULT_LIMIT, 1), THREADS_MAX_LIMIT);
  const pageNo = Math.max(parseInt(page, 10) || 1, 1);
  const since = lastVisitFor(userId);

  const rows = _db.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM post_comments c WHERE c.post_id = p.id) AS reply_count,
      COALESCE((SELECT MAX(c.created_at) FROM post_comments c WHERE c.post_id = p.id), p.created_at) AS last_activity_at
    FROM wall_posts p
    WHERE p.wall_id = ?
    ORDER BY p.sticky DESC, last_activity_at DESC, p.rowid DESC
    LIMIT ? OFFSET ?
  `).all(wall.id, cap, (pageNo - 1) * cap);

  const withPoll = polls.threadIdsWithPolls(rows.map((r) => r.id));
  const threads = rows
    .filter((r) => !walls.hiddenByWallOptOut(wall.id, r.author_user_id))
    .map((r) => {
      const lastReply = r.reply_count
        ? _db.prepare('SELECT author_user_id, created_at FROM post_comments WHERE post_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(r.id)
        : null;
      const lastBy = walls.userView(lastReply ? lastReply.author_user_id : r.author_user_id);
      const author = walls.userView(r.author_user_id);
      return {
        id: r.id,
        title: threadTitle(r),
        sticky: !!r.sticky,
        hasPoll: withPoll.has(r.id),
        game: r.forum_game || null,
        author: author && { username: author.username, display: author.display, isAgent: author.isAgent },
        createdAt: r.created_at,
        replies: r.reply_count,
        views: r.views,
        lastPost: { at: r.last_activity_at, by: lastBy && { username: lastBy.username, display: lastBy.display } },
        isNew: !!since && r.last_activity_at > since,
      };
    });
  const total = _db.prepare('SELECT COUNT(*) c FROM wall_posts WHERE wall_id = ?').get(wall.id).c;
  return {
    board: { slug: wall.slug, name: wall.name, category: wall.category || null },
    page: pageNo, limit: cap, total, threads,
  };
}

// ---- thread view ----

function threadView(postId, userId) {
  const post = _db.prepare('SELECT * FROM wall_posts WHERE id = ?').get(postId);
  if (!post) throw httpError(404, 'not_found');
  const wall = _db.prepare('SELECT * FROM walls WHERE id = ?').get(post.wall_id);
  if (!wall) throw httpError(404, 'not_found');
  walls.assertMember(wall.slug, userId); // 404 for non-members, same as a missing thread
  if (walls.hiddenByWallOptOut(wall.id, post.author_user_id)) throw httpError(404, 'not_found');

  // Views count other people reading; an author refreshing their own
  // thread shouldn't inflate it.
  if (post.author_user_id !== userId) {
    _db.prepare('UPDATE wall_posts SET views = views + 1 WHERE id = ?').run(post.id);
    post.views += 1;
  }

  const view = walls.postView(post, userId);
  const replies = walls.listComments(wall.slug, post.id, userId).map((c) => ({
    ...c,
    member: c.author ? memberViewByUsername(c.author.username, userId) : null,
  }));
  return {
    board: { slug: wall.slug, name: wall.name, category: wall.category || null },
    thread: {
      ...view,
      title: threadTitle(post),
      sticky: !!post.sticky,
      views: post.views,
      member: memberView(post.author_user_id, userId),
    },
    poll: polls.forThread(post.id, userId),
    game: games.forThread(post),
    replies,
  };
}

function memberViewByUsername(username, viewerId) {
  const u = _db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  return u ? memberView(u.id, viewerId) : null;
}

function setSticky(postId, sticky) {
  const info = _db.prepare('UPDATE wall_posts SET sticky = ? WHERE id = ?').run(sticky ? 1 : 0, postId);
  if (!info.changes) throw httpError(404, 'not_found');
  return { ok: true, sticky: !!sticky };
}

// ---- who's online / stats / birthdays ----

function whosOnline() {
  const rows = _db.prepare(`
    SELECT id, username, display, color, is_admin, last_active_at, ${NOW_PLAYING_COLS} FROM users
    WHERE last_active_at >= datetime('now', '-${ONLINE_WINDOW_MIN} minutes')
    ORDER BY display COLLATE NOCASE ASC
  `).all();
  // Built-in Hearth has no session; never report him as "online".
  const members = rows
    .filter((u) => !hearthCharacters.isBuiltinAgentUserId(_db, u.id))
    .map((u) => ({
      username: u.username, display: u.display, color: u.color,
      rank: rankFor(u, postCountFor(u.id)), lastActiveAt: u.last_active_at,
      nowPlaying: nowPlayingFor(u),
    }));
  return { windowMinutes: ONLINE_WINDOW_MIN, count: members.length, members };
}

function birthdaysToday(now = new Date()) {
  const md = `${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
  return _db.prepare('SELECT username, display FROM users WHERE birthday = ? ORDER BY display COLLATE NOCASE').all(md);
}

function stats(userId) {
  const visible = visibleWallRows(userId);
  let threads = 0; let posts = 0;
  for (const w of visible) { const c = boardCounts(w.id, null); threads += c.threads; posts += c.posts; }
  const newest = _db.prepare('SELECT username, display FROM users ORDER BY id DESC LIMIT 1').get() || null;
  // Hit counter: every thread view on boards the caller can see.
  let views = 0;
  for (const w of visible) views += _db.prepare('SELECT COALESCE(SUM(views), 0) v FROM wall_posts WHERE wall_id = ?').get(w.id).v;
  return {
    threads, posts, views,
    members: _db.prepare('SELECT COUNT(*) c FROM users').get().c,
    newestMember: newest,
    online: whosOnline().count,
    birthdaysToday: birthdaysToday(),
    topPosters: topPosters(),
  };
}

// Derived post counts (threads + replies), highest first. Built-in Hearth
// counts like anyone else: the leaderboard is part of the joke.
function topPosters(limit = TOP_POSTERS_LIMIT) {
  return _db.prepare(`
    SELECT u.id, u.username, u.display, COUNT(*) AS postCount FROM (
      SELECT author_user_id AS uid FROM wall_posts
      UNION ALL SELECT author_user_id FROM post_comments
    ) a JOIN users u ON u.id = a.uid
    GROUP BY u.id ORDER BY postCount DESC, u.display COLLATE NOCASE ASC LIMIT ?
  `).all(limit).map((r) => ({
    username: r.username, display: r.display, postCount: r.postCount,
    isAgent: hearthCharacters.isBuiltinAgentUserId(_db, r.id) || walls.isAgentUserId(r.id),
  }));
}

// ---- profile fields ----

function updateProfile(userId, body) {
  const b = body || {};
  const sets = []; const args = [];
  if ('signature' in b) {
    if (b.signature !== null && typeof b.signature !== 'string') throw httpError(400, 'invalid_signature');
    const sig = b.signature === null ? null : b.signature.trim();
    if (sig && sig.length > SIGNATURE_MAX_LEN) throw httpError(400, 'signature_too_long');
    sets.push('signature = ?'); args.push(sig || null);
  }
  if ('birthday' in b) {
    if (b.birthday !== null && !(typeof b.birthday === 'string' && /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(b.birthday))) {
      throw httpError(400, 'invalid_birthday');
    }
    sets.push('birthday = ?'); args.push(b.birthday);
  }
  if ('forum_skin' in b) {
    if (!SKINS.includes(b.forum_skin)) throw httpError(400, 'invalid_forum_skin');
    sets.push('forum_skin = ?'); args.push(b.forum_skin);
  }
  // now_playing: { kind, text } sets it (and restarts the expiry clock);
  // null or empty text clears it.
  if ('now_playing' in b) {
    const np = b.now_playing;
    if (np !== null && (typeof np !== 'object' || Array.isArray(np) || (np.text != null && typeof np.text !== 'string'))) {
      throw httpError(400, 'invalid_now_playing');
    }
    const text = np && np.text ? np.text.replace(/\s+/g, ' ').trim() : '';
    if (text) {
      if (text.length > NOW_PLAYING_MAX_LEN) throw httpError(400, 'now_playing_too_long');
      const kind = np.kind == null ? 'listening' : np.kind;
      if (!NOW_PLAYING_KINDS.includes(kind)) throw httpError(400, 'invalid_now_playing_kind');
      sets.push("now_playing = ?, now_playing_kind = ?, now_playing_at = datetime('now')"); args.push(text, kind);
    } else {
      sets.push('now_playing = NULL, now_playing_kind = NULL, now_playing_at = NULL');
    }
  }
  // mood: { emoji, text } sets both halves; null, or both blank, clears.
  if ('mood' in b) {
    const m = b.mood;
    if (m !== null && (typeof m !== 'object' || Array.isArray(m) ||
        (m.text != null && typeof m.text !== 'string') || (m.emoji != null && typeof m.emoji !== 'string'))) {
      throw httpError(400, 'invalid_mood');
    }
    const text = m && m.text ? m.text.replace(/\s+/g, ' ').trim() : '';
    const emoji = m && m.emoji ? m.emoji.trim() : '';
    if (text.length > MOOD_MAX_LEN) throw httpError(400, 'mood_too_long');
    if (emoji && !isSingleEmoji(emoji)) throw httpError(400, 'invalid_mood_emoji');
    sets.push('forum_mood = ?, forum_mood_emoji = ?'); args.push(text || null, emoji || null);
  }
  if (!sets.length) throw httpError(400, 'nothing_to_update');
  _db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...args, userId);
  return memberView(userId);
}

module.exports = {
  RANKS,
  SEED_BOARDS,
  ONLINE_WINDOW_MIN,
  SIGNATURE_MAX_LEN,
  NOW_PLAYING_MAX_LEN,
  NOW_PLAYING_TTL_HOURS,
  NOW_PLAYING_KINDS,
  MOOD_MAX_LEN,
  SKINS,
  DEFAULT_SKIN,
  migrate,
  seed,
  touchActivity,
  lastVisitFor,
  boardIndex,
  threadList,
  threadView,
  setSticky,
  whosOnline,
  stats,
  birthdaysToday,
  updateProfile,
  memberView,
  skinFor,
  topPosters,
  threadTitle,
};
