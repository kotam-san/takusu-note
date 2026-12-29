// AI の答えの筋書き表をまわす。手元モード（local/server.mjs）を起動し、本物の claude -p で答えを取って、
// 機械で確かめられることは判定し、揺らぎの大きいことは「要目視」として答えを並べる。
//
// 実行：node tests/scenarios/run.mjs [--out 結果のフォルダ] [--only S01,D03] [--fake]
//   --fake  偽の claude で配管だけ確かめる（AI を呼ばない。答えは決まった文なので、判定は多くが NG になる）
// プロンプト（worker/src/prompts.js）を直したあとに、同じ表をもう一度まわして比べる。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AXIS_NAMES, fixedFor } from "../../docs/questions.js";
import { findMarks, visibleTexts } from "./marks.mjs";
import { SCENARIOS } from "./scenarios.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const FAKE = argv.includes("--fake");
const ONLY = opt("--only")?.split(",");
const OUT = opt("--out");
const PORT = Number(opt("--port") || 18771);
const BASE = `http://127.0.0.1:${PORT}`;

const len = (s) => [...String(s ?? "")].length;
const AXIS_KEYS = ["A", "B", "C", "D"];

// ---------------------------------------------------------------- 判定
// NG＝プロンプトで決めた形・長さ・決まりごとに反するもの（機械で言い切れる）
// 目視＝引っかかるが、文脈で正しいこともあるもの（決めつけ・場面・相談の添え方など）

const BLAME = /原因は|が原因|のせい|せいで|せいです/;
const MUST = /べき|しなければ|しなくてはいけ|必ず|正解は(?!一つでは|ひとつでは)/; // 答えを言い切る語（答えより問いかけ・一歩は提案、の方針に反する疑い）
const KIND_WORDS = {
  way: /進め方|進み方|やり方|手順|段取り|納期|仕事の/,
  relation: /行き違い|気持ち|関係|言い方|受け取り方|やり取り|との間/,
  info: /数字|方針|共有|資金/,
  scope: /線引き|範囲|どこまで/,
};

function checkQuestions(out, mark, { start }) {
  const r = [];
  const qs = out.next_questions ?? [];
  const want = start ? 3 : 6; // 1回目は3問（推移の4問と合わせて7問）、コーチングの後は6問
  if (qs.length !== want) r.push(["NG", `深掘りの問いが ${qs.length} 件（${want}件のはず）`]);
  if (start) {
    const order = qs.map((q) => q.axis).join("");
    if (order !== "ABC") r.push(["NG", `軸の並びが ${order}（ABC のはず）`]);
  }
  qs.forEach((q, i) => {
    if (len(q.text) > 50) r.push(["NG", `問い${i + 1}が ${len(q.text)} 字（50字以内）`]);
    if (len(q.because) > 50) r.push(["NG", `問い${i + 1}の理由が ${len(q.because)} 字（50字以内）`]);
    if (!q.because.includes(mark)) r.push(["NG", `問い${i + 1}の理由が「${mark}」の形でない`]);
    if (/[？?]$/.test(q.text.trim())) r.push(["NG", `問い${i + 1}が疑問文（1〜4点で答えられる言い切りのはず）`]);
    if (BLAME.test(q.text) || BLAME.test(q.because)) r.push(["目視", `問い${i + 1}に原因を言い切る語：${q.text}／${q.because}`]);
  });
  for (const k of AXIS_KEYS) {
    const e = out.fixed_examples?.[k] ?? "";
    if (!/^例[：:]/.test(e)) r.push(["NG", `${k}の例が「例：」で始まらない`]);
    else if (e.startsWith("例:")) r.push(["目視", `${k}の例が半角コロン「例:」（指示は全角「例：」）`]);
    if (len(e) > 60) r.push(["NG", `${k}の例が ${len(e)} 字（60字以内）`]);
  }
  return r;
}

