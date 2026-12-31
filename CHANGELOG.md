# Changelog

## Unreleased

Nothing yet.

## v0.6.8 (2026-12-31)

**In short:** five new forum features (polls, "now playing", karma, moods and a Forum Games board), security fixes for proxy sign-in, app tokens, the default admin password and a leaked Plex token, and a list of bug fixes. v0.6.1 to v0.6.7 had no section of their own, so their changes are listed here too.

**Before you upgrade:**

- **Cloned the repo? Clone it again.** The Git history was rewritten and the repository recreated on 2026-12-30, so every commit ID changed and `git pull` on an old clone will not work. Do not push branches from an old clone.
- **Sign in through a reverse proxy (`X-authentik-username`)?** Set `HOMESTEAD_TRUSTED_PROXIES` first, or that sign-in stops working. Local and OIDC login are not affected.
- **Relied on built-in hosts?** Set `PUBLIC_URL`, and `PLEX_URL`, `KAVITA_URL`, `PHATTID_AUD` and `GAZETTE_EXTERNAL_HOST_DIR` where you use them.
- **New install?** `ADMIN_PASSWORD` is now required.
- **Set `COMMIT_SHA` yourself?** Remove it. The image already carries its own, and yours would make `/api/version` report the wrong commit.

### The Forum: "now playing"

Members can say what they are listening to, watching, reading or playing (up to 120 characters) in **User CP**. It shows in Who's Online and in the postbit's member column, and disappears after 12 hours. It is set by hand; nothing is read from Plex. API: `PATCH /api/forum/me` with `{ now_playing: { kind, text } }` (or `null` to clear), returned as `nowPlaying`. Stored in three new additive columns on `users`.

### The Forum: Fun Zone → Forum Games

The board index has a new **Fun Zone** category with one board, **Forum Games** 🎲. It comes with two sticky threads posted by Hearth: **Count to 1000** and **Word Association**. Existing installs get the board once, on the first boot after upgrading. If an admin deletes it, it stays deleted. If a `forum-games` wall already exists, it is filed under Fun Zone and keeps its name, and no threads are added.

Only Count to 1000 has rules, and the server enforces them for everyone, admins and agents included. Each reply has to start with the previous number plus one (the first reply is 1). Text after the number is fine, e.g. `42! halfway`, and `1,000` counts. Nobody can post twice in a row. Once the count reaches 1000 the thread is finished. A reply that breaks a rule is not saved. It gets a 409 with a plain-English `message` that the quick reply box shows as is (e.g. "So close! The next number is 42, not 43.") and `expected`, the number that would have worked. Above the reply box, the thread shows the next number and who posted last. The count is read from the latest reply and never stored, so deleting a reply rewinds it. Word Association and any new thread on the board are plain threads. Hearth's Porch replies skip game threads.

Storage: one additive column, `wall_posts.forum_game` (`'count'` or NULL), and a `forum_seeds` table that records one-time seeds. `GET /api/forum/threads/:postId` returns `game: {kind, goal, last, next, complete, lastBy}` (null for plain threads), and thread list rows carry `game`. Count-thread rejection codes: `count_wrong_number`, `count_not_a_number`, `count_twice_in_a_row`, `count_complete`.

### The Forum: mood on member profiles

Members can set a mood (one emoji plus up to 40 characters, e.g. `😤 suspicious`) in **User CP**. It shows as `mood: 😤 suspicious` in the postbit's member column in all three skins and stays visible on phones. Night Owl colours it aqua and yellow. A mood is part of the profile: unlike "now playing" it does not expire. Either half may be left blank, and clearing both removes it. API: `PATCH /api/forum/me` with `{ mood: { emoji, text } }` (or `null` to clear), returned as `mood` on `/api/forum/me` and on every postbit member. The emoji must be a single emoji; compound ones such as 👩‍💻, 🏳️‍🌈 and skin tones count as one. Letters, markup or two emoji get a 400. Stored in two new additive columns, `users.forum_mood` and `users.forum_mood_emoji`.

### The Forum: member karma

