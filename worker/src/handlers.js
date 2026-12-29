// 託すノートの4つの道（1回目の問い・診断と教材・3分コーチング・振り返りだけの回）の中身。
// 入力の検証・AI に渡す本文の組み立て・出力の検証だけを持ち、AI の呼び方と回数の数え方は外から受け取る。
// 公開の中継（index.js・Anthropic API）と手元の入口（local/server.mjs・claude -p）の両方が使う。

import {
  COACH_SCHEMA, DIAGNOSE_SCHEMA, REFLECT_SCHEMA, START_SCHEMA, coachSystem, diagnoseSystem, reflectSystem, startContent, startSystem,
} from "./prompts.js";
import { REFLECT_ITEMS_MAX, REFLECT_ITEM_MAX, REFLECT_TEXT_MAX, isMissReason, missDetail, stepMiss } from "../../docs/core.js";
import { profileText, validateProfile } from "../../docs/profile.js";
import { AXIS_NAMES, CONCERN_KINDS, STEP_MISS_REASONS, STEP_NOTE_MAX, fixedFor } from "../../docs/questions.js";

const AXIS_KEYS = ["A", "B", "C", "D"];

export class InputError extends Error {}
export class OutputError extends Error {}

// ai(system, content, schema, maxTokens) → 出力の JSON
// count(name) → 回数を1つ足す（成功したときだけ呼ぶ）
export function makeHandlers({ ai, count = async () => {} }) {
  return {
    "/api/start": (body) => start(body, ai, count),
    "/api/diagnose": (body) => diagnose(body, ai, count),
    "/api/coach": (body) => coach(body, ai, count),
    "/api/reflect": (body) => reflect(body, ai, count),
  };
}

// ---------------------------------------------------------------- 1回目の問い（プロフィールから）

async function start(body, ai, count) {
  const role = checkRole(body.role);
  const profile = checkProfile(body.profile, role);
  const concern = checkText(body.concern ?? "", 400, "concern");
  const kind = checkKind(body.concern_kind);
  const content = startContent(profileText(profile, role), fixedFor(role, profile), concern, kind);
  const out = await ai(startSystem(role), content, START_SCHEMA, 3000);
  if (!validQuestions(out, START_DEEP_COUNT)) throw new OutputError("start shape");
  await count("rounds_profiled");
  return out;
}

// ---------------------------------------------------------------- 診断と教材

async function diagnose(body, ai, count) {
  const role = checkRole(body.role);
  const round = checkInt(body.round, 1, 100, "round");
  const fixed = checkFixed(body.fixed);
  const deep = checkList(body.deep, 8, (d) => ({
    axis: checkAxis(d.axis),
    text: checkText(d.text, 120, "deep.text"),
    score: checkInt(d.score, 1, 4, "deep.score"),
  }));
  const concern = checkText(body.concern ?? "", 400, "concern");
  const kind = checkKind(body.concern_kind);
  const history = checkHistory(body.history);
  const prev = checkPrev(body.prev_step);
  const profile = body.profile == null ? null : checkProfile(body.profile, role);

  const lines = [
    ...profileBlock(profile, role),
    `回：${round} 回目`,
    "",
    "<history>",
    history.length ? history.map(fmtHistory).join("\n") : "（初回）",
    "</history>",
    "",
    "<answers>",
    "推移用の4問：",
    // 軸は記号でなく名前で渡す（「A=3」のように渡すと、見立ての文にもそのまま出てくる）
    ...AXIS_KEYS.map((k) => `- ${AXIS_NAMES[k]}：${fixed[k].text} → ${fixed[k].score}点`),
    "深掘りの問い：",
    ...deep.map((d) => `- ${AXIS_NAMES[d.axis]}：${d.text} → ${d.score}点`),
    prev ? fmtPrev(prev) : "",
    "</answers>",
    "",
    ...concernBlock(concern, kind),
  ];

  const raw = await ai(diagnoseSystem(role), lines.join("\n"), DIAGNOSE_SCHEMA, 6000);
  // 指示は2〜3個だが、AI が4つ返すことがあり（中身が「まだ分からない」で、4つの種類を1つずつ挙げる）、見立てごと捨てていた。
  // 空でない先頭の3つに切って通す
  const out = Array.isArray(raw?.coaching_choices) ? { ...raw, coaching_choices: raw.coaching_choices.filter(filled).slice(0, 3) } : raw;
  if (!validDiagnosis(out)) throw new OutputError("diagnose shape");

  await count("rounds_started");
  if (round >= 2) await count("rounds_returning");
  if (prev?.done === true) await count("step_done");
  if (prev?.done === false) await count("step_not_done");
  return out;
}

// ---------------------------------------------------------------- 3分コーチング

