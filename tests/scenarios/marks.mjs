// 相手が読む文に、軸の記号（A〜D）や「A=3」「深掘り=4」のような書き方が出ていないかを見る。
// 画面には記号の説明が無いので、出ると読めない。軸の名前と「2点」は出てよい。

// 仮の名前（Aさん・B社）と用紙（A4用紙）は記号に数えない
const LETTER = /(?<![A-Za-zＡ-Ｚａ-ｚ0-9])[A-DＡ-Ｄ](?![A-Za-zＡ-Ｚａ-ｚ]|さん|くん|君|氏|様|社|[34](?:用紙|サイズ|判|[0-9一]枚))/g;
const EQUALS = /[=＝]\s*[1-4](?![0-9])/g;
const COLON = /(?:深掘り|推移|任される|決まるか|動くか|共有|判断|自走)[^\s、。:：]{0,4}[:：]\s*[1-4](?![0-9])/g; // 「例：1週間だけ」は拾わない

export function findMarks(text) {
  const s = String(text ?? "");
  return [LETTER, EQUALS, COLON].flatMap((re) => [...s.matchAll(re)].map((m) => s.slice(Math.max(0, m.index - 8), m.index + m[0].length + 6)));
}

// AI の答えのうち、相手が読む文を [場所, 文] で集める。軸の欄（axis）は画面が名前に直すので見ない
export function visibleTexts(out, at = "") {
  if (typeof out === "string") return [[at, out]];
  if (!out || typeof out !== "object") return [];
  return Object.entries(out).filter(([k]) => k !== "axis").flatMap(([k, v]) => visibleTexts(v, at ? `${at}.${k}` : k));
}
