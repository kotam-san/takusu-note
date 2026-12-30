// claude -p に渡す答えの形を平らにし、返ってきた答えを元の形に戻す。
// 入れ子の中にもう1つ入れ子がある形（見立ての lesson.check）だと、AI がその手前で壊れた JSON を書き、
// やり直しても同じ所で壊れることがあるため（#59）。一覧（array）の中はそのまま渡す。

const SEP = "__";
const isObject = (p) => p?.type === "object" && p.properties;

export function flattenSchema(schema) {
  const properties = {};
  const required = [];
  for (const [key, p] of Object.entries(schema.properties)) {
    const must = schema.required?.includes(key);
    if (!isObject(p)) {
      properties[key] = p;
      if (must) required.push(key);
      continue;
    }
    const inner = flattenSchema(p);
    for (const [k, v] of Object.entries(inner.properties)) properties[key + SEP + k] = v;
    if (must) required.push(...inner.required.map((k) => key + SEP + k));
  }
  return { type: "object", properties, required, additionalProperties: false };
}

// 欠けた項目は足さない（形の確かめは handlers.js がする）
export function unflatten(schema, flat, prefix = "") {
  const out = {};
  for (const [key, p] of Object.entries(schema.properties)) {
    const at = prefix + key;
    if (isObject(p)) {
      const inner = unflatten(p, flat, at + SEP);
      if (Object.keys(inner).length) out[key] = inner;
    } else if (Object.hasOwn(flat, at)) out[key] = flat[at];
  }
  return out;
}