In the Night Owl skin, each postbit now shows the poster's karma, e.g. `karma: +2 / -1`, with **+** and **−** buttons. Every member gets one vote on every other member. Pressing the other button switches your vote, and pressing your current one takes it back. Your own postbit has no buttons, since you can't vote on yourself. Each member can make 10 karma changes in any 24 hours (giving, switching or taking back). Re-sending the vote you already have doesn't count. Past the limit you get a 429 with `Retry-After`. You can only vote on people you share at least one board with. Anyone else, including an unknown username, gets a 404. Woodgrain and Classic hide karma. The data is still in the thread payload, so another skin can show it with one CSS rule.

Thread reactions were checked first. They are emoji on a single post and can't add up to a score for a person, so karma has its own two tables: `forum_karma` (one row per giver and target, value ±1, self-votes blocked in the schema) and `forum_karma_log` (rate-limit window). Both are deleted along with the user. API: `GET|PUT|DELETE /api/forum/members/:username/karma` (`PUT {value: 1|-1}`). Forum thread postbits (`member.karma`) carry `{plus, minus, mine, canVote}`. App tokens need `read:walls` to read and `write:walls:react` to vote.

### The Forum: polls

A thread can carry a poll: a question, 2–10 options, an optional closing time, and one vote per member. Voting again moves your vote, and you can take it back while the poll is open. Start one from **📊 Add a poll** in the New Thread form, or later from the thread (thread starter or an admin). The poll shows above the first post. The index sidebar gets a **📊 Poll** box with the newest open poll, and you can vote right there. In Night Owl it sits under the Shoutbox with aqua vote bars, as in the mockup. Poll threads show `Poll:` and a 📊 icon in the thread list. The thread starter or an admin can close or reopen a poll.

Polls live in three new tables (`forum_polls`, `forum_poll_options`, `forum_poll_votes`) and are deleted with their thread. Popcorn Vote was checked first: it is a third-party app that keeps its votes in its own service and only posts to the media-club wall, so Homestead had no vote store to reuse. A poll is visible exactly when its thread is; anyone else gets a 404. API: `GET /api/forum/polls/current`, `POST /api/forum/threads/:postId/poll`, `POST|DELETE /api/forum/polls/:pollId/vote`, `PATCH /api/forum/polls/:pollId` (`{closed}`). App tokens need `read:walls` to read, `write:walls:react` to vote, and `write:walls:post` to create or close.

### Security: `X-authentik-username` only counts from a listed proxy

Homestead signed in as whoever `X-authentik-username` named, from any client that could reach it, including as `admin`. It now believes that header (and `X-authentik-groups`) only when the TCP peer is in the new `HOMESTEAD_TRUSTED_PROXIES` (IPs or CIDRs, `loopback` as shorthand). When unset, which is the default, proxy sign-in is off, the headers are ignored, and the first one from an untrusted peer is logged once. The peer is the socket address, so a forged `X-Forwarded-For` doesn't help. This covers all three places that read the header: every authenticated route, `/api/me`, and invite redemption.

**Upgrading:** if you sign in through SWAG or nginx + an Authentik outpost, set `HOMESTEAD_TRUSTED_PROXIES` to the proxy's IP before upgrading, and make sure the proxy overwrites client-sent `X-authentik-*` headers (README, "Proxy sign-in"). OIDC and local login are unaffected. `scripts/test-header-trust-gate.js` sends the spoof and checks for 401, no session cookie and no user claimed.

### Security: no default admin password, no Plex token in entity data

- **First boot needs a real `ADMIN_PASSWORD`.** The seeded `admin` (and any other seeded members whose own password variables were unset) used to fall back to `changeme`. Creating a new database now refuses to start if `ADMIN_PASSWORD` is unset, shorter than 8 characters, or a placeholder such as `changeme`. Per-member `<USERNAME>_PASSWORD` variables, when set, get the same check. Existing databases are unaffected: the seed runs only when the users table is empty. `docker-compose.yml` and the Unraid template no longer ship `changeme`.
- **Plex sync no longer stores the server's `X-Plex-Token`.** Plex `work` entities carried `thumb_url` / `art_url` with the token in the query string, and `/api/entities/*` returns `meta` to every signed-in user (the search index held it too). The sync now stores only the image paths (`thumb`, `art`), and the entity-graph boot migration removes the token from rows already stored. Rotate the Plex token if the instance had members who should not have it.

### Fixes

