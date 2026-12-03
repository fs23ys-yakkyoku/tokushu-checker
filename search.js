// 検索と「同じ処方の相手薬」判定（画面に依存しない部分）。
// 薬の情報は原本（添付文書XMLが根拠）の文字だけを使い、薬の知識で補わない。
(function (root) {
  "use strict";

  const INTERACTION_KINDS = ["併用薬の減量", "併用で用法変更", "服用間隔"];
  const MIN_TOKEN = 2;     // これより短い語は検索しない（1文字だと当たりすぎるため）
  const MIN_PARTNER = 3;   // 相手薬の判定に使う名前の最短の長さ（短い名前の誤判定を防ぐ）

  // 全角／半角、ひらがな／カタカナ、大文字／小文字を区別しない形にする
  function norm(s) {
    if (!s) return "";
    s = String(s).normalize("NFKC").toLowerCase();
    s = s.replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
    s = s.replace(/[‐‑‒–—―−\-]/g, "-");
    return s;
  }
  // 照合用：さらに空白・ハイフン・中黒を外す（「アスパラ－ＣＡ」を「あすぱらca」でも当てる）
  function key(s) {
    return norm(s).replace(/[\s\-・･]/g, "");
  }

  // 品名の検索キー：そのまま／先頭の〔〕を外したもの
  function productKeys(name) {
    const n = norm(name);
    const out = new Set([key(n)]);
    const m = n.match(/^〔[^〕]*〕(.+)$/);
    if (m) out.add(key(m[1]));
    return [...out].filter(Boolean);
  }
  // 成分名の検索キー：そのまま／先頭の「L-」「dl-」などを外したもの
  function ingredientKeys(name) {
    const n = norm(name);
    if (!n) return [];
    const out = new Set([key(n)]);
    const m = n.match(/^[a-z]{1,3}-(.+)$/);
    if (m) out.add(key(m[1]));
    return [...out].filter(Boolean);
  }

  // 成分名の末尾の塩・水和物の語（文字の形だけで外す）
  const SALT_RE = /(一水和物|二水和物|三水和物|水和物|塩酸塩|臭化水素酸塩|硫酸塩|メシル酸塩|マレイン酸塩|酒石酸塩|フマル酸塩|ベシル酸塩|酢酸塩|クエン酸塩|リン酸塩|コハク酸塩|トシル酸塩|乳酸塩|カリウム|ナトリウム|カルシウム|マグネシウム)+$/;
  // 品名の剤形・規格が始まる位置（ここより前を品名の本体とみなす）
  const FORM_RE = /(錠|カプセル|散|細粒|顆粒|ドライシロップ|シロップ|内用液|内服液|液|配合|od|テープ|パップ|軟膏|クリーム|ゲル|ローション|点眼|点鼻|注|吸入|坐剤|舌下|徐放|貼付|「|\(|[0-9])/;

  // 相手薬の判定に使う名前（成分名・品名から作る）
  function partnerNames(row, matchedProducts) {
    const names = new Set();
    for (const part of norm(row["成分名"]).split(/[・、／/]/)) {
      const k = key(part);
      if (k) names.add(k);
      const base = key(part.replace(SALT_RE, ""));
      if (base) names.add(base);
    }
    for (const p of matchedProducts) {
      const n = norm(p).replace(/^〔[^〕]*〕/, "");
      names.add(key(n));
      const i = n.search(FORM_RE);
      if (i > 0) names.add(key(n.slice(0, i)));
    }
    return [...names].filter((x) => x.length >= MIN_PARTNER);
  }

  // データの下ごしらえ
  function buildIndex(rows) {
    const products = new Map();     // 品名 -> [検索キー]
    const ingredients = new Map();  // 成分名 -> [検索キー]
    rows.forEach((r, i) => {
      r._id = i;
      r._text = key([r["条件"], r["要約"], r["原文"]].join(" "));
      for (const p of r["採用品"]) if (!products.has(p)) products.set(p, productKeys(p));
      if (r["成分名"] && !ingredients.has(r["成分名"])) ingredients.set(r["成分名"], ingredientKeys(r["成分名"]));
    });
    return { rows, products, ingredients };
  }

  // 入力を語に分ける（スペース・改行区切り）。同じ語の重複は1つにする
  function tokenize(input) {
    const seen = new Set();
    const out = [];
    for (const t of String(input || "").split(/[\s　]+/)) {
      if (!t) continue;
      const k = key(t);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ text: t, key: k });
    }
    return out;
  }

  // 1つの語で検索する
  function searchToken(index, tok) {
    if (tok.key.length < MIN_TOKEN) return { tooShort: true, groups: [], rows: [] };
    const prodHit = new Set();
    for (const [name, keys] of index.products) if (keys.some((k) => k.startsWith(tok.key))) prodHit.add(name);
    const ingHit = new Set();
    for (const [name, keys] of index.ingredients) if (keys.some((k) => k.startsWith(tok.key))) ingHit.add(name);

    const groups = new Map();
    const hitRows = [];
    for (const r of index.rows) {
      const byProd = r["採用品"].filter((p) => prodHit.has(p));
      const byIng = r["成分名"] && ingHit.has(r["成分名"]);
      if (!byProd.length && !byIng) continue;
      const matched = byProd.length ? byProd : r["採用品"].slice();
      const gk = matched.join("、");
      if (!groups.has(gk)) groups.set(gk, { products: matched, rows: [] });
      groups.get(gk).rows.push(r);
      hitRows.push({ row: r, matched });
    }
    return { tooShort: false, groups: [...groups.values()], rows: hitRows };
  }

  // まとめて検索し、同じ処方の中の相手薬を判定する
  function searchAll(index, input) {
    const tokens = tokenize(input);
    const results = tokens.map((t) => ({ token: t, ...searchToken(index, t) }));
    // 語ごとの「相手薬の判定に使う名前」
    const namesByToken = results.map((res) => {
      const s = new Set();
      for (const h of res.rows) for (const n of partnerNames(h.row, h.matched)) s.add(n);
      return s;
    });
    const highlights = [];
    results.forEach((res, ti) => {
      res.partners = new Map(); // row._id -> [{token, name}]
      for (const h of res.rows) {
        const r = h.row;
        if (!INTERACTION_KINDS.includes(r["種類"])) continue;
        const found = [];
        results.forEach((other, oi) => {
          if (oi === ti) return;
          for (const n of namesByToken[oi]) {
            if (r._text.includes(n)) { found.push({ token: other.token.text, name: n }); break; }
          }
        });
        if (found.length) {
          res.partners.set(r._id, found);
          highlights.push({ token: res.token, row: r, matched: h.matched, partners: found });
        }
      }
    });
    return { tokens, results, highlights };
  }

  const api = { norm, key, tokenize, buildIndex, searchToken, searchAll, partnerNames, INTERACTION_KINDS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CheckerSearch = api;
})(typeof window !== "undefined" ? window : globalThis);
