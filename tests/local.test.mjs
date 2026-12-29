// 手元モードの入口（local/server.mjs）の試験。本物の claude は呼ばず、偽の claude で確かめる。
// 実行：node --test tests/local.test.mjs
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COACH_SCHEMA } from "../worker/src/prompts.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 18769;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "takusu-local-"));
const DATA = path.join(tmp, "data");
const MODE = path.join(tmp, "mode");
const LOG = path.join(tmp, "log");
let server;
let token;

const setMode = (m) => fs.writeFileSync(MODE, m);
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function req(p, { method = "GET", body, headers = {}, withToken = true, origin = BASE } = {}) {
  const h = { ...headers };
  if (withToken) h["X-Takusu-Token"] = token;
  if (method !== "GET") {
    h["Content-Type"] ??= "application/json";
    if (origin) h.Origin = origin;
  }
  return fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
}

before(async () => {
  setMode("ok");
  server = spawn(process.execPath, [path.join(ROOT, "local/server.mjs"), "--data", DATA, "--port", String(PORT)], {
    env: { ...process.env, TAKUSU_CLAUDE_BIN: path.join(ROOT, "tests/fixtures/fake-claude.mjs"), FAKE_MODE_FILE: MODE, FAKE_LOG: LOG, TAKUSU_AI_TIMEOUT_MS: "1500" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (b) => String(b).includes("起動しました") && resolve());
    server.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
  const html = await (await fetch(BASE + "/")).text();
  token = html.match(/<meta name="tn-hand" content="([0-9a-f]+)">/)[1];
});

after(() => {
  server?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const fixed = Object.fromEntries(["A", "B", "C", "D"].map((k) => [k, { text: "問い", score: 2 }]));
const profile = { employees: "6-20", years: "1-3", industry: "mfg" };

// ---------------------------------------------------------------- 合い鍵・Host・Origin

test("index.html にだけ合い鍵が入り、公開の docs/index.html には無い", async () => {
  assert.equal(token.length, 48);
  assert.ok(!fs.readFileSync(path.join(ROOT, "docs/index.html"), "utf8").includes("tn-hand\" content"));
  const js = await (await fetch(BASE + "/app.js")).text();
  assert.ok(!js.includes(token));
  const res = await fetch(BASE + "/");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
});

test("決まったファイルのほかは配らない", async () => {
  for (const p of ["/../local/server.mjs", "/%2e%2e/local/server.mjs", "/README.md", "/worker/src/index.js"]) {
    assert.equal((await fetch(BASE + p)).status, 404, p);
  }
});

test("合い鍵がない・違うと 401（GET も）", async () => {
  assert.equal((await req("/api/store/ceo", { withToken: false })).status, 401);
  assert.equal((await req("/api/store/ceo", { headers: { "X-Takusu-Token": "x".repeat(48) }, withToken: false })).status, 401);
  assert.equal((await req("/api/feedback", { method: "POST", body: { text: "a" }, withToken: false })).status, 401);
});

test("Host が違うと 421", async () => {
  const res = await new Promise((resolve) => {
    import("node:http").then(({ default: http }) => {
      http.get({ host: "127.0.0.1", port: PORT, path: "/", headers: { Host: "evil.example" } }, resolve);
    });
  });
  assert.equal(res.statusCode, 421);
});

test("書き込みは Origin が完全一致・JSON のときだけ", async () => {
  assert.equal((await req("/api/feedback", { method: "POST", body: { text: "a" }, origin: "http://evil.example" })).status, 403);
  assert.equal((await req("/api/feedback", { method: "POST", body: { text: "a" }, origin: null })).status, 403);
  assert.equal((await req("/api/feedback", { method: "POST", body: { text: "a" }, headers: { "Content-Type": "text/plain" } })).status, 415);
});

// ---------------------------------------------------------------- AI の3つの道

test("4つの道が通り、claude には何も読み書きさせない引数で渡す", async () => {
  setMode("ok");
  fs.rmSync(LOG, { force: true });
  const s = await req("/api/start", { method: "POST", body: { role: "ceo", profile, concern: "固有の悩みQ7" } });
  assert.equal(s.status, 200);
  assert.equal((await s.json()).next_questions.length, 3);
  const d = await req("/api/diagnose", { method: "POST", body: { role: "ceo", round: 1, fixed, deep: [], profile } });
  assert.equal(d.status, 200);
  const c = await req("/api/coach", { method: "POST", body: { role: "ceo", question: "q", reply: "r", fixed } });
  assert.equal(c.status, 200);
  assert.equal((await c.json()).step_options.length, 3);
  const r = await req("/api/reflect", { method: "POST", body: { role: "ceo", round: 2, text: "前回から" } });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).organized.events, ["出来事"]);

  const log = calls();
  assert.equal(log.length, 4);
  for (const { args } of log) {
    const at = (flag) => args[args.indexOf(flag) + 1];
    assert.equal(at("--model"), "claude-sonnet-5-5");
    assert.equal(at("--tools"), "");
    assert.equal(at("--setting-sources"), "");
    assert.equal(at("--permission-mode"), "dontAsk");
    for (const flag of ["-p", "--strict-mcp-config", "--safe-mode", "--no-session-persistence"]) assert.ok(args.includes(flag), flag);
    assert.deepEqual(JSON.parse(fs.readFileSync(at("--mcp-config"), "utf8")), { mcpServers: {} });
  }
  assert.match(log[0].stdin, /固有の悩みQ7/); // 本文は標準入力で渡す（引数に載せない）
  assert.ok(!log[0].args.some((a) => a.includes("固有の悩みQ7")));
});

test("見立ては、2段の入れ子を平らにして claude に頼み、画面には元の形で返す（#59）", async () => {
  setMode("ok");
  fs.rmSync(LOG, { force: true });
  const res = await req("/api/diagnose", { method: "POST", body: { role: "ceo", round: 1, fixed, deep: [], profile } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    summary: "見立て", axis_notes: ["A", "B", "C", "D"].map((axis) => ({ axis, note: "メモ" })),
    lesson: { axis: "A", title: "学び", body: "本文", check: { question: "どれに近いですか", choices: ["1", "2", "3"], follow_ups: ["続き1", "続き2", "続き3"] } },
    coaching_question: "コーチの問い", coaching_choices: ["候補1", "候補2"],
  });
  const schemaOf = ({ args }) => JSON.parse(args[args.indexOf("--json-schema") + 1]);
  const flat = schemaOf(calls()[0]);
  const names = [
    "summary", "axis_notes", "lesson_axis", "lesson_title", "lesson_body",
    "lesson_check_question", "lesson_check_choices", "lesson_check_follow_ups", "coaching_question", "coaching_choices",
  ];
  assert.deepEqual(Object.keys(flat.properties), names);
  assert.deepEqual(flat.required, names);
  assert.equal(flat.additionalProperties, false);
  assert.deepEqual(flat.properties.lesson_axis.enum, ["A", "B", "C", "D"]);

  // 1段の入れ子（問いの例など）は壊れていないので、そのまま頼む
  await req("/api/coach", { method: "POST", body: { role: "ceo", question: "q", reply: "r", fixed } });
  assert.deepEqual(schemaOf(calls()[1]), COACH_SCHEMA);
});

test("入力が違えば 400 で、AI は呼ばない", async () => {
  fs.rmSync(LOG, { force: true });
  const res = await req("/api/diagnose", { method: "POST", body: { role: "admin" } });
  assert.equal(res.status, 400);
  assert.equal((await req("/api/start", { method: "POST", body: "{bad" })).status, 400);
  assert.equal(calls().length, 0);
});

test("AI の答えがおかしいときは 502", async () => {
  for (const mode of ["badshape", "exit1", "is_error", "badjson"]) {
    setMode(mode);
    const res = await req("/api/start", { method: "POST", body: { role: "ceo", profile } });
    assert.equal(res.status, 502, mode);
    assert.equal((await res.json()).error, "ai_failed");
  }
  setMode("ok");
});

test("時間切れは 502 で、claude は残らない", async () => {
  setMode("hang");
  fs.rmSync(LOG, { force: true });
  const res = await req("/api/start", { method: "POST", body: { role: "ceo", profile } });
  assert.equal(res.status, 502);
  const [{ pid }] = calls();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(alive(pid), false);
  setMode("ok");
});

test("画面が途中で切れたら claude を止める", async () => {
  setMode("hang");
  fs.rmSync(LOG, { force: true });
  const ctrl = new AbortController();
  const p = fetch(BASE + "/api/start", {
    method: "POST", signal: ctrl.signal,
    headers: { "X-Takusu-Token": token, "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify({ role: "ceo", profile }),
  }).catch(() => null);
  await new Promise((r) => setTimeout(r, 400));
  const [{ pid }] = calls();
  ctrl.abort();
  await p;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(alive(pid), false);
  setMode("ok");
});

// ---------------------------------------------------------------- 記録

const store = (rounds = []) => ({ version: 1, rounds, next_deep: null, next_examples: null, profile, first_concern: null });

test("記録の読み書き：はじめは空、保存すると版が進み、ファイルは 600", async () => {
  const first = await (await req("/api/store/leader")).json();
  assert.deepEqual(first, { version: 0, store: null, broken: false });
  const put = await req("/api/store/leader", { method: "PUT", body: { version: 0, store: store() } });
  assert.equal(put.status, 200);
  assert.deepEqual(await put.json(), { version: 1 });
  const again = await (await req("/api/store/leader")).json();
  assert.equal(again.version, 1);
  assert.deepEqual(again.store, store());
  assert.equal(fs.statSync(path.join(DATA, "leader.json")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(DATA).mode & 0o777, 0o700);
});

test("記録の保存だけは学び・見立て・振り返りが積み上がっても受け取る（3MB まで）。ほかの道は 64KB のまま", async () => {
  const sc = { A: 2, B: 2, C: 3, D: 1 };
  const rounds = Array.from({ length: 100 }, (_, i) => ({
    round: i + 1, date: "2026-10-28", scores: sc, step: "一歩".repeat(20), step_done: true,
    lesson: { title: "題".repeat(40), body: "本".repeat(600) },
  }));
  const big = store(rounds);
  assert.ok(Buffer.byteLength(JSON.stringify(big)) > 64_000);
  const cur = await (await req("/api/store/ceo")).json();
  assert.equal((await req("/api/store/ceo", { method: "PUT", body: { version: cur.version, store: big } })).status, 200);
  const again = await (await req("/api/store/ceo")).json();
  assert.equal(again.store.rounds[99].lesson.body.length, 600);
  const shorts = { ...big, rounds: big.rounds.map((r, i) => (i % 2 ? { round: r.round, date: r.date, kind: "short", step: r.step, step_done: true,
    reflection: { text: "振".repeat(2000), events: Array(5).fill("出".repeat(80)), did: Array(5).fill("や".repeat(80)), insights: Array(5).fill("気".repeat(80)) } } : r)) };
  assert.ok(Buffer.byteLength(JSON.stringify(shorts)) > 512_000);
  assert.equal((await req("/api/store/ceo", { method: "PUT", body: { version: again.version, store: shorts } })).status, 200);
  // 100回分がすべて最大の長さ（学び・見立て・メモ・一言）
  const axes = (v) => ({ A: v, B: v, C: v, D: v });
  const longest = store(big.rounds.map((r) => ({ ...r, step: "一".repeat(80), step_done: false, step_reason: "time", step_note: "言".repeat(80),
    diagnosis: { summary: "状".repeat(600), notes: axes("所".repeat(400)) },
    memos: { fixed: axes("メ".repeat(400)), deep: Array.from({ length: 6 }, () => ({ text: "問".repeat(120), memo: "メ".repeat(400) })) } })));
  const before = await (await req("/api/store/ceo")).json();
  assert.equal((await req("/api/store/ceo", { method: "PUT", body: { version: before.version, store: longest } })).status, 200);
  const latest = await (await req("/api/store/ceo")).json();
  assert.equal(latest.store.rounds[99].diagnosis.notes.D.length, 400);
  const huge = await req("/api/store/ceo", { method: "PUT", body: { version: latest.version, store: big, pad: "あ".repeat(1_000_000) } });
  assert.equal(huge.status, 413);
  const fb = await req("/api/feedback", { method: "POST", body: { role: "ceo", screen: "x", text: "あ".repeat(30_000) } });
  assert.equal(fb.status, 413);
});

test("古い版からの上書きは 409", async () => {
  const cur = await (await req("/api/store/ceo")).json();
  assert.equal((await req("/api/store/ceo", { method: "PUT", body: { version: cur.version, store: store() } })).status, 200);
  const stale = await req("/api/store/ceo", { method: "PUT", body: { version: cur.version, store: store() } });
  assert.equal(stale.status, 409);
});

test("形の違う記録は保存しない・壊れたファイルは broken と返す", async () => {
  const bad = await req("/api/store/ceo", { method: "PUT", body: { version: 0, store: { version: 9 } } });
  assert.equal(bad.status, 400);
  fs.writeFileSync(path.join(DATA, "leader.json"), "{broken");
  assert.equal((await (await req("/api/store/leader")).json()).broken, true);
});

test("立場の名前でフォルダの外に書けない", async () => {
  for (const p of ["/api/store/admin", "/api/store/..%2fceo", "/api/store/ceo/x"]) {
    const res = await req(p, { method: "PUT", body: { version: 0, store: store() } });
    assert.ok([404, 405].includes(res.status), p);
  }
  assert.deepEqual(fs.readdirSync(tmp).sort(), ["data", "log", "mode"].filter((f) => fs.existsSync(path.join(tmp, f))).sort());
});

const record = {
  round: 1, date: "2026-10-25", profile, fixed, deep: [{ axis: "A", text: "深掘り", score: 3 }], concern: "引っかかり",
  diagnosis: { summary: "見立て", axis_notes: [{ axis: "A", note: "メモ" }], lesson: { title: "学び", body: "本文" } },
  coaching: { question: "コーチの問い", reply: "選んだ候補：x\n補足：y", reflection: "受け止め", next_questions: [{ axis: "B", text: "次の問い" }] },
  step: "部下に1つ任せる",
};

test("1回の記録を Markdown で残し、送り直しても重複しない", async () => {
  const body = { role: "ceo", round_id: "abc12345", record };
  const one = await (await req("/api/record", { method: "POST", body })).json();
  assert.deepEqual(one, { file: "2026-10-25_ceo_1回目.md", duplicate: false });
  const two = await (await req("/api/record", { method: "POST", body })).json();
  assert.equal(two.duplicate, true);
  const other = await (await req("/api/record", { method: "POST", body: { ...body, round_id: "zzz99999" } })).json();
  assert.equal(other.file, "2026-10-25_ceo_1回目_2.md");

  const md = fs.readFileSync(path.join(DATA, "rounds", one.file), "utf8");
  assert.match(md, /round_id: abc12345/);
  assert.match(md, /# 社長・1 回目/);
  assert.match(md, /部下に1つ任せる/);
  assert.match(md, /答え：選んだ候補：x \/ 補足：y/);
  assert.equal(fs.statSync(path.join(DATA, "rounds", one.file)).mode & 0o777, 0o600);
  assert.doesNotMatch(md, /中身：/); // 選んでいないときは出さない
});

test("1回ごとに本人の答えを「わたしのこと.md」へ足し、AI の見立てと学びは入れない", async () => {
  const f = path.join(DATA, "わたしのこと.md");
  const before = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  const body = { role: "ceo", round_id: "me123456", record: { ...record, round: 2, date: "2026-11-01", concern_kind: "scope", prev_step: { text: "部下に1つ任せる", done: false } } };
  await req("/api/record", { method: "POST", body });
  await req("/api/record", { method: "POST", body }); // 送り直しでは足さない
  const md = fs.readFileSync(f, "utf8");
  const added = md.slice(before.length);
  assert.equal(md.match(/^# わたしのこと/gm).length, 1);
  assert.match(md, new RegExp(`答える前に読んでください：${path.resolve(f).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(added.match(/^## 2026-11-01｜社長・2回目$/gm).length, 1);
  assert.match(added, /自己評価（4段階）：任せる・任される 2／/);
  assert.match(added, /いちばん引っかかっていること：引っかかり（中身：どこまで任せるかの線引き）/);
  assert.match(added, /前の回の一歩：部下に1つ任せる → やれなかった/);
  assert.match(added, /問い「コーチの問い」へのわたしの答え：選んだ候補：x \/ 補足：y/);
  assert.match(added, /今週の一歩：部下に1つ任せる/);
  assert.doesNotMatch(added, /見立て|学び|受け止め|本文|次の問い/);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test("前回の一歩をやれなかった理由と一言を、1回ごとの記録とわたしのこと.md に残す", async () => {
  const f = path.join(DATA, "わたしのこと.md");
  const before = fs.readFileSync(f, "utf8");
  const prev_step = { text: "朝会を任せる", done: false, reason: "time", note: "繁忙期で\n後回し" };
  const one = await (await req("/api/record", { method: "POST", body: { role: "ceo", round_id: "miss1234", record: { ...record, round: 3, date: "2026-11-08", prev_step } } })).json();
  const md = fs.readFileSync(path.join(DATA, "rounds", one.file), "utf8");
  assert.match(md, /## 前回の一歩\n朝会を任せる → やれなかった（理由：時間がとれなかった／ひとこと：繁忙期で 後回し）\n/);
  assert.match(fs.readFileSync(f, "utf8").slice(before.length), /前の回の一歩：朝会を任せる → やれなかった（理由：時間がとれなかった／ひとこと：繁忙期で 後回し）/);
  // やれた回の理由・候補にない理由は書かない
  const two = await (await req("/api/record", { method: "POST", body: { role: "ceo", round_id: "miss5678", record: { ...record, round: 4, date: "2026-11-15", prev_step: { text: "x", done: true, reason: "time" } } } })).json();
  assert.match(fs.readFileSync(path.join(DATA, "rounds", two.file), "utf8"), /## 前回の一歩\nx → やれた\n/);
  const three = await (await req("/api/record", { method: "POST", body: { role: "ceo", round_id: "miss9012", record: { ...record, round: 5, date: "2026-11-22", prev_step: { text: "y", done: false, reason: "money" } } } })).json();
  assert.match(fs.readFileSync(path.join(DATA, "rounds", three.file), "utf8"), /## 前回の一歩\ny → やれなかった\n/);
});

test("記録：引っかかりの中身は、本人が選んだときだけ1行出す（文章がなくても）", async () => {
  const one = await (await req("/api/record", { method: "POST", body: { role: "leader", round_id: "kind1234", record: { ...record, concern_kind: "relation" } } })).json();
  assert.match(fs.readFileSync(path.join(DATA, "rounds", one.file), "utf8"), /引っかかり\n中身：関係・気持ちの行き違い\n/);
  const two = await (await req("/api/record", { method: "POST", body: { role: "leader", round_id: "kind5678", record: { ...record, concern: "", concern_kind: "relation" } } })).json();
  assert.match(fs.readFileSync(path.join(DATA, "rounds", two.file), "utf8"), /（記入なし）\n中身：関係・気持ちの行き違い\n/);
  const none = await (await req("/api/record", { method: "POST", body: { role: "leader", round_id: "kind9999", record: { ...record, concern: "", concern_kind: "" } } })).json();
  assert.doesNotMatch(fs.readFileSync(path.join(DATA, "rounds", none.file), "utf8"), /中身：/);
});

test("記録：各問いのメモ（3回目から）は、書いた回だけ「各問いのメモ」に残し、壊れた形や長すぎる文は切る", async () => {
  const memos = {
    fixed: { A: "口を出しそうになったが\n一度こらえた", D: "", X: "知らない軸" },
    deep: [{ text: "任せる範囲を言葉にできた", memo: "朝会で伝えられた" }, { text: "空のメモ", memo: "" }, "壊れた形", null],
  };
  const one = await (await req("/api/record", { method: "POST", body: { role: "ceo", round_id: "memo1234", record: { ...record, round: 3, date: "2026-11-29", memos } } })).json();
  const md = fs.readFileSync(path.join(DATA, "rounds", one.file), "utf8");
  assert.match(md, /## 各問いのメモ\n- 任せる・任される：口を出しそうになったが \/ 一度こらえた\n- 任せる範囲を言葉にできた：朝会で伝えられた\n\n## 見立て/);
  assert.doesNotMatch(md, /知らない軸|空のメモ|壊れた形/);
  const long = await (await req("/api/record", { method: "POST", body: { role: "ceo", round_id: "memo5678", record: { ...record, round: 4, date: "2026-12-06", memos: { fixed: { B: "あ".repeat(900) }, deep: [] } } } })).json();
  const longMd = fs.readFileSync(path.join(DATA, "rounds", long.file), "utf8");
  assert.match(longMd, new RegExp(`- 社長がいなくても決まるか：${"あ".repeat(400)}\n`));
  assert.doesNotMatch(longMd, /あ{401}/);
  // メモが無い回・形が違う回は、見出しごと出さない
  for (const [id, m] of [["memo9001", undefined], ["memo9002", { fixed: {}, deep: [] }], ["memo9003", "メモ"], ["memo9004", { fixed: "x", deep: "y" }]]) {
    const out = await (await req("/api/record", { method: "POST", body: { role: "leader", round_id: id, record: { ...record, memos: m } } })).json();
    assert.doesNotMatch(fs.readFileSync(path.join(DATA, "rounds", out.file), "utf8"), /各問いのメモ/, id);
  }
});

test("記録の id・日付・回が違えば 400", async () => {
  for (const body of [
    { role: "ceo", round_id: "../x", record },
    { role: "ceo", round_id: "abc12345", record: { ...record, date: "../../x" } },
    { role: "ceo", round_id: "abc12345", record: { ...record, round: 0 } },
    { role: "admin", round_id: "abc12345", record },
  ]) {
    assert.equal((await req("/api/record", { method: "POST", body })).status, 400, JSON.stringify(body).slice(0, 50));
  }
});

test("感想は画面と問いと一緒に feedback.md に1行ずつ足す（AI は呼ばない）", async () => {
  fs.rmSync(LOG, { force: true });
  await req("/api/feedback", { method: "POST", body: { role: "ceo", round: 2, screen: "問い", question: "任せた仕事を\n見に行く", text: "例が\n分かりにくい" } });
  await req("/api/feedback", { method: "POST", body: { screen: "はじめ", text: "立場の説明がほしい" } });
  assert.equal((await req("/api/feedback", { method: "POST", body: { text: "  " } })).status, 400);
  const lines = fs.readFileSync(path.join(DATA, "feedback.md"), "utf8").trim().split("\n");
  assert.equal(lines[0], "# 託すノート（手元モード）気になったこと");
  assert.match(lines.at(-2), /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2}｜社長・2回目｜問い｜問い：任せた仕事を \/ 見に行く｜例が \/ 分かりにくい$/);
  assert.match(lines.at(-1), /｜立場未選択｜はじめ｜立場の説明がほしい$/);
  assert.equal(calls().length, 0);
});

test("ショート回の記録：整理とコーチからの一言と一歩を Markdown に残し、わたしのこと.md には本人が書いた文と一歩だけを足す（AI の整理は入れない）", async () => {
  const f = path.join(DATA, "わたしのこと.md");
  const before = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  const rec = {
    kind: "short", round: 6, date: "2026-11-29", profile,
    reflection: { text: "月曜に\n朝会を任せた", events: ["出来事E"], did: ["やったことD"], insights: [] },
    reply: "受け止めR", step: "金曜に聞く", prev_step: { text: "朝会を任せる", done: true },
  };
  const one = await (await req("/api/record", { method: "POST", body: { role: "ceo", round_id: "short123", record: rec } })).json();
  const md = fs.readFileSync(path.join(DATA, "rounds", one.file), "utf8");
  assert.match(md, /^# 社長・6 回目（振り返り）（2026-11-29）$/m);
  assert.match(md, /## 前回から書いたこと\n月曜に\n朝会を任せた\n/);
  assert.match(md, /## 整理\n- 出来事：出来事E\n- やったこと：やったことD\n/);
  assert.doesNotMatch(md, /気づき：/);
  assert.match(md, /## コーチから\n受け止めR\n/);
  assert.match(md, /## 前回の一歩\n朝会を任せる → やれた\n/);
  assert.match(md, /## 今週の一歩\n金曜に聞く\n/);
  assert.doesNotMatch(md, /推移を見る4問|3分コーチング|次の回の深掘り/);
  const added = fs.readFileSync(f, "utf8").slice(before.length);
  assert.match(added, /^## 2026-11-29｜社長・6回目（振り返り）$/m);
  assert.match(added, /- 前回からのこと（本人の言葉）：月曜に \/ 朝会を任せた/);
  assert.match(added, /- 前の回の一歩：朝会を任せる → やれた/);
  assert.match(added, /- 今週の一歩：金曜に聞く/);
  assert.doesNotMatch(added, /自己評価|出来事E|受け止めR/);
});