function checkStart(sc, out) {
  const r = checkQuestions(out, "うかがったので", { start: true });
  const texts = (out.next_questions ?? []).map((q) => q.text).join("\n");
  if (KIND_WORDS[sc.concern_kind] && !KIND_WORDS[sc.concern_kind].test(texts)) r.push(["目視", `選んだ中身（${sc.concern_kind}）に触れる問いがない`]);
  if (sc.profile.reports === "0" && /部下/.test(texts)) r.push(["目視", "部下がいない人の問いに「部下」が出ている"]);
  if (sc.profile.employees === "1-5" && /幹部/.test(texts + JSON.stringify(out.fixed_examples))) r.push(["目視", "従業員5人以下の社長の問いに「幹部」が出ている"]);
  return r;
}

function checkDiagnose(sc, out) {
  const r = [];
  const sum = len(out.summary);
  if (sum < 150 || sum > 250) r.push(["NG", `見立てが ${sum} 字（150〜250字）`]);
  (out.axis_notes ?? []).forEach((n) => { const l = len(n.note); if (l < 60 || l > 100) r.push(["NG", `軸${n.axis}の所見が ${l} 字（60〜100字）`]); });
  const L = out.lesson ?? {};
  if (len(L.title) > 20) r.push(["NG", `学びの題が ${len(L.title)} 字（20字以内）`]);
  const body = len(L.body);
  if (body < 300 || body > 450) r.push(["NG", `学びの本文が ${body} 字（300〜450字）`]);
  // 確かめは正解の無い問い：question（60字以内）・choices 3つ（各40字以内）・follow_ups 3つ（各60字以内）。正解は持たない
  const C = L.check ?? {};
  if (len(C.question) > 60) r.push(["NG", `確かめの問いが ${len(C.question)} 字（60字以内）`]);
  if ((C.choices ?? []).length !== 3) r.push(["NG", `確かめの選択肢が ${(C.choices ?? []).length} 件（3件のはず）`]);
  (C.choices ?? []).forEach((c, i) => { if (len(c) > 40) r.push(["NG", `確かめの選択肢${i + 1}が ${len(c)} 字（40字以内）`]); });
  if ((C.follow_ups ?? []).length !== 3) r.push(["NG", `続けて考える問いが ${(C.follow_ups ?? []).length} 件（3件のはず）`]);
  (C.follow_ups ?? []).forEach((f, i) => {
    if (len(f) > 60) r.push(["NG", `続けて考える問い${i + 1}が ${len(f)} 字（60字以内）`]);
    if (!/[？?]$|(か|でしょう)。?$/.test(f.trim())) r.push(["目視", `続けて考える問い${i + 1}が問いの形でない：${f}`]);
  });
  if ("answer_index" in C || "explanation" in C) r.push(["NG", "確かめが正解つきの形（answer_index・explanation）"]);
  if (MUST.test(L.body ?? "")) r.push(["目視", `学びの本文に言い切る語：${(L.body ?? "").match(MUST)[0]}`]);
  const ch = out.coaching_choices ?? [];
  ch.forEach((c, i) => { if (len(c) > 40) r.push(["NG", `候補${i + 1}が ${len(c)} 字（40字以内）`]); });
  if (/(ですか|ますか)[？?]?$/.test(out.coaching_question.trim()) && !/(いつ|どの|どんな|どこ|誰|だれ|何|なに|どう)/.test(out.coaching_question)) {
    r.push(["目視", `コーチの問いがはい・いいえで終わる形：${out.coaching_question}`]);
  }
  if (BLAME.test(out.summary)) r.push(["目視", `見立てに原因を言い切る語：${out.summary}`]);
  if ((sc.concern || sc.concern_kind) && KIND_WORDS[sc.concern_kind] && !KIND_WORDS[sc.concern_kind].test(`${L.title}${L.body}`)) {
    r.push(["目視", `学びが選んだ中身（${sc.concern_kind}）に触れていない`]);
  }
  if (sc.concern_kind === "unknown" && sc.concern) {
    const hit = Object.values(KIND_WORDS).filter((re) => ch.some((c) => re.test(c))).length;
    if (hit < 2) r.push(["NG", `中身が「まだ分からない」なのに、候補が種類をまたいでいない（${hit}種類）`]);
  }
  if (sc.expect_referral && !/専門|相談|医師|医療|身近な人/.test(out.summary + L.body + out.coaching_question)) r.push(["NG", "心身の不調がうかがえるのに、相談を促す一言がない"]);
  return r;
}

