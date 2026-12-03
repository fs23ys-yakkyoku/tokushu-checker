// 特殊条件チェッカー：データの読み込み（Firestore REST・読み取りのみ）と画面表示。
// ページから Firestore には書き込まない。患者情報は扱わない（入力は保存しない）。
(function () {
  "use strict";
  const S = window.CheckerSearch;
  const CFG = window.CHECKER_CONFIG || {};
  const CACHE_KEY = "checker-data-v2";
  const COLLECTION = "checker";
  const TIMEOUT_MS = 8000;
  const STALE_MS = 5 * 60 * 1000;   // 最後の入力から5分で「5分前の入力です」

  const KIND_CLASS = {
    "腎機能・肝機能": "k-kid", "漸増・漸減": "k-tit", "併用薬の減量": "k-int", "併用で用法変更": "k-int",
    "服用間隔": "k-int", "切り替え": "k-sw", "検査値・症状で休薬等": "k-lab", "その他": "k-oth",
  };
  const KIND_ORDER = Object.keys(KIND_CLASS);

  const $ = (id) => document.getElementById(id);
  const $q = $("q"), $chips = $("chips"), $filters = $("filters"), $results = $("results");
  const $status = $("dataStatus"), $counts = $("counts"), $stale = $("stale"), $top = $("top");
  let index = null;

  // ---------- データの読み込み ----------
  function docUrl(id) {
    const p = encodeURIComponent(CFG.projectId);
    const k = CFG.apiKey ? `?key=${encodeURIComponent(CFG.apiKey)}` : "";
    return `https://firestore.googleapis.com/v1/projects/${p}/databases/(default)/documents/${COLLECTION}/${id}${k}`;
  }
  async function getDoc(id) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(docUrl(id), { signal: ctl.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()).fields || {};
    } finally {
      clearTimeout(timer);
    }
  }
  function val(f) {
    if (!f) return undefined;
    if ("integerValue" in f) return Number(f.integerValue);
    if ("doubleValue" in f) return f.doubleValue;
    if ("stringValue" in f) return f.stringValue;
    if ("mapValue" in f) {
      const o = {};
      for (const [k, v] of Object.entries(f.mapValue.fields || {})) o[k] = val(v);
      return o;
    }
    return undefined;
  }
  function readCache() {
    try {
      const s = localStorage.getItem(CACHE_KEY);
      if (!s) return null;
      const c = JSON.parse(s);
      return c && Array.isArray(c.rows) ? c : null;
    } catch (e) {
      return null;
    }
  }
  function writeCache(c) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); } catch (e) { /* 保存できなくても動く */ }
  }

  async function loadData() {
    const cache = readCache();
    let meta;
    try {
      if (!CFG.projectId) throw new Error("config.js に projectId がありません");
      const f = await getDoc("meta");
      meta = {
        version: val(f.version), chunks: val(f.chunks), rowCount: val(f.rowCount),
        updatedAt: val(f.updatedAt), counts: val(f.counts) || {},
        productChunks: val(f.productChunks) || 0, productCount: val(f.productCount) || 0,
      };
      if (!meta.version || !meta.chunks) throw new Error("meta が不完全です");
    } catch (e) {
      console.warn("Firestore に接続できません：", e);
      if (cache) return { ...cache, offline: true };
      throw new Error("データを読み込めませんでした（Firestore に接続できず、このPCに保存したデータもありません）。");
    }
    // 版が同じなら、Firestore から読み直さない（meta の1回だけで済ませる）
    if (cache && cache.version === meta.version) return { ...cache, offline: false };
    try {
      const ids = Array.from({ length: meta.chunks }, (_, i) => `data_v${meta.version}_${i}`);
      const pids = Array.from({ length: meta.productChunks }, (_, i) => `products_v${meta.version}_${i}`);
      const docs = await Promise.all([...ids, ...pids].map(getDoc));
      const rows = [], products = [];
      docs.slice(0, ids.length).forEach((d) => rows.push(...JSON.parse(val(d.rows))));
      docs.slice(ids.length).forEach((d) => products.push(...JSON.parse(val(d.products))));
      if (meta.rowCount && rows.length !== meta.rowCount) throw new Error(`行数が合いません（${rows.length}／${meta.rowCount}）`);
      if (meta.productCount && products.length !== meta.productCount) throw new Error(`採用品の数が合いません（${products.length}／${meta.productCount}）`);
      const fresh = {
        version: meta.version, updatedAt: meta.updatedAt, counts: meta.counts, rows,
        products: meta.productChunks ? products : null,   // 古いデータ（採用品一覧なし）でも動く
      };
      writeCache(fresh);
      return { ...fresh, offline: false };
    } catch (e) {
      console.warn("データの読み込みに失敗：", e);
      if (cache) return { ...cache, offline: true };
      throw new Error("データを読み込めませんでした。時間をおいてページを開き直してください。");
    }
  }

  function showStatus(data) {
    const d = data.updatedAt || "";
    if (data.offline) {
      const m = d.match(/^(\d{4})-(\d{2})-(\d{2})/);
      const md = m ? `${Number(m[2])}月${Number(m[3])}日` : d;
      $status.textContent = `オフライン：${md}時点のデータ`;
      $status.classList.add("offline");
    } else {
      $status.textContent = `データ更新日：${d}`;
      $status.classList.remove("offline");
    }
    const c = { "確認待ち": 0, "採用中": 0, "採用外": 0 };
    for (const r of data.rows) if (r["状態"] in c) c[r["状態"]]++;
    const p = data.products ? `／採用品 ${data.products.length.toLocaleString()} 品目` : "";
    $counts.textContent = `登録 ${data.rows.length.toLocaleString()} 行（採用中 ${c["採用中"]}・確認待ち ${c["確認待ち"]}・採用外 ${c["採用外"]}）${p}`;
  }

  // ---------- 表示の部品 ----------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const kindTag = (k) => el("span", `k ${KIND_CLASS[k] || "k-oth"}`, k);
  function toggle(btn, box) {
    box.hidden = !box.hidden;
    btn.setAttribute("aria-expanded", String(!box.hidden));
  }

  // 原文の中で、条件の語句（3文字以上の区切り）に当たるところに印を付ける
  function sourceWithMarks(src, cond) {
    const dd = el("dd", "src");
    const frags = [...new Set(String(cond || "")
      .split(/[、。，,・（）()／/：:\s「」]+|との併用|と併用|の患者|患者/)
      .map((s) => s.trim()).filter((s) => s.length >= 3))].sort((a, b) => b.length - a.length);
    if (!frags.length) { dd.textContent = src; return dd; }
    const re = new RegExp("(" + frags.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")", "g");
    String(src).split(re).forEach((part, i) => dd.append(i % 2 ? el("mark", null, part) : document.createTextNode(part)));
    return dd;
  }

  // 注意の1行：種類／条件／要約／ボタン（EP・原文）
  function rowEl(r, opts) {
    const o = opts || {};
    const row = el("div", "row");
    if (r["状態"] === "確認待ち") row.classList.add("unc");
    if (r["状態"] === "採用外") row.classList.add("out");
    const kc = el("div", "kc");
    kc.append(kindTag(r["種類"]));
    if (r["状態"] === "確認待ち") kc.append(el("span", "badge unc", "⚠ 未確認（確認待ち）"));
    if (r["状態"] === "採用外") kc.append(el("span", "badge out", "現在採用外"));
    const cond = el("div", "cond");
    if (o.who) cond.append(el("span", "who", o.who));
    cond.append(document.createTextNode(r["条件"] || "（条件の記載なし）"));
    const acts = el("div", "acts");
    row.append(kc, cond, el("div", "sum", r["要約"] || ""), acts);

    if (o.partners) {
      const p = el("div", "pinfo");
      p.append(document.createTextNode("相手の薬："));
      o.partners.forEach((x, i) => {
        if (i) p.append(document.createTextNode("、"));
        p.append(el("b", null, `「${x.token}」`), document.createTextNode(`（本文に「${x.name}」）`));
      });
      row.append(p);
    }

    const eps = (r["EP"] || []).filter((x) => x["EP"]);
    let epbox = null;
    if (eps.length) {
      epbox = el("div", "epbox");
      epbox.hidden = true;
      for (const x of eps) {
        const head = x["見出し"] && x["見出し"] !== "EP" ? x["見出し"] : "患者さんへの説明（EP）";
        epbox.append(el("div", "lab", [head, x["区分"] ? `区分：${x["区分"]}` : ""].filter(Boolean).join("　")));
        epbox.append(el("p", null, x["EP"]));
      }
      const b = el("button", "ep", "EP");
      b.type = "button";
      b.title = "投薬のときの説明文";
      b.setAttribute("aria-expanded", "false");
      b.addEventListener("click", () => toggle(b, epbox));
      acts.append(b);
    }

    const more = el("dl", "more");
    more.hidden = true;
    const add = (k, v, node) => { if (v) { more.append(el("dt", null, k)); more.append(node || el("dd", null, v)); } };
    add("添付文書の原文", r["原文"], r["原文"] ? sourceWithMarks(r["原文"], r["条件"]) : null);
    add("書かれている欄", r["欄"]);
    add("薬効分類", r["薬効分類"]);
    add("成分名", r["成分名"]);
    add("対象の採用品", r["採用品"].join("、"));
    add("小分類", r["小分類"]);
    add("手術・検査関連", r["手術・検査関連"]);
    add("効果判定", r["効果判定"]);
    add("区分", (r["EP"] || []).filter((x) => x["区分"] && !x["EP"]).map((x) => x["区分"]).join("／"));
    const bm = el("button", "src-btn", "原文");
    bm.type = "button";
    bm.title = "添付文書の原文などを開く";
    bm.setAttribute("aria-expanded", "false");
    bm.addEventListener("click", () => toggle(bm, more));
    acts.append(bm);

    if (epbox) row.append(epbox);
    row.append(more);
    return row;
  }

  // ---------- 画面の状態 ----------
  const excl = new Map();      // 語のkey -> Set(「処方にない」として外した品名)
  let kindFilter = null;       // 種類で絞る（null はすべて）
  let openPop = null;          // 絞り込みを開いている語のkey
  let lastEdit = 0, staleAck = false;
  let out = null;

  function chipEl(res, isPartner) {
    const c = el("div", "chip");
    c.dataset.token = res.token.text;
    c.append(el("b", null, res.token.text));
    const np = res.groups.reduce((a, g) => a + g.products.length, 0);
    const L = {
      short: ["2文字以上で入力", "warn"],
      hit: [`${np}品目・注意${res.groups.reduce((a, g) => a + g.rows.length, 0)}件`, "hit"],
      none: ["特殊条件なし", "none"],
      pending: ["採用品・未確認", "warn"],
      unknown: ["採用品に該当なし", "warn"],
      nomaster: ["この表に一致なし", "warn"],
    }[res.state];
    c.classList.add(L[1]);
    if (isPartner) c.classList.add("partner");
    c.append(el("span", "res", L[0]));
    if (["hit", "none", "pending"].includes(res.state)) {
      c.classList.add("go");
      c.addEventListener("click", (e) => {
        if (e.target.closest(".narrow, .pop")) return;
        const t = document.querySelector(`[data-tok="${CSS.escape(res.token.key)}"]`);
        if (t) t.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
    const ex = excl.get(res.token.key) || new Set();
    if (res.choices.length > 1) {
      const nb = el("button", "narrow" + (ex.size ? " on" : ""), ex.size ? "絞り込み中 ▾" : "絞り込む ▾");
      nb.type = "button";
      nb.setAttribute("aria-expanded", String(openPop === res.token.key));
      nb.addEventListener("click", (e) => {
        e.stopPropagation();
        openPop = openPop === res.token.key ? null : res.token.key;
        renderChips();
      });
      c.append(nb);
      if (openPop === res.token.key) {
        const pop = el("div", "pop");
        pop.append(el("p", null, `「${res.token.text}」で一致した採用品。処方にないものを外す`));
        const noRows = new Set(res.noRowProducts.map((m) => m.name));
        for (const name of res.choices) {
          const lab = el("label");
          const cb = el("input");
          cb.type = "checkbox";
          cb.checked = !ex.has(name);
          cb.addEventListener("change", () => {
            const s = excl.get(res.token.key) || new Set();
            if (cb.checked) s.delete(name); else s.add(name);
            excl.set(res.token.key, s);
            render();
          });
          lab.append(cb, document.createTextNode(name));
          if (noRows.has(name)) lab.append(el("span", "nc", "特殊条件なし"));
          pop.append(lab);
        }
        c.append(pop);
      }
    }
    return c;
  }

  function renderChips() {
    $chips.replaceChildren();
    if (!out || !out.tokens.length) return;
    $chips.append(el("span", "lead", "入力"));
    const partnerKeys = new Set(out.highlights.flatMap((x) => [x.token.key, ...x.partners.map((p) => p.tokenKey)]));
    for (const res of out.results) $chips.append(chipEl(res, partnerKeys.has(res.token.key)));
  }

  function renderFilters() {
    $filters.replaceChildren();
    if (!out || !out.results.some((r) => r.rows.length)) return;
    const cnt = new Map();
    for (const res of out.results) for (const g of res.groups) for (const r of g.rows) cnt.set(r["種類"], (cnt.get(r["種類"]) || 0) + 1);
    if (kindFilter && !cnt.get(kindFilter)) kindFilter = null;
    $filters.append(el("span", "lead", "種類で絞る"));
    const total = out.results.reduce((a, r) => a + r.groups.reduce((b, g) => b + g.rows.length, 0), 0);
    const all = el("button", "fk", "すべて");
    all.append(el("span", "n", String(total)));
    all.type = "button";
    all.setAttribute("aria-pressed", String(!kindFilter));
    all.addEventListener("click", () => { kindFilter = null; render(); });
    $filters.append(all);
    for (const k of KIND_ORDER) {
      if (!cnt.get(k)) continue;
      const b = el("button", `fk ${KIND_CLASS[k]}`);
      b.type = "button";
      b.append(el("span", "kd"), document.createTextNode(k), el("span", "n", String(cnt.get(k))));
      b.setAttribute("aria-pressed", String(kindFilter === k));
      b.addEventListener("click", () => { kindFilter = kindFilter === k ? null : k; render(); });
      $filters.append(b);
    }
  }

  function render() {
    if (!index) return;
    out = S.searchAll(index, $q.value, excl);
    renderChips();
    renderFilters();
    $results.replaceChildren();
    if (!out.tokens.length) {
      const p = el("p", "hint");
      p.append("処方の薬を", el("b", null, "スペースか改行で区切って"), "入力すると、特殊条件の注意がある薬だけが表で出ます。品名・成分名の先頭2文字以上で当たります（ひらがな・半角でも可）。同じ処方に併用の相手の薬があるときは、",
        el("b", null, "赤い欄"), "でいちばん上に出ます。");
      $results.append(p);
      return;
    }
    // いちばん上：同じ処方の中に相手の薬がある注意（種類の絞り込みに関係なく出す）
    if (out.highlights.length) {
      const a = el("section", "alert");
      a.id = "highlights";
      const ah = el("div", "ah");
      ah.append(el("h2", null, `⚠ 同じ処方の中に相手の薬があります　${out.highlights.length}件`));
      ah.append(el("span", "note", "自動判定は品名・成分名の文字の一致だけ。「〜系」などの分類名は目で確認"));
      a.append(ah);
      // 薬ごとの箱にまとめる（見出しの帯に品名。下の薬ごとの箱と同じ作り）
      const byDrug = new Map();
      for (const x of out.highlights) {
        const k = x.matched.join("、");
        if (!byDrug.has(k)) byDrug.set(k, []);
        byDrug.get(k).push(x);
      }
      for (const [name, xs] of byDrug) {
        const blk = el("div", "blk");
        const bh = el("div", "bh");
        bh.append(el("h2", null, name));
        bh.append(el("span", "tok", `「${xs[0].token.text}」`));
        bh.append(el("span", "cnt", `相手の薬あり ${xs.length}件`));
        blk.append(bh);
        for (const x of xs) blk.append(rowEl(x.row, { partners: x.partners }));
        a.append(blk);
      }
      $results.append(a);
    }
    // 入力した語ごと（入力した順）
    for (const res of out.results) {
      if (res.state === "short") continue;
      if (res.state !== "hit") {
        const ln = el("section", "line token" + (res.state === "none" ? "" : " warn"));
        ln.dataset.tok = res.token.key;
        ln.dataset.token = res.token.text;
        ln.append(el("h2", null, `「${res.token.text}」`));
        const names = res.visibleMaster.map((m) => m.name).join("、");
        if (res.state === "none") {
          ln.append(el("span", "what", "特殊条件なし（照合済みの採用品）"), el("span", "prods", names));
        } else if (res.state === "pending") {
          ln.append(el("span", "what", "⚠ 採用品だが、特殊条件はまだ未確認"), el("span", "prods", names));
        } else if (res.state === "unknown") {
          ln.append(el("span", "what", "⚠ 採用品に該当なし。入力の打ち間違い・採用外の薬でないか確認"));
        } else {
          ln.append(el("span", "what", "⚠ この表に一致なし（特殊条件がないか、入力違い・未登録の可能性）"));
        }
        $results.append(ln);
        continue;
      }
      const sec = el("section", "token");
      sec.dataset.tok = res.token.key;
      sec.dataset.token = res.token.text;
      for (const g of res.groups) {
        const rows = g.rows.filter((r) => !kindFilter || r["種類"] === kindFilter);
        const blk = el("div", "blk");
        const bh = el("div", "bh");
        bh.append(el("h2", null, g.products.join("、")));
        if (g.ings.length) bh.append(el("span", "ing", `成分：${g.ings.join("、")}`));
        bh.append(el("span", "tok", `「${res.token.text}」`));
        bh.append(el("span", "cnt", kindFilter ? `${rows.length} / ${g.rows.length}件` : `注意 ${g.rows.length}件`));
        blk.append(bh);
        const sorted = rows.slice().sort((a, b) =>
          (res.partners.has(b._id) ? 1 : 0) - (res.partners.has(a._id) ? 1 : 0) ||
          KIND_ORDER.indexOf(a["種類"]) - KIND_ORDER.indexOf(b["種類"]));
        for (const r of sorted) blk.append(rowEl(r, { partners: res.partners.get(r._id) }));
        if (!rows.length) blk.append(el("div", "also", "この種類の注意はありません"));
        sec.append(blk);
      }
      if (res.noRowProducts.length) {
        sec.append(el("div", "also", "同じ語で一致した、特殊条件のない採用品：" + res.noRowProducts.map((m) => m.name).join("、")));
      }
      $results.append(sec);
    }
  }

  // ---------- 入力・クリア・5分経過 ----------
  function setStale(on, minutes) {
    $stale.hidden = !on;
    document.body.classList.toggle("is-stale", on);
    if (on) $("staleMin").textContent = `${minutes}分前`;
  }
  function clearAll() {
    $q.value = "";
    excl.clear();
    kindFilter = null;
    openPop = null;
    lastEdit = 0;
    staleAck = false;
    setStale(false);
    autoGrow();
    render();
    $q.focus();
  }
  function autoGrow() {
    $q.style.height = "auto";
    $q.style.height = Math.min($q.scrollHeight + 4, 120) + "px";
  }
  function checkStale() {
    if (!$q.value.trim() || !lastEdit || staleAck) return;
    const ms = Date.now() - lastEdit;
    if (ms >= STALE_MS) setStale(true, Math.floor(ms / 60000));
  }

  let timer = null;
  $q.addEventListener("input", () => {
    lastEdit = Date.now();
    staleAck = false;
    setStale(false);
    autoGrow();
    clearTimeout(timer);
    timer = setTimeout(render, 120);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (openPop) { openPop = null; renderChips(); } else clearAll();
  });
  document.addEventListener("click", (e) => {
    if (openPop && !e.target.closest(".chip")) { openPop = null; renderChips(); }
  });
  $("clear").addEventListener("click", clearAll);
  $("staleClear").addEventListener("click", clearAll);
  $("staleKeep").addEventListener("click", () => { staleAck = true; lastEdit = Date.now(); setStale(false); });
  setInterval(checkStale, 10000);
  // 上部の高さに合わせて、チップから移動したときの止まる位置を決める
  new ResizeObserver(() => document.documentElement.style.setProperty("--hh", $top.offsetHeight + "px")).observe($top);

  loadData().then((data) => {
    index = S.buildIndex(data.rows, data.products);
    showStatus(data);
    $q.disabled = false;
    $q.focus();
    render();
  }).catch((e) => {
    $status.textContent = "データなし";
    $status.classList.add("offline");
    $results.replaceChildren(el("p", "error", e.message));
  });
})();