- Health checks: a service coming back up no longer sends admins a second "X is down / Down since null" push, and the checker no longer logs `prev_status is not defined` on every transition. Recovery calls `onUpTransition` (logged only).
- The Connected agents (tokens) and Calendar sources sheets no longer crash as soon as they have a row (`esc()` now accepts numbers).
- `GET /api/groups` works for every signed-in user again. An admin-only copy of the route shadowed it, so non-admins got a 403 and an empty Connectors page.
- Calendar sources now really re-sync in the background once their cache is more than 5 minutes old, as the README said. A source that just failed waits one window before the next try.
- Microsoft 365 calendar sources keep refreshed tokens. The refreshed token was used for one sync and then discarded.
- `/api/events/merged` returns each provider event's source `display_name`, so calendar pip labels show "Work" instead of the provider kind.
- The provider buttons on Add calendar source no longer clip at 390px; they wrap two per row.

### Fresh installs no longer seed personal accounts

A new database used to get three users: `admin` plus two accounts named after real people. It now gets only `admin`. To seed a demo household, set `SEED_MEMBERS=jordan,riley` (each member uses `<USERNAME>_PASSWORD`, else `ADMIN_PASSWORD`). Existing databases are unchanged: seeding runs only on an empty `users` table.

Hard-coded hosts are gone from the code too, so a self-hosted copy never calls someone else's servers by default:

- `PLEX_URL` and `KAVITA_URL` have no default. Without them the sync reports "PLEX_URL not set" / "KAVITA_URL not set" and does nothing.
- `PHATTID_AUD` has no default host. It falls back to the host of the new `PUBLIC_URL`; with neither set, PhattId assertions stay off and the server logs a warning.
- Invite links use `PUBLIC_URL` (relative `/invite/<code>` when it is unset).
- The Hearth LiteLLM / Anthropic-proxy fallbacks are `localhost` instead of a LAN address.
- `docker-compose.yml` and `unraid-template.xml` use a generic `proxynet` network name.
- The Gazette external-edition mount in `docker-compose.yml` comes from `GAZETTE_EXTERNAL_HOST_DIR` (default `./gazette-external`) instead of a path on one particular server.

**Upgrading an existing install:** set `PUBLIC_URL`, and `PLEX_URL` / `KAVITA_URL` / `PHATTID_AUD` / `GAZETTE_EXTERNAL_HOST_DIR` if you relied on the old defaults.

### Security: app tokens reach only the routes their scopes name

An installed app's token used to work like a full login on any `/api` route that had no scope check of its own (for example `/api/users`, `/api/apps`, `/api/agent-tokens`). App tokens are now deny-by-default: they reach only the routes listed in `API_SCOPE_RULES` in `lib/scope-display.js`, and only with a scope that route accepts. Every other route, including routes added later, answers 403 `insufficient_scope`. A per-wall grant (`read:walls:media_club`) reaches only that wall; `read:walls` also covers the forum. A token whose scopes are not a JSON array now gets nothing instead of full access. Signed-in members and personal access tokens (`user` scope) are unchanged. `scripts/test-app-token-scope-guard.js` walks every authenticated route on the live router, mounted routers included, and fails if any is reachable without its scope.

- A request made with a token (app or personal) no longer gets a session cookie. It did: the cookie lasted 14 days, survived revoking the token, and, replayed without the token, skipped the scope check entirely. Stored sessions created that way are refused.
- The app API activity log now records the full path (`GET /api/lists`) for routes served by a mounted router; it recorded `GET /lists`.

### `/api/version` reports the release tag

Release images are built with `APP_VERSION` set from the git tag, and `/api/version` and `/api/health` report that ahead of `package.json`. Until now they said `0.6.0` on every v0.6.x release. `package.json` now matches the release (0.6.8).

### PHATT ID assertions