async function coach(body, ai, count) {
  const role = checkRole(body.role);
  const question = checkText(body.question, 300, "question");
  const reply = checkText(body.reply, 800, "reply");
  const summary = checkText(body.summary ?? "", 600, "summary");
  const concern = checkText(body.concern ?? "", 400, "concern");
  const kind = checkKind(body.concern_kind);
  const fixed = checkFixed(body.fixed);
  const history = checkHistory(body.history);
  const prev = checkPrev(body.prev_step);
  const profile = body.profile == null ? null : checkProfile(body.profile, role);

  const content = [
    ...profileBlock(profile, role),
    "<history>",
    history.length ? history.map(fmtHistory).join("\n") : "（初回）",
    prev ? fmtPrev(prev) : "",
    `今回の見立て：${summary}`,
    "推移用の4問：",
    ...AXIS_KEYS.map((k) => `- ${k}「${AXIS_NAMES[k]}」：${fixed[k].text} → ${fixed[k].score}点`), // 例を A〜D の欄で返してもらうので、記号も添える
    "</history>",
    "",
    ...concernBlock(concern, kind),
    "",
    `<question>${question}</question>`,
    "",
    "<reply>",
    reply,
    "</reply>",
  ].join("\n");

  const raw = await ai(coachSystem(role), content, COACH_SCHEMA, 4000);
  // 指示は3つだが、AI が4つ返すことがあり、そのたびに1周が止まっていた。空でない先頭の3つに切って通す
  const out = Array.isArray(raw?.step_options) ? { ...raw, step_options: raw.step_options.filter(filled).slice(0, 3) } : raw;
  if (!validCoaching(out)) throw new OutputError("coach shape");
  await count("rounds_completed");
  return out;
}

// ---------------------------------------------------------------- 振り返りだけの回

async function reflect(body, ai, count) {
  const role = checkRole(body.role);
  const round = checkInt(body.round, 2, 100, "round"); // 1回目は振り返る前回が無い
  const text = checkText(body.text, REFLECT_TEXT_MAX, "text");
  if (!text) throw new InputError("text が空です");
  const history = checkHistory(body.history);
  const prev = checkPrev(body.prev_step);
  const profile = body.profile == null ? null : checkProfile(body.profile, role);

  const content = [
    ...profileBlock(profile, role),
    `回：${round} 回目`,
    "",
    "<history>",
    history.length ? history.map(fmtHistory).join("\n") : "（初回）",
    prev ? fmtPrev(prev) : "",
    "</history>",
    "",
    "<reflection>",
    text,
    "</reflection>",
  ].join("\n");

  const raw = await ai(reflectSystem(role), content, REFLECT_SCHEMA, 3000);
  const out = clipReflectOut(raw);
  if (!validReflection(out)) throw new OutputError("reflect shape");
  await count("rounds_short");
  if (prev?.done === true) await count("step_done");
  if (prev?.done === false) await count("step_not_done");
  return out;
}

// AI は件数と長さを守らないことがあるので、空でないものを先頭から切って通す（候補は3つ・整理は各5件・80字）
function clipReflectOut(raw) {
  if (!raw || typeof raw !== "object") return raw;
  const o = raw.organized;
  const list = (v) => (Array.isArray(v) ? v.filter(filled).slice(0, REFLECT_ITEMS_MAX).map((t) => t.trim().slice(0, REFLECT_ITEM_MAX)) : v);
  return {
    ...raw,
    step_options: Array.isArray(raw.step_options) ? raw.step_options.filter(filled).slice(0, 3) : raw.step_options,
    organized: o && typeof o === "object" ? { events: list(o.events), did: list(o.did), insights: list(o.insights) } : o,
  };
}

// ---------------------------------------------------------------- AI の出力の形

const filled = (v) => typeof v === "string" && v.trim() !== "";

export function validDiagnosis(out) {
  const n = out?.coaching_choices?.length;
  // 今日の学びの確かめは、正解の無い問い：問い・選択肢3つ・選んだ人が続けて考える問い3つ
  const check = out?.lesson?.check;
  return out?.axis_notes?.length === 4 && filled(check?.question) &&
    check.choices?.length === 3 && check.choices.every(filled) &&
    check.follow_ups?.length === 3 && check.follow_ups.every(filled) && filled(out.coaching_question) &&
    n >= 2 && n <= 3 && out.coaching_choices.every(filled);
}

export function validReflection(out) {
  return out?.step_options?.length === 3 && filled(out.reply) &&
    ["events", "did", "insights"].every((k) => Array.isArray(out.organized?.[k]));
}

export function validCoaching(out) {
  return out?.step_options?.length === 3 && filled(out.reflection) && validQuestions(out);
}

// 次の深掘り（コーチングの後は6問、1回目の /api/start は START_DEEP_COUNT 問）と推移4問の例
export const START_DEEP_COUNT = 3;
export function validQuestions(out, count = 6) {
  return out?.next_questions?.length === count &&
    out.next_questions.every((q) => AXIS_KEYS.includes(q?.axis) && filled(q.text)) &&
    AXIS_KEYS.every((k) => filled(out.fixed_examples?.[k]));
}

