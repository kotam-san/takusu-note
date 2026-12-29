// 筋書き表の判定のうち、相手が読む文に軸の記号が出ていないかを見る部分（tests/scenarios/marks.mjs）の試験。AI は呼ばない。
import { test } from "node:test";
import assert from "node:assert/strict";
import { findMarks, visibleTexts } from "./scenarios/marks.mjs";

test("記号を見つける：A=3・Dは3・(A:3)・深掘り=4 のような書き方と、文の中の A〜D", () => {
  for (const s of ["A=3 と低めです", "Dは3でした", "見ていられる(A:3)一方", "A・B・Cは3点前後", "Bだけ2から1に", "不在時の判断（B）", "軸Cから考えます", "Ｄ＝１です", "深掘り=4 でした", "深掘り：4", "深掘り＝４", "深掘り：４、", "ABはともに3点", "Ａ＝３"]) {
    assert.notDeepEqual(findMarks(s), [], s);
  }
});

test("記号でないものは拾わない：軸の名前と点、仮の名前、用紙、時刻、英単語", () => {
  for (const s of ["任せる・任されるは2点でした", "深掘りの1問は3点です", "Aさんに見積を任せた", "B社との商談", "A4用紙1枚にまとめる", "朝9:30の朝会", "10:15に集まる", "PDCAを回す", "AIに聞く", "Dropboxで共有", "例：月曜の朝会", "例：1週間だけ任せる", "数字と方向の共有：3点", "判断：1週間は任せる", "共有：1人ずつ話す", "A/Bテストを試す", "ABテスト"]) {
    assert.deepEqual(findMarks(s), [], s);
  }
});

test("見る範囲：相手が読む文をすべて集め、軸の欄（axis）だけ外す", () => {
  const out = { summary: "見立て", axis_notes: [{ axis: "A", note: "所見" }], fixed_examples: { A: "例：朝会" }, step_options: ["一歩"] };
  assert.deepEqual(visibleTexts(out), [["summary", "見立て"], ["axis_notes.0.note", "所見"], ["fixed_examples.A", "例：朝会"], ["step_options.0", "一歩"]]);
});