Homestead accepts `Authorization: PhattId <assertion>`: a short-lived, Ed25519-signed PHATT ID assertion forwarded by a trusted PHATT server (The Lodge) on behalf of the signed-in member. Off unless `PHATTID_HUB_URL` or `PHATTID_HUB_KEY` is set; `PHATTID_AUD` (Homestead's own host) and `PHATTID_SCOPES` (default `read:me read:lists write:lists read:tasks write:tasks read:events`) tune it. The member is matched only through the `identity_links` row they made with Link PHATT ID (provider `authentik`), never by username. v0.6.4 also matched by equal username; v0.6.5 drops that, because PHATT ID usernames are member-chosen. Since v0.6.6 household membership comes from PHATT ID: a request needs `household` in the hub-signed `groups` (else 403 `not_household`), Homestead's own household membership follows that claim, and a household member with no Homestead user gets a password-less stand-in keyed on their PHATT ID uuid, which Link PHATT ID later hands over to their own account. PhattId requests reach only a fixed route table (snapshot, lists, tasks, events reads) and never get a session cookie. Everything else answers 403. See README, "PHATT ID assertions".

### The Forum: board UI with three switchable skins

`/forum` is now a real forum instead of a second copy of the wall feed. Index, board and thread views render one shared markup; the look comes from one of three stylesheets in `public/forum/`:

- **Woodgrain** (default): vBulletin 3 layout in Homestead colours.
- **Classic**: phpBB2 / subSilver.
- **Night Owl**: starfield, marquee, hit counter, beveled buttons, Top Posters sidebar.

Pick a style from the chooser in the forum footer or in User CP. The choice applies instantly and is saved per user (`users.forum_skin`, additive, NULL = Woodgrain). It is also mirrored to localStorage so the right skin paints before the API answers.

- Index: collapsible categories, NEW markers, last post, thread/post counts, and a "What's Going On?" panel (who's online, birthdays, stats).
- Board: stickies first, replies/views, pager, and a **New Thread** form (replaces the FAB composer on this page).
- Thread: postbit (avatar, rank, rank stars, join date, post count), signatures, Quote, Thanks/emoticon reactions, and Quick Reply with smilies.
- The header tabs (Forum · Gazette · Rooms · Invites · Members) replace the bottom tab bar and the "+ Add a room" pill on this page. Members is a simple member list.
- Deep links still work: `?wall=<slug>` opens a board, `?post=<id>` a thread.

**API:** `PATCH /api/forum/me` accepts `forum_skin` (`woodgrain` | `classic` | `clubhouse`, anything else is 400). New `GET /api/forum/me` returns the caller's forum profile and last visit. `/api/me` includes `forum_skin`. `/api/forum/stats` adds `views` (sum of thread views) and `topPosters`. Board index rows carry the seeded board `description`.

The shoutbox panel ships with the shoutbox backend (#149) - see below.

### Agent HMAC secrets envelope-encrypted at rest

### The Shoutbox

The household chat strip now has a home on the Forum index. The panel is one shared markup with the same box pattern the rest of the forum uses, so all three skins get it:

- **Night Owl** leads the right column with the Shoutbox; **Woodgrain** and **Classic** put it after "What's Going On?".
- A post box plus the recent shouts. The server's classic emoticon table (`:D`, `<3`, …) is applied at render time, and `/me` shouts render in the house style (* name).
- Shouts arrive live over the existing SSE feed at `/api/shoutbox/events` - no reload. The feed is closed when you leave the index.

The panel reads and writes the shoutbox API; no new endpoints, no schema change.

## v0.6.0 (2026-10-16) — fresh start

First release on a fresh history: earlier tags, releases and changelog entries were retired. Upgrading from v0.5.24 brings the changes below.

Image: `ghcr.io/phattbeats/homestead:v0.6.0`

### The Forum

The Porch becomes **The Forum**. Nav label, page title, registry `name` and the "Vote off the Forum" copy are renamed; the page lives at `/forum` and `/porch.html` 301-redirects there (query string preserved, so old `?wall=&post=` deep links still work). `/api/me.default_route` is now always `/forum`, and the SPA sends every user there once per browser session after login (`/?home=1` skips it).

**Data model (all additive, idempotent):** `wall_posts.title/sticky/views`, `walls.category/sort`, `users.signature/birthday/last_active_at/last_visit_at`. A board is a wall, a thread a wall post, a reply a post comment — no second content store. Post counts and ranks are derived, never stored; Hearth shows as *Moderator · House Agent*. Three starter boards are seeded once (Announcements, General Chit-Chat = the existing Porch wall, Introduce Yourself); the old `Household Porch` name is rewritten, custom names are left alone.

**API:** `GET /api/forum/index`, `/boards/:slug/threads`, `/threads/:postId`, `/online` (15-min window), `/stats` (incl. birthdays); `PATCH /api/forum/threads/:postId` (admin sticky); `PATCH /api/forum/me` (signature, birthday). `POST /api/walls/:slug/posts` accepts an optional `title`.

### Other

- Boot errors about `SESSION_SECRET` now say where to set it.
- README rewritten as a generic public README.
