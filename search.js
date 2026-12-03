// 検索と「同じ処方の相手薬」判定（画面に依存しない部分）。
// 薬の情報は原本（添付文書XMLが根拠）と採用品一覧の文字だけを使い、薬の知識で補わない。
(function (root) {
  "use strict";

  const INTERACTION_KINDS = ["併用薬の減量", "併用で用法変更", "服用間隔"];
  const MIN_TOKEN = 2;     // これより短い語は検索しない（1文字だと当たりすぎるため）
  const MIN_PARTNER = 3;   // 相手薬の判定に使う名前の最短の長さ（短い名前の誤判定を防ぐ）
  // 採用品一覧の「処理」：照合済み（表にない品目は「特殊条件なし」と言ってよい）
  const CHECKED = ["既存", "該当なし", "追加済み"];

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
  // 品名を突き合わせる形：会社名の「」・（医療用）（調剤用）・先頭の〔〕を外す
  // （表の品名は「アジルサルタン錠１０ｍｇ」、採用品一覧は「アジルサルタン錠１０ｍｇ「武田テバ」」のように違うため）
  function canon(s) {
    return key(norm(s).replace(/「[^」]*」/g, "").replace(/\((医療用|調剤用)\)/g, "").replace(/^〔[^〕]*〕/, ""));
  }

  // 品名の検索キー：そのまま／先頭の〔〕・規格・漢方の会社名を外したもの
  function productKeys(name) {
    const n = norm(name);
    const out = new Set([key(n)]);
    let m = n.match(/^〔[^〕]*〕(.+)$/);
    if (m) out.add(key(m[1]));
    m = n.match(/^[0-9.]+(?:mg|g|μg|%)(.+)$/);        // 「２ｍｇセルシン錠」
    if (m) out.add(key(m[1]));
    m = n.match(/^(?:ツムラ|クラシエ)の?(.+)$/);      // 「ツムラ葛根湯…」
    if (m) out.add(key(m[1]));
    return [...out].filter(Boolean);
  }
  // 成分名の検索キー：そのまま／先頭の「L-」「dl-」などを外したもの（「・」でつながった配合剤は1つずつも）
  function ingredientKeys(name) {
    const out = new Set();
    for (const part of [name, ...String(name || "").split("・")]) {
      const n = norm(part);
      if (!n) continue;
      out.add(key(n));
      const m = n.match(/^[a-z]{1,3}-(.+)$/);
      if (m) out.add(key(m[1]));
    }
    return [...out].filter(Boolean);
  }

  // 成分名の末尾の塩・水和物の語（文字の形だけで外す）
  const SALT_RE = /(一水和物|二水和物|三水和物|水和物|塩酸塩|臭化水素酸塩|硫酸塩|メシル酸塩|マレイン酸塩|酒石酸塩|フマル酸塩|ベシル酸塩|酢酸塩|クエン酸塩|リン酸塩|コハク酸塩|トシル酸塩|乳酸塩|カリウム|ナトリウム|カルシウム|マグネシウム)+$/;
  // 品名の剤形・規格が始まる位置（ここより前を品名の本体とみなす）
  const FORM_RE = /(錠|カプセル|散|細粒|顆粒|ドライシロップ|シロップ|内用液|内服液|液|配合|od|テープ|パップ|軟膏|クリーム|ゲル|ローション|点眼|点鼻|注|吸入|坐剤|舌下|徐放|貼付|「|\(|[0-9])/;

  // 成分名から作る、相手薬の判定用の名前（塩・水和物を外した形も）
  function ingNames(text) {
    const out = new Set();
    for (const part of norm(text).split(/[・、／/]/)) {
      const k = key(part);
      if (k) out.add(k);
      const b = key(part.replace(SALT_RE, ""));
      if (b) out.add(b);
    }
    return out;
  }
  // 品名から作る、相手薬の判定用の名前（品名の本体＝剤形・規格より前）
  function prodNames(p) {
    const out = new Set();
    const n = norm(p).replace(/^〔[^〕]*〕/, "").replace(/^[0-9.]+(?:mg|g|μg|%)/, "");
    out.add(key(n));
    const i = n.search(FORM_RE);
    if (i > 0) out.add(key(n.slice(0, i)));
    return out;
  }
  // 名前が文中に出てくるか。ただし直後が「以外」のもの（「アスピリン以外の…」）は数えない
  function mentions(text, name) {
    for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
      if (!text.startsWith("以外", i + name.length)) return true;
    }
    return false;
  }

  // 行の中身が同じかを見る鍵（品名以外のすべて）
  function sameKey(r) {
    return JSON.stringify([r["種類"], r["条件"], r["要約"], r["原文"], r["欄"], r["成分名"], r["薬効分類"],
      r["小分類"], r["手術・検査関連"], r["効果判定"], r["EP"], r["状態"]]);
  }

  // データの下ごしらえ。products（採用品一覧）は無くても動く（古いデータのとき）
  function buildIndex(rows, products) {
    const rowCanon = new Set();
    const rowIng = new Map();        // 品名(canon) -> 表の成分名
    const prodKeys = new Map();      // 表の品名 -> [検索キー]
    const ingKeys = new Map();       // 表の成分名 -> [検索キー]
    rows.forEach((r, i) => {
      r._id = i;
      // 相手薬は「条件」と「要約」で見る（原文は使わない）。その薬自身の成分名は除く
      r._text = key([r["条件"], r["要約"]].join(" "));
      r._own = ingNames(r["成分名"]);
      for (const p of r["採用品"]) {
        rowCanon.add(canon(p));
        if (r["成分名"]) rowIng.set(canon(p), r["成分名"]);
        if (!prodKeys.has(p)) prodKeys.set(p, productKeys(p));
      }
      if (r["成分名"] && !ingKeys.has(r["成分名"])) ingKeys.set(r["成分名"], ingredientKeys(r["成分名"]));
    });
    let master = null;
    if (Array.isArray(products)) {
      const canonList = [...rowCanon].filter((x) => x.length >= 4);
      master = products.map((p) => {
        const c = canon(p["品名"]);
        const ings = new Set(p["成分名"] || []);
        if (rowIng.has(c)) ings.add(rowIng.get(c));
        const m = {
          name: p["品名"], status: p["処理"], ings: [...ings],
          // 表に同じ品目があるか（会社名「」の違いを外して比べる。漢方は先頭の会社名の違いも許す）
          hasRows: rowCanon.has(c) || canonList.some((x) => c.endsWith(x)),
        };
        m.keys = [...new Set([...productKeys(m.name), ...m.ings.flatMap(ingredientKeys)])];
        return m;
      });
    }
    return { rows, products: prodKeys, ingredients: ingKeys, master };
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

  // 1つの語で検索する。excluded は「処方にない」として外した品名
  function searchToken(index, tok, excluded) {
    const ex = excluded || new Set();
    if (tok.key.length < MIN_TOKEN) return { tooShort: true, groups: [], rows: [], master: [] };
    const prodHit = new Set();
    for (const [name, keys] of index.products) if (!ex.has(name) && keys.some((k) => k.startsWith(tok.key))) prodHit.add(name);
    const ingHit = new Set();
    for (const [name, keys] of index.ingredients) if (keys.some((k) => k.startsWith(tok.key))) ingHit.add(name);

    // 中身がまったく同じ行（例：アジルサルタン錠とOD錠で、別の行に同じ文）は1回にまとめ、品名を並べる。
    // 成分名・原文・EP・状態まで同じものだけをまとめる（文は1文字も変えない）
    const entries = new Map();   // 中身 -> { row, products }
    const hitRows = [];
    for (const r of index.rows) {
      const byProd = r["採用品"].filter((p) => prodHit.has(p));
      const byIng = r["成分名"] && ingHit.has(r["成分名"]);
      if (!byProd.length && !byIng) continue;
      const matched = (byProd.length ? byProd : r["採用品"]).filter((p) => !ex.has(p));
      if (!matched.length) continue;
      hitRows.push({ row: r, matched });
      const dk = sameKey(r);
      if (!entries.has(dk)) entries.set(dk, { row: r, products: [] });
      const e = entries.get(dk);
      for (const p of matched) if (!e.products.includes(p)) e.products.push(p);
    }
    const groups = new Map();
    for (const e of entries.values()) {
      const gk = e.products.join("、");
      if (!groups.has(gk)) groups.set(gk, { products: e.products, rows: [], ings: [] });
      const g = groups.get(gk);
      g.rows.push(e.row);
      if (e.row["成分名"] && !g.ings.includes(e.row["成分名"])) g.ings.push(e.row["成分名"]);
    }
    const master = index.master ? index.master.filter((m) => m.keys.some((k) => k.startsWith(tok.key))) : [];
    return { tooShort: false, groups: [...groups.values()], rows: hitRows, master };
  }

  // 語ごとの結果の種類
  //   hit：注意がある／none：照合済みの採用品で特殊条件なし／pending：採用品だが未確認
  //   unknown：採用品に該当なし／nomaster：採用品一覧がない（古いデータ）ので見分けられない／short：短すぎる
  function classify(index, res, ex) {
    if (res.tooShort) return "short";
    if (res.rows.length) return "hit";
    if (!index.master) return "nomaster";
    const vis = res.master.filter((m) => !ex.has(m.name));
    if (!vis.length) return "unknown";
    return vis.every((m) => CHECKED.includes(m.status)) ? "none" : "pending";
  }

  // まとめて検索し、同じ処方の中の相手薬を判定する。excl：Map(語のkey -> Set(外した品名))
  function searchAll(index, input, excl) {
    const exMap = excl || new Map();
    const tokens = tokenize(input);
    const results = tokens.map((t) => {
      const ex = exMap.get(t.key) || new Set();
      const res = { token: t, ...searchToken(index, t, ex) };
      res.state = classify(index, res, ex);
      res.visibleMaster = res.master.filter((m) => !ex.has(m.name));
      res.noRowProducts = res.visibleMaster.filter((m) => !m.hasRows);
      // 絞り込みの候補：表の品名＋（表に同じ品目がない）採用品一覧の品名
      const tableNames = [...new Set(res.groups.flatMap((g) => g.products))];
      const tc = tableNames.map(canon);
      res.choices = res.state === "hit"
        ? [...tableNames, ...res.master.filter((m) => !m.hasRows && !tc.includes(canon(m.name))).map((m) => m.name)]
        : res.master.map((m) => m.name);
      // 一度外した品名も候補に残す（戻せるように）
      for (const n of ex) if (!res.choices.includes(n)) res.choices.push(n);
      return res;
    });
    // 語ごとの「相手薬の判定に使う名前」：当たった表の行の成分名・品名＋採用品一覧の品名・成分名
    const namesByToken = results.map((res) => {
      const s = new Set();
      for (const h of res.rows) {
        ingNames(h.row["成分名"]).forEach((n) => s.add(n));
        for (const p of h.matched) prodNames(p).forEach((n) => s.add(n));
      }
      for (const m of res.visibleMaster) {
        prodNames(m.name).forEach((n) => s.add(n));
        for (const i of m.ings) ingNames(i).forEach((n) => s.add(n));
      }
      return [...s].filter((x) => x.length >= MIN_PARTNER);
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
            if (r._own.has(n)) continue;
            if (mentions(r._text, n)) { found.push({ token: other.token.text, tokenKey: other.token.key, name: n }); break; }
          }
        });
        if (found.length) {
          res.partners.set(r._id, found);
          // 同じ中身の行は1回にまとめ、品名を並べる
          const dk = res.token.key + "|" + sameKey(r);
          const same = highlights.find((x) => x.dk === dk);
          if (same) { for (const p of h.matched) if (!same.matched.includes(p)) same.matched.push(p); }
          else highlights.push({ dk, token: res.token, row: r, matched: h.matched.slice(), partners: found });
        }
      }
    });
    // まとめた行（2つ目以降）にも、代表の行と同じ相手の印を付ける
    results.forEach((res) => {
      for (const g of res.groups) for (const r of g.rows) {
        if (res.partners.has(r._id)) continue;
        const twin = res.rows.find((h) => h.row !== r && sameKey(h.row) === sameKey(r) && res.partners.has(h.row._id));
        if (twin) res.partners.set(r._id, res.partners.get(twin.row._id));
      }
    });
    return { tokens, results, highlights };
  }

  const api = { norm, key, canon, tokenize, buildIndex, searchToken, searchAll, mentions, INTERACTION_KINDS, CHECKED };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CheckerSearch = api;
})(typeof window !== "undefined" ? window : globalThis);
