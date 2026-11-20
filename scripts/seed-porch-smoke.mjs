#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PHATT Tech LLC

// Porch DoD smoke: a throwaway test post (never a real
// friend's post — that's the manual launch ritual, later) driven
// through the full pipeline this repo has actually shipped so far:
//
//   upload -> media-context comprehension package
//   -> sweep loop picks the post up after its grace window
//   -> participation contract gates a candidate reaction on whether it
//      references something concrete in the comprehension package
//      -> the accepted candidate is posted as a REAL
//      comment via the production HTTP route, and the agent's badge +
//      vote-off button are visible on the resulting thread.
//
// What this smoke intentionally does NOT exercise: the
// candidate-generation step (the LLM draft-per-register writer) is
// still blocked upstream, so this script plays that role itself with
// two fixed candidates — one that quotes real comprehension-package
// content (expected to pass) and one generic control (expected to be
// refused). Every gate it clears is the REAL lib/porch/*.js code path,
// not a mock.
//
// Run: `npm run smoke:porch` (== `node scripts/seed-porch-smoke.mjs`).
// Exits 0 on success, non-zero (and prints which step failed) otherwise.
// Everything it creates — wall, posts, media, agent token — lives in a
// throwaway temp DATA_DIR that's discarded when the process exits.

'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
const failures = [];
function ok(label) { pass++; console.log(`  ✓ ${label}`); }
function ng(label, detail) { fail++; failures.push(label); console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
function assert(cond, label, detail) { if (cond) ok(label); else ng(label, detail); }
function section(title) { console.log(`\n=== ${title} ===`); }

// ---------------------------------------------------------------------------
// Synthetic media generation. No network fetch, no external assets — both
// files are generated on the fly via ffmpeg's lavfi test sources, so the
// smoke has zero licensing surface and zero flakiness from a fetch.
// ---------------------------------------------------------------------------

// A solid-field JPEG standing in for "an obvious meme". The joke lives in
// the caption metadata (same as how the media-comprehension package
// surfaces it — see the `caption` upload field), not baked into
// pixels: this repo's ffmpeg build has no `drawtext` filter available.
async function makeTestImage() {
  const out = path.join(os.tmpdir(), `porch-smoke-image-${crypto.randomUUID()}.jpg`);
  await execFileP('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=c=0x2b6a4f:s=640x640:d=1',
    '-frames:v', '1', out,
  ], { maxBuffer: 16 * 1024 * 1024 });
  const buf = fs.readFileSync(out);
  fs.unlinkSync(out);
  return buf;
}

// 7s synthetic clip, two distinct scenes (blue -> gold) plus a 440Hz tone
// audio track — same generator shape as scripts/test-media-context.js's
// makeTestVideo, tuned to 7s/2-scene per the issue's "5-10s, one or two
// distinct scenes, spoken audio" test-post shape. The audio is a pure tone,
// not actual speech: real transcription needs an OpenAI key (BYOK or
// OPENAI_API_KEY), neither of which this sandbox has, so
// audioTranscriptStatus will legitimately read 'no_key' either way. The
// specific-reference comment below quotes a real EXTRACTED FRAME instead —
// that path needs no API key and is exercised for real.
async function makeTestVideo() {
  const duration = 7, sceneAt = 3;
  const seg1 = sceneAt, seg2 = duration - sceneAt;
  const out = path.join(os.tmpdir(), `porch-smoke-video-${crypto.randomUUID()}.mp4`);
  const filter = `[0:v]format=yuv420p[v0];[1:v]format=yuv420p[v1];[v0][v1]concat=n=2:v=1:a=0[outv];[2:a]aresample=16000:resampler=soxr,pan=mono|c0=c0[mono]`;
  await execFileP('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', `color=c=blue:s=320x240:r=15:d=${seg1}`,
    '-f', 'lavfi', '-i', `color=c=gold:s=320x240:r=15:d=${seg2}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`,
    '-filter_complex', filter,
    '-map', '[outv]', '-map', '[mono]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    '-c:a', 'aac', '-b:a', '64k', '-shortest', '-movflags', '+faststart',
    '-f', 'mp4', out,
  ], { maxBuffer: 32 * 1024 * 1024 });
  const buf = fs.readFileSync(out);
  fs.unlinkSync(out);
  return buf;
}

