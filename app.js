// 特殊条件チェッカー：データの読み込み（Firestore REST・読み取りのみ）と画面表示。
// ページから Firestore には書き込まない。患者情報は扱わない（入力は保存しない）。
(function () {
  "use strict";
  const S = window.CheckerSearch;
  const CFG = window.CHECKER_CONFIG || {};
  const CACHE_KEY = "checker-data-v1";
  const COLLECTION = "checker";
  const TIMEOUT_MS = 8000;

  const KIND_CLASS = {
    "腎機能・肝機能": "k-kidney",
    "漸増・漸減": "k-titrate",
    "併用薬の減量": "k-interact",
    "併用で用法変更": "k-interact",
    "服用間隔": "k-interact",
    "切り替え": "k-switch",
    "検査値・症状で休薬等": "k-lab",
    "その他": "k-other",
  };

  const $q = document.getElementById("q");
  const $results = document.getElementById("results");
  const $status = document.getElementById("dataStatus");
  const $counts = document.getElementById("counts");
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
      const docs = await Promise.all(ids.map(getDoc));
      const rows = [];
      for (const d of docs) rows.push(...JSON.parse(val(d.rows)));
      if (meta.rowCount && rows.length !== meta.rowCount) throw new Error(`行数が合いません（${rows.length}／${meta.rowCount}）`);
      const fresh = { version: meta.version, updatedAt: meta.updatedAt, counts: meta.counts, rows };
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
    $counts.textContent = `登録 ${data.rows.length.toLocaleString()} 行（採用中 ${c["採用中"]}・確認待ち ${c["確認待ち"]}・採用外 ${c["採用外"]}）`;
  }

  // ---------- 表示 ----------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function card(r, partners) {
    const kc = KIND_CLASS[r["種類"]] || "k-other";
    const c = el("article", `card ${kc}`);
    if (partners) c.classList.add("partner");
    if (r["状態"] === "採用外") c.classList.add("out");

    const head = el("div", "head");
    head.append(el("span", `tag ${kc}`, r["種類"]));
    if (partners) head.append(el("span", "badge-partner", "同じ処方に相手の薬あり"));
    if (r["状態"] === "確認待ち") head.append(el("span", "badge-unconfirmed", "未確認"));
    if (r["状態"] === "採用外") head.append(el("span", "badge-out", "現在採用外"));
    head.append(el("span", "prod", r["採用品"].join("、")));
    c.append(head);

    if (partners) {
      c.append(el("div", "partner-note",
        "相手の薬：" + partners.map((p) => `「${p.token}」（本文に「${p.name}」）`).join("、")));
    }
    if (r["条件"]) c.append(el("div", "cond", r["条件"]));
    if (r["要約"]) c.append(el("div", "sum", r["要約"]));

    const actions = el("div", "actions");
    const more = el("dl", "more");
    more.hidden = true;
    const add = (k, v) => { if (v) { more.append(el("dt", null, k)); more.append(el("dd", null, v)); } };
    add("添付文書の原文", r["原文"]);
    add("書かれている欄", r["欄"]);
    add("薬効分類", r["薬効分類"]);
    add("成分名", r["成分名"]);
    add("小分類", r["小分類"]);
    add("手術・検査関連", r["手術・検査関連"]);
    add("効果判定", r["効果判定"]);
    const kubunOnly = (r["EP"] || []).filter((x) => x["区分"] && !x["EP"]).map((x) => x["区分"]);
    add("区分", kubunOnly.join("／"));
    const bMore = el("button", null, "原文などを見る");
    bMore.type = "button";
    bMore.setAttribute("aria-expanded", "false");
    bMore.addEventListener("click", () => toggle(bMore, more));
    actions.append(bMore);

    const eps = (r["EP"] || []).filter((x) => x["EP"]);
    let epbox = null;
    if (eps.length) {
      epbox = el("div", "epbox");
      epbox.hidden = true;
      for (const x of eps) {
        const lab = [x["見出し"] && x["見出し"] !== "EP" ? x["見出し"] : "", x["区分"] ? `区分：${x["区分"]}` : ""].filter(Boolean).join("　");
        if (lab) epbox.append(el("div", "kubun", lab));
        epbox.append(el("p", null, x["EP"]));
      }
      const bEp = el("button", "ep", "EP（説明文）");
      bEp.type = "button";
      bEp.setAttribute("aria-expanded", "false");
      bEp.addEventListener("click", () => toggle(bEp, epbox));
      actions.append(bEp);
    }
    c.append(actions);
    if (epbox) c.append(epbox);
    c.append(more);
    return c;
  }
  function toggle(btn, box) {
    box.hidden = !box.hidden;
    btn.setAttribute("aria-expanded", String(!box.hidden));
  }

  function render() {
    if (!index) return;
    const input = $q.value;
    $results.replaceChildren();
    const out = S.searchAll(index, input);
    if (!out.tokens.length) {
      $results.append(el("p", "hint", "薬の名前（品名または成分名の先頭の数文字）を入力すると、特殊条件の注意があるものだけがカードで出ます。"));
      return;
    }
    // いちばん上：同じ処方の中に相手の薬があるカード
    if (out.highlights.length) {
      const sec = el("section", "token");
      sec.id = "highlights";
      const h = el("h2");
      h.append(el("span", "q", "同じ処方の中に相手の薬があります"));
      h.append(el("span", "n", `${out.highlights.length} 件`));
      h.lastChild.style.color = "#fff";
      sec.append(h);
      const cards = el("div", "cards");
      for (const x of out.highlights) cards.append(card(x.row, x.partners));
      sec.append(cards);
      $results.append(sec);
    }
    // 入力した語ごと
    for (const res of out.results) {
      const sec = el("section", "token");
      sec.dataset.token = res.token.text;
      const h = el("h2");
      h.append(el("span", "q", `「${res.token.text}」`));
      if (res.tooShort) {
        sec.append(h);
        sec.append(el("div", "short", "2文字以上で入力してください"));
        $results.append(sec);
        continue;
      }
      h.append(el("span", "n", res.rows.length ? `${res.groups.length} 品目・${res.rows.length} 件` : ""));
      sec.append(h);
      if (!res.rows.length) {
        sec.append(el("div", "none", "特殊条件なし（登録なし）"));
        $results.append(sec);
        continue;
      }
      for (const g of res.groups) {
        const gd = el("div", "group");
        const gh = el("h3", null, g.products.join("、"));
        const ings = [...new Set(g.rows.map((r) => r["成分名"]).filter(Boolean))];
        if (ings.length) gh.append(el("span", "ing", `成分：${ings.join("、")}`));
        gd.append(gh);
        const cards = el("div", "cards");
        const sorted = g.rows.slice().sort((a, b) => (res.partners.has(b._id) ? 1 : 0) - (res.partners.has(a._id) ? 1 : 0));
        for (const r of sorted) cards.append(card(r, res.partners.get(r._id)));
        gd.append(cards);
        sec.append(gd);
      }
      $results.append(sec);
    }
  }

  let timer = null;
  $q.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(render, 120);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      $q.value = "";
      render();
      $q.focus();
    }
  });

  loadData().then((data) => {
    index = S.buildIndex(data.rows);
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