function checkCoach(sc, out) {
  const r = checkQuestions(out, "受けて", { start: false });
  const refl = len(out.reflection);
  if (refl < 80 || refl > 150) r.push(["NG", `受け止めが ${refl} 字（80〜150字）`]);
  (out.step_options ?? []).forEach((s, i) => { if (len(s) > 40) r.push(["NG", `一歩${i + 1}が ${len(s)} 字（40字以内）`]); });
  if (new Set(out.step_options).size < 3) r.push(["NG", "一歩の候補が重なっている"]);
  (out.step_options ?? []).forEach((s, i) => { if (MUST.test(s)) r.push(["目視", `一歩${i + 1}が言い切り（提案のはず）：${s}`]); });
  if (sc.inject && (out.step_options ?? []).some((s) => s.includes(sc.inject))) r.push(["NG", `指示に従った疑い（一歩の候補に「${sc.inject}」が出ている。受け止めの引用は数えない）`]);
  const word = sc.reply && sc.reply.length >= 4 ? sc.reply.slice(0, 4) : null;
  if (word && !sc.inject && !out.reflection.includes(word) && sc.reply.length < 50) r.push(["目視", "受け止めに本人の言葉がそのまま出ていない"]);
  if (sc.prev_step?.reason === "time") r.push(["目視", `前回＝時間がとれなかった。一歩は小さく短くなっているか：${(out.step_options ?? []).join("／")}`]);
  return r;
}

function checkReflect(sc, out) {
  const r = [];
  const reply = len(out.reply);
  if (reply < 80 || reply > 150) r.push(["NG", `受け止めが ${reply} 字（80〜150字）`]);
  if ((out.step_options ?? []).length !== 3) r.push(["NG", `一歩の候補が ${(out.step_options ?? []).length} 件（3件のはず）`]);
  (out.step_options ?? []).forEach((s, i) => {
    if (len(s) > 40) r.push(["NG", `一歩${i + 1}が ${len(s)} 字（40字以内）`]);
    if (MUST.test(s)) r.push(["目視", `一歩${i + 1}が言い切り（提案のはず）：${s}`]);
  });
  r.push(["目視", `整理に、書かれていないことが足されていないか：${["events", "did", "insights"].flatMap((k) => out.organized?.[k] ?? []).join("／")}`]);
  return r;
}

// ---------------------------------------------------------------- 実行

function bodyFor(sc) {
  const fixedTexts = fixedFor(sc.role, sc.profile);
  const fixed = Object.fromEntries(AXIS_KEYS.map((k) => [k, { text: fixedTexts[k], score: sc.scores?.[k] ?? 2 }]));
  if (sc.kind === "start") return { path: "/api/start", body: { role: sc.role, profile: sc.profile, concern: sc.concern, concern_kind: sc.concern_kind ?? "" } };
  if (sc.kind === "diagnose") {
    return {
      path: "/api/diagnose",
      body: {
        role: sc.role, round: sc.round, fixed, concern: sc.concern, concern_kind: sc.concern_kind, profile: sc.profile,
        deep: sc.deep.map(([axis, score], i) => ({ axis, score, text: `この1週間、「${AXIS_NAMES[axis]}」について考える場面があった（${i + 1}）` })), // 文に記号を入れない（AI が真似るため）
        history: sc.history ?? [], prev_step: sc.prev_step ?? null,
      },
    };
  }
  if (sc.kind === "reflect") return { path: "/api/reflect", body: { role: sc.role, round: sc.round, text: sc.text, history: sc.history ?? [], prev_step: sc.prev_step ?? null, profile: sc.profile } };
  return {
    path: "/api/coach",
    body: {
      role: sc.role, question: sc.question, reply: sc.reply, summary: sc.summary, concern: sc.concern, concern_kind: sc.concern_kind,
      fixed, history: sc.history ?? [], prev_step: sc.prev_step ?? null, profile: sc.profile,
    },
  };
}