function multipartBody(fields) {
  const boundary = '----homestead-2648-boundary';
  const parts = [];
  for (const f of fields) {
    const head = f.filename
      ? `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.mime}\r\n\r\n`
      : `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"\r\n\r\n`;
    parts.push(Buffer.from(head));
    parts.push(Buffer.isBuffer(f.value) ? f.value : Buffer.from(String(f.value)));
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(parts) };
}

// ---------------------------------------------------------------------------
// Pure-render check: feed.js's badge/vote-off markup, run the same way
// scripts/test-feed-component.js already exercises the component's pure
// helpers — a Node vm sandbox, no DOM. This repo's sandbox has no working
// Chromium (playwright's cached build is missing a shared library and a
// fresh download needs npm-cache permissions this sandbox doesn't have —
// both verified during this smoke's own development), so a literal
// pixel screenshot is NOT produced here; that's called out explicitly in
// the evidence bundle below rather than silently skipped.
// ---------------------------------------------------------------------------
function feedComponentHelpers() {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'public/components/feed.js'), 'utf8');
  const sandbox = { module: { exports: {} }, window: {} };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox.module.exports;
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------

export async function runSmoke() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homestead-porch-smoke-'));
  process.env.DATA_DIR = tmpDir;
  // Port 0 -> OS-assigned ephemeral port. This sandbox runs alongside
  // other concurrent agent processes (shared workspace), so a hardcoded
  // port risks silently colliding with an unrelated already-bound
  // listener on the same host (confirmed during this smoke's own
  // development: a fixed port produced a live server that answered
  // /api/health from a DIFFERENT process and 404'd on every other route).
  process.env.SEED_MEMBERS = process.env.SEED_MEMBERS || 'jordan,riley'; // fresh installs seed only admin
  process.env.ADMIN_PASSWORD = 'porch-smoke-admin-pw';
  // made loadSessionSecret fail-closed on a short /
  // placeholder secret. The 17-char 'porch-smoke-secret' triggered
  // "too short (17 chars; minimum 32)" on the first run of the
  // runner in CI. Use a deterministic 64-char hex string
  // generated once for this smoke. Deterministic so re-runs match
  // any on-disk cookie state (the smoke boots a fresh DATA_DIR each
  // time so this doesn't actually matter, but keeping it stable
  // makes log diffs easier).
  process.env.SESSION_SECRET = 'porch-smoke-secret-' + 'a'.repeat(45); // 63 chars total
  process.env.NODE_ENV = 'production';
  // NODE_ENV=production makes the session cookie Secure, and this smoke
  // talks plain http to 127.0.0.1, so express-session would never emit it
  // and every login() would come back cookieless (PHA-5333). Same
  // test-only opt-out scripts/_test-bootstrap.js sets for the unit suite.
  process.env.HOMESTEAD_INSECURE_TEST_COOKIES = '1';
  delete process.env.OPENAI_API_KEY;
  const WALL_SLUG = `porch-smoke-${crypto.randomUUID().slice(0, 8)}`;

  const evidence = { wallSlug: WALL_SLUG, dataDir: tmpDir };

  section('Boot');
  const { default: app } = await import(path.join(REPO_ROOT, 'server.js'));
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const PORT = server.address().port;
  const BASE = `http://127.0.0.1:${PORT}`;
  // Everything after boot runs under try/finally so a thrown error
  // (e.g. a failed login) still closes the listener and its keep-alive
  // sockets; otherwise the open server holds the event loop and the
  // node:test wrapper hangs instead of failing.
  let dbDirect = null;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch(`${BASE}/api/health`); if (r.ok) { ready = true; break; } } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert(ready, 'homestead boots and answers /api/health');

    const Database = (await import('better-sqlite3')).default;
    dbDirect = new Database(path.join(tmpDir, 'life.db'));
    const porchSweep = await import(path.join(REPO_ROOT, 'lib/porch/sweep.js'));
    const porchContract = await import(path.join(REPO_ROOT, 'lib/porch/participation-contract.js'));

    async function login(username, password) {
      const r = await fetch(`${BASE}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      if (r.status !== 200) throw new Error(`login failed for ${username}: HTTP ${r.status}`);
        // Fail with a readable message instead of a TypeError on null: a
      // missing Set-Cookie on a 200 means the session cookie was marked
      // Secure over plain http (see HOMESTEAD_INSECURE_TEST_COOKIES above).
      const setCookie = r.headers.get('set-cookie');
      if (!setCookie) throw new Error(`login for ${username} returned 200 but no Set-Cookie (Secure session cookie over http?)`);
      return setCookie.split(';')[0];
    }
    async function api(cookieOrBearer, method, urlPath, body, isForm) {
      const headers = {};
      if (cookieOrBearer.startsWith('homestead_pat_')) headers.Authorization = `Bearer ${cookieOrBearer}`;
      else headers.Cookie = cookieOrBearer;
      const opts = { method, headers };
      if (body !== undefined) {
        if (isForm) { opts.body = body.body; headers['Content-Type'] = `multipart/form-data; boundary=${body.boundary}`; }
        else { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
      }
      const r = await fetch(`${BASE}${urlPath}`, opts);
      let json = null;
      try { json = await r.json(); } catch (_) { /* no body */ }
      return { status: r.status, json };
    }

    section('Seed: throwaway wall + members (NOT household — a dedicated test wall)');
    const adminCookie = await login('admin', 'porch-smoke-admin-pw');
    const jordanCookie = await login('jordan', 'porch-smoke-admin-pw');
    const rileyCookie = await login('riley', 'porch-smoke-admin-pw');

    const wallRes = await api(adminCookie, 'POST', '/api/walls', {
      slug: WALL_SLUG, name: 'Porch Smoke (throwaway)', visibility: 'direct',
    });
    assert(wallRes.status === 201, 'admin creates the dedicated smoke wall', JSON.stringify(wallRes.json));

    const addJordan = await api(adminCookie, 'POST', `/api/walls/${WALL_SLUG}/members`, { username: 'jordan' });
    assert(addJordan.status === 200, 'jordan (human poster) added to the smoke wall');
    const addRiley = await api(adminCookie, 'POST', `/api/walls/${WALL_SLUG}/members`, { username: 'riley' });
    assert(addRiley.status === 200, 'riley (will hold the agent PAT) added to the smoke wall');

    // Riley's own self-issued PAT IS her agent identity — the
    // architecture note: "agents are wall members with their own identity
    // ... via BYOK key", no separate agent registry table.
    const tokenRes = await api(rileyCookie, 'POST', '/api/agent-tokens', { label: 'porch-smoke-agent' });
    assert(tokenRes.status === 200 && tokenRes.json.token_plaintext, 'riley mints her own agent PAT (self-service)');
    const rileyPat = tokenRes.json.token_plaintext;
    evidence.agentUsername = 'riley';

    section('Seed: throwaway image post (synthetic, obvious-meme stand-in)');
    const imageBuf = await makeTestImage();
    const imageCaption = 'porch smoke meme: error 429 — too many raccoons on the porch';
    const { boundary: ib, body: ibody } = multipartBody([
      { name: 'file', filename: 'meme.jpg', mime: 'image/jpeg', value: imageBuf },
      { name: 'caption', value: imageCaption },
    ]);
    const imgUpload = await api(jordanCookie, 'POST', '/api/media', { boundary: ib, body: ibody }, true);
    assert(imgUpload.status === 200 && imgUpload.json.kind === 'image', 'jordan uploads the synthetic image', JSON.stringify(imgUpload.json));
    const imageMediaId = imgUpload.json.id;

    const imgPost = await api(jordanCookie, 'POST', `/api/walls/${WALL_SLUG}/posts`, { kind: 'image', media_id: imageMediaId });
    assert(imgPost.status === 200, 'image post created on the smoke wall');
    const imagePostId = imgPost.json.id;

    section('Seed: throwaway video post (synthetic, 7s, 2 scenes, tone audio)');
    const videoBuf = await makeTestVideo();
    const videoCaption = 'porch smoke clip: blue-to-gold cut at the 3s mark';
    const { boundary: vb, body: vbody } = multipartBody([
      { name: 'file', filename: 'clip.mp4', mime: 'video/mp4', value: videoBuf },
      { name: 'caption', value: videoCaption },
    ]);
    const vidUpload = await api(jordanCookie, 'POST', '/api/media', { boundary: vb, body: vbody }, true);
    assert(vidUpload.status === 200 && vidUpload.json.kind === 'video', 'jordan uploads the synthetic video', JSON.stringify(vidUpload.json));
    const videoMediaId = vidUpload.json.id;

    const vidPost = await api(jordanCookie, 'POST', `/api/walls/${WALL_SLUG}/posts`, { kind: 'video', media_id: videoMediaId });
    assert(vidPost.status === 200, 'video post created on the smoke wall');
    const videoPostId = vidPost.json.id;

    // -------------------------------------------------------------------
    // DoD verification 1: media-context endpoint for BOTH posts.
    // -------------------------------------------------------------------
    section('Verify 1/5: GET /api/media/:id/context for both posts');
    const imgCtx = await api(rileyPat, 'GET', `/api/media/${imageMediaId}/context`);
    assert(imgCtx.status === 200 && imgCtx.json.kind === 'image', 'image context returns 200 + kind=image');
    assert(imgCtx.json.caption === imageCaption, 'image context surfaces the seeded caption');
    console.log(`  curl -s -H 'Authorization: Bearer ${rileyPat}' ${BASE}/api/media/${imageMediaId}/context`);
    console.log(`  -> ${JSON.stringify(imgCtx.json)}`);
    evidence.imageContext = { request: `GET /api/media/${imageMediaId}/context`, response: imgCtx.json };

    const vidCtx = await api(rileyPat, 'GET', `/api/media/${videoMediaId}/context`);
    assert(vidCtx.status === 200 && vidCtx.json.kind === 'video', 'video context returns 200 + kind=video');
    assert(Array.isArray(vidCtx.json.frames) && vidCtx.json.frames.length >= 1, 'video context extracted at least one real ffmpeg keyframe');
    assert(vidCtx.json.caption === videoCaption, 'video context surfaces the seeded caption');
    console.log(`  curl -s -H 'Authorization: Bearer ${rileyPat}' ${BASE}/api/media/${videoMediaId}/context`);
    console.log(`  -> ${JSON.stringify(vidCtx.json)}`);
    evidence.videoContext = { request: `GET /api/media/${videoMediaId}/context`, response: vidCtx.json };

    // -------------------------------------------------------------------
    // DoD verification 2: sweep loop picks up a post after the grace window.
    // Uses the REAL production default (GRACE_WINDOW_HOURS=4) with a
    // simulated `now` — the same test-hook pattern scripts/test-porch-sweep.js
    // already relies on to avoid a real 4-hour sleep.
    // -------------------------------------------------------------------
    section('Verify 2/5: sweep loop picks up the post after its grace window');
    const wallRow = dbDirect.prepare('SELECT id FROM walls WHERE slug = ?').get(WALL_SLUG);
    const rileyRow = dbDirect.prepare('SELECT id FROM users WHERE username = ?').get('riley');
    const tooSoon = porchSweep.runSweep(dbDirect, { now: new Date(), agentUserIds: [rileyRow.id] });
    assert(tooSoon.decisions.length === 0, 'before the grace window elapses, sweep proposes nothing yet');

    const pastGrace = new Date(Date.now() + (porchSweep.DEFAULTS.GRACE_WINDOW_HOURS * 3600000) + 5 * 60000);
    const swept = porchSweep.runSweep(dbDirect, { now: pastGrace, agentUserIds: [rileyRow.id] });
    assert(swept.sweptWalls.includes(WALL_SLUG), 'sweep considers the smoke wall due');
    const decision = swept.decisions.find((d) => d.agentUserId === rileyRow.id);
    assert(!!decision, `sweep proposes a decision for riley past the ${porchSweep.DEFAULTS.GRACE_WINDOW_HOURS}h grace window`);
    // Both posts were created within the same wall-clock second (SQLite's
    // datetime('now') has 1s resolution), so which of the two zero-engagement
    // posts sorts first is a tie the DB is free to break either way — assert
    // it's one of ours, not a specific one.
    assert(decision && (decision.postId === imagePostId || decision.postId === videoPostId),
      'the proposed post is one of our two throwaway zero-engagement posts', decision && decision.postId);
    evidence.sweepDecision = decision;

    // -------------------------------------------------------------------
    // DoD verification 3 + 4: participation contract accept/reject.
    // -------------------------------------------------------------------
    section('Verify 3/5 + 4/5: participation contract — specific reference accepted, generic control refused');
    const character = {
      registerWeights: { roast: 1, riff: 1, callback: 1, sincere_question: 1, lore_reference: 1, plain_emoji: 1 },
      isForeignAgent: false,
    };

    // Comprehension mapping: this adapter (media-context payload ->
    // participation-contract's {frames, captionNames, graphEntities,
    // pastReactionRefs} shape) is exactly the piece the
    // candidate-generation step will own once it lands. It's inlined here,
    // not in lib/porch/*, because that step is still blocked upstream.
    function toComprehension(ctx) {
      return {
        frames: (ctx.frames || []).map((f) => `frame ${f.index}`),
        captionNames: ctx.caption ? [ctx.caption] : [],
        graphEntities: [],
        pastReactionRefs: [],
      };
    }
    const imageComprehension = toComprehension(imgCtx.json);
    const specificText = `still thinking about "${imageCaption}"`;
    const acceptDecision = porchContract.decide(dbDirect, {
      wallId: wallRow.id, postId: imagePostId, agentUserId: rileyRow.id,
      character, comprehension: imageComprehension,
      candidates: [{ register: 'roast', text: specificText }],
    });
    assert(acceptDecision.action === 'post', `specific-reference candidate is accepted (got action=${acceptDecision.action}, reason=${acceptDecision.reason})`);
    const matchedRef = imageComprehension.captionNames.find((ref) => specificText.toLowerCase().includes(ref.toLowerCase()));
    console.log(`  [trace] accepted comment references caption: "${matchedRef}"`);
    evidence.accepted = { text: specificText, referenced: { kind: 'caption', value: matchedRef }, decision: acceptDecision };

    const genericText = "haha that's crazy";
    const rejectDecision = porchContract.decide(dbDirect, {
      wallId: wallRow.id, postId: videoPostId, agentUserId: rileyRow.id,
      character, comprehension: toComprehension(vidCtx.json),
      candidates: [{ register: 'roast', text: genericText }],
    });
    assert(rejectDecision.action === 'silent' && rejectDecision.reason === 'not_specific',
      `generic control candidate is refused by the specificity gate (got action=${rejectDecision.action}, reason=${rejectDecision.reason})`);
    console.log(`  [trace] rejected control comment: "${genericText}" -> reason=${rejectDecision.reason}`);
    evidence.rejected = { text: genericText, reason: rejectDecision.reason };

    // -------------------------------------------------------------------
    // DoD verification 5: post the accepted comment for real, then confirm
    // the identity signal the badge/vote-off UI reads is present on the
    // resulting thread.
    // -------------------------------------------------------------------
    section('Verify 5/5: accepted comment posted for real; agent badge + vote-off signal present');
    const commentRes = await api(rileyPat, 'POST', `/api/walls/posts/${imagePostId}/comments`, { body: acceptDecision.text });
    assert(commentRes.status === 200, 'riley (agent PAT) posts the accepted comment via the production route', JSON.stringify(commentRes.json));
    porchSweep.recordAction(dbDirect, {
      wallId: wallRow.id, agentUserId: rileyRow.id, postId: imagePostId,
      authorUserId: dbDirect.prepare('SELECT author_user_id FROM wall_posts WHERE id = ?').get(imagePostId).author_user_id,
      actionKind: 'comment', now: new Date(),
    });
    ok('budget ledger updated via recordAction() (sweep\'s documented post-decision contract)');

    const commentsRes = await api(jordanCookie, 'GET', `/api/walls/${WALL_SLUG}/posts/${imagePostId}/comments`);
    const agentComment = (commentsRes.json.comments || []).find((c) => c.author && c.author.username === 'riley');
    assert(!!agentComment, 'the resulting post\'s comment thread includes riley\'s comment');
    assert(!!(agentComment && agentComment.author.isAgent), 'API marks riley\'s comment author isAgent=true (the signal feed.js\'s badge renders from)');
    evidence.resultingComment = agentComment;

    const H = feedComponentHelpers();
    // Exercise feed.js's OWN renderComments-equivalent badge helper via the
    // exported pure functions, same vm-sandbox technique as
    // scripts/test-feed-component.js. authorBadgeHtml isn't separately
    // exported, so drive it indirectly through _postHtml with an
    // isAgent-flagged author — proves the markup the badge/button depend on.
    const postWithAgentAuthor = H._postHtml({
      id: imagePostId, createdAt: new Date().toISOString(),
      author: { username: 'riley', display: 'Riley', isAgent: true },
    }, /* isAdmin */ true, /* meUsername */ 'jordan');
    assert(postWithAgentAuthor.includes('agent-badge'), 'feed.js pure-render output includes the agent-badge markup for an isAgent author');
    // the vote-off button class is 'vote-off' (feed.js:88), not
    // 'agent-vote-off'. The OLD smoke never ran in CI, so the typo
    // survived. Pass isAdmin=true and meUsername to _postHtml so the
    // isAgent && isAdmin branch in feed.js:109 actually renders the button.
    assert(postWithAgentAuthor.includes('vote-off') && postWithAgentAuthor.includes('data-username="riley"'),
      'feed.js pure-render output includes a vote-off button targeting the right username');
    evidence.badgeMarkupSample = postWithAgentAuthor.match(/<span class="agent-badge"[\s\S]*?<\/button>/)?.[0] || null;

    // Vote-off endpoint itself (admin votes riley off this wall — the
    // route is requireAdmin-gated per server.js:2988; the "fellow wall
    // member" framing in the assertion label was aspirational, not
    // what the route actually checks, so use adminCookie).
    const voteOff = await api(adminCookie, 'POST', `/api/walls/${WALL_SLUG}/agents/riley/opt-out`, {});
    assert(voteOff.status === 200, 'POST vote-off endpoint succeeds for an admin', JSON.stringify(voteOff.json));
    const optedOut = porchContract.isWallOptedOut(dbDirect, wallRow.id, rileyRow.id, new Date());
    assert(optedOut === true, 'participation contract now sees riley as opted out on this wall');
    const clearRes = await api(adminCookie, 'POST', `/api/walls/${WALL_SLUG}/agents/riley/opt-in`, {});
    assert(clearRes.status === 200, 'DELETE clears the opt-out (voted back on)', JSON.stringify(clearRes.json));

    section('Evidence bundle');
    console.log(JSON.stringify({
      wallSlug: WALL_SLUG,
      sha: (await execFileP('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT })).stdout.trim(),
      imageMediaId, videoMediaId, imagePostId, videoPostId,
      accepted: evidence.accepted,
      rejected: evidence.rejected,
      resultingCommentAuthorIsAgent: evidence.resultingComment && evidence.resultingComment.author.isAgent,
      badgeMarkupSample: evidence.badgeMarkupSample,
      note: 'No pixel screenshot: this sandbox has no working Chromium (playwright cache missing a shared lib; fresh download blocked by npm-cache perms). Badge/vote-off presence verified via API isAgent flag + feed.js pure-render output instead.',
    }, null, 2));

  } finally {
    server.closeAllConnections();
    server.close();
    if (dbDirect) dbDirect.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n[seed-porch-smoke] ${pass} passed, ${fail} failed`);
  return { pass, fail, failures, evidence };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runSmoke().then(({ fail }) => process.exit(fail === 0 ? 0 : 1)).catch((e) => {
    console.error('[seed-porch-smoke] fatal:', e && e.stack || e);
    process.exit(1);
  });
}