// ---------------------------------------------------------------- 入力の検証

function checkRole(v) {
  if (v !== "ceo" && v !== "leader") throw new InputError("role は ceo か leader です");
  return v;
}
function checkAxis(v) {
  if (!AXIS_KEYS.includes(v)) throw new InputError("axis は A〜D です");
  return v;
}
function checkInt(v, min, max, name) {
  if (!Number.isInteger(v) || v < min || v > max) throw new InputError(`${name} は ${min}〜${max} の整数です`);
  return v;
}
function checkText(v, max, name) {
  if (typeof v !== "string") throw new InputError(`${name} は文字列です`);
  if (v.length > max) throw new InputError(`${name} は ${max} 文字までです`);
  return v.trim();
}
function checkDone(v) {
  if (v === true || v === false || v === null) return v;
  throw new InputError("prev_step.done は true / false / null です");
}
// 前回の一歩。理由と一言は、やれなかったときだけ渡す（やれた・未回答なら捨てる）。候補にない理由と長すぎる一言は断る
function checkPrev(v) {
  if (!v) return null;
  const done = checkDone(v.done);
  return { text: checkText(v.text, 80, "prev_step.text"), done, ...checkMiss(done, v.reason, v.note, "prev_step") };
}
function checkMiss(done, reason, note, name) {
  if (reason != null && reason !== "" && !isMissReason(reason)) throw new InputError(`${name}.reason の選択肢が違います`);
  if (note != null) checkText(note, STEP_NOTE_MAX, `${name}.note`);
  return stepMiss(done, reason, note);
}
function fmtPrev(prev) {
  const done = prev.done === true ? "やれた" : prev.done === false ? "やれなかった" + missDetail(prev) : "未回答";
  return `前回の一歩「${prev.text}」→ ${done}`;
}
function checkList(v, max, fn) {
  if (!Array.isArray(v) || v.length > max) throw new InputError(`一覧は ${max} 件までです`);
  return v.map(fn);
}
function checkFixed(v) {
  if (!v || typeof v !== "object") throw new InputError("fixed がありません");
  const out = {};
  for (const k of AXIS_KEYS) {
    out[k] = { text: checkText(v[k]?.text, 120, `fixed.${k}.text`), score: checkInt(v[k]?.score, 1, 4, `fixed.${k}.score`) };
  }
  return out;
}
function checkProfile(v, role) {
  const p = validateProfile(v, role);
  if (!p) throw new InputError("profile の形か選択肢が違います");
  return p;
}
// 引っかかりの中身。文章がなくても、選んであれば AI に渡す（はじめに「種類だけ」選ぶ使い方のため）
function checkKind(v) {
  if (v != null && v !== "" && (typeof v !== "string" || !Object.hasOwn(CONCERN_KINDS, v))) throw new InputError("concern_kind の選択肢が違います");
  return v || "";
}
// 文章があって中身を選んでいないときは「まだ分からない」として渡す。文章も中身もなければ中身は出さない
function concernBlock(concern, kind) {
  const lines = ["<concern>", concern || "（記入なし）", "</concern>"];
  if (concern || kind) lines.push("<concern_kind>", CONCERN_KINDS[kind || "unknown"], "</concern_kind>");
  return lines;
}
function profileBlock(profile, role) {
  return profile ? ["<profile>", profileText(profile, role), "</profile>", ""] : [];
}
// これまでの記録には、やれなかった理由（候補）だけを添える。一言は前回の分だけ prev_step で渡す
function checkHistory(v) {
  return checkList(v ?? [], 24, (h) => {
    const step_done = checkDone(h.step_done ?? null);
    const short = h.kind === "short"; // 振り返りだけの回は点数を持たず、気づきを1つ添える
    return {
      round: checkInt(h.round, 1, 100, "history.round"),
      date: checkText(h.date ?? "", 10, "history.date"),
      ...(short
        ? { kind: "short", insight: checkText(h.insight ?? "", REFLECT_ITEM_MAX, "history.insight") }
        : { scores: Object.fromEntries(AXIS_KEYS.map((k) => [k, checkInt(h.scores?.[k], 1, 4, "history.scores")])) }),
      step: checkText(h.step ?? "", 80, "history.step"),
      step_done,
      reason: checkMiss(step_done, h.step_reason, null, "history").reason,
    };
  });
}
function fmtHistory(h) {
  const scores = h.kind === "short" ? "振り返りの回（点数なし）" : AXIS_KEYS.map((k) => `${AXIS_NAMES[k]} ${h.scores[k]}点`).join("、");
  const done = h.step_done === true ? "やれた"
    : h.step_done === false ? `やれなかった${h.reason ? `（${STEP_MISS_REASONS[h.reason]}）` : ""}` : "未確認";
  const line = `- ${h.round}回目（${h.date}）${scores}／一歩「${h.step}」→ ${done}`;
  return h.insight ? `${line}\n　気づき：${h.insight}` : line;
}