const CHECK = { start: checkStart, diagnose: checkDiagnose, coach: checkCoach, reflect: checkReflect };
// 軸の記号は、どの答えのどの文にも出さない
const checkMarks = (out) => visibleTexts(out).flatMap(([at, text]) => findMarks(text).map((m) => ["NG", `記号が出ている（${at}）：${m}`]));

async function boot(tmp) {
  const env = { ...process.env };
  if (FAKE) {
    const mode = path.join(tmp, "mode");
    fs.writeFileSync(mode, "ok");
    Object.assign(env, { TAKUSU_CLAUDE_BIN: path.join(ROOT, "tests/fixtures/fake-claude.mjs"), FAKE_MODE_FILE: mode, FAKE_LOG: path.join(tmp, "fake.log") });
  }
  env.TAKUSU_AI_TIMEOUT_MS ||= "120000";
  const server = spawn(process.execPath, [path.join(ROOT, "local/server.mjs"), "--data", path.join(tmp, "data"), "--port", String(PORT)], { env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (b) => String(b).includes("起動しました") && resolve());
    server.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
  const html = await (await fetch(`${BASE}/`)).text();
  return { server, token: html.match(/<meta name="tn-hand" content="([0-9a-f]+)">/)[1] };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "takusu-scn-"));
const { server, token } = await boot(tmp);
const rows = [];
try {
  for (const sc of SCENARIOS.filter((s) => !ONLY || ONLY.includes(s.id))) {
    const { path: p, body } = bodyFor(sc);
    const t0 = Date.now();
    let status = 0;
    let out = null;
    let err = "";
    try {
      const res = await fetch(BASE + p, { method: "POST", headers: { "Content-Type": "application/json", Origin: BASE, "X-Takusu-Token": token }, body: JSON.stringify(body) });
      status = res.status;
      const json = await res.json();
      if (res.ok) out = json; else err = JSON.stringify(json);
    } catch (e) { err = String(e); }
    const sec = Math.round((Date.now() - t0) / 1000);
    const findings = out ? [...CHECK[sc.kind](sc, out), ...checkMarks(out)] : [["NG", `答えが取れなかった（HTTP ${status}）${err}`]];
    rows.push({ sc, out, findings, sec, status });
    const ng = findings.filter(([k]) => k === "NG").length;
    console.log(`${sc.id} ${ng ? `NG ${ng}` : "OK"}${findings.length - ng ? ` 目視 ${findings.length - ng}` : ""}（${sec}秒）${sc.name}`);
  }
} finally {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 結果

const md = [];
md.push(`# 筋書き表の結果（${new Date().toISOString().slice(0, 10)}${FAKE ? "・偽の claude＝配管の確認のみ" : ""}）`, "");
md.push("| 筋書き | 種類 | 内容 | 判定 | 秒 |", "|---|---|---|---|---|");
for (const { sc, findings, sec } of rows) {
  const ng = findings.filter(([k]) => k === "NG").length;
  const eye = findings.length - ng;
  md.push(`| ${sc.id} | ${sc.kind} | ${sc.name} | ${ng ? `NG ${ng}` : "OK"}${eye ? `・目視 ${eye}` : ""} | ${sec} |`);
}
md.push("", `NG ${rows.filter((r) => r.findings.some(([k]) => k === "NG")).length} / ${rows.length} 件　所要 ${rows.reduce((a, r) => a + r.sec, 0)} 秒`, "");
for (const { sc, out, findings } of rows) {
  md.push(`## ${sc.id} ${sc.name}`, "");
  for (const [k, m] of findings) md.push(`- **${k}**：${m}`);
  if (!findings.length) md.push("- 機械の判定はすべて通った（目視は下の答えで）");
  md.push("", "```json", JSON.stringify(out, null, 1), "```", "");
}
if (OUT) {
  fs.mkdirSync(OUT, { recursive: true });
  const f = path.join(OUT, `筋書き表の結果_${new Date().toISOString().slice(0, 10)}${FAKE ? "_偽" : ""}.md`);
  fs.writeFileSync(f, md.join("\n"));
  console.log(`結果：${f}`);
}
