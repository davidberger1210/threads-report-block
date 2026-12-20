// ==UserScript==
// @name         Threads 檢舉＋封鎖小幫手
// @namespace    threads-report-block
// @version      0.12.2
// @description  在 Threads 個人主頁一鍵走完「檢舉＋封鎖」選單；內建名單佇列，J 跳下一個。每次只處理目前這一個帳號。
// @downloadURL  https://github.com/davidberger1210/threads-report-block/raw/main/threads-report-block.user.js
// @updateURL    https://github.com/davidberger1210/threads-report-block/raw/main/threads-report-block.user.js
// @match        https://www.threads.com/*
// @match        https://www.threads.net/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const REASONS = [
    '可能未滿最低年齡限制',
    '這是機器人程式或假帳號',
    '這是垃圾訊息',
    '仇恨言論或象徵符號',
    '霸凌或騷擾',
    '詐騙或詐欺',
  ];
  const COOLDOWN_MS = 8000;

  // ---------- 狀態（存在 Tampermonkey，不離開你的電腦） ----------
  const load = () => GM_getValue('state', { queue: [], idx: 0, done: {}, reason: REASONS[0], stepMode: true, auto: false, autoBlockOnly: false, lastAction: 0 });
  const save = (s) => GM_setValue('state', s);
  let state = load();
  // 0.3.2 起預設理由改成 REASONS[0]；舊版存過的理由重設一次
  if (!state.reasonV2) { state.reason = REASONS[0]; state.reasonV2 = true; save(state); }
  // 0.6.0 找同夥：seeds＝你確認過是網軍的帳號 { 帳號: { net: [粉絲＋追蹤名單], co: { 帳號: 一起留言的貼文數 } } }；scan＝進行中的掃描
  state.seeds = state.seeds || {};
  // 0.10.0 立場相近：words＝你自己填的關鍵詞；掃描時每個留言者存最多 3 則留言文字（seeds[帳號].tx）
  state.words = state.words || [];

  // 一行一個帳號：「https://www.threads.com/@xxx 理由」或「@xxx 理由」
  function parseList(text) {
    const seen = new Set();
    const out = [];
    for (const line of text.split('\n')) {
      // 一行可能擠了好幾個帳號；只有一個時，後面的文字才當理由
      let ms = [...line.matchAll(/@([A-Za-z0-9._]+)/g)];
      // 沒有 @ 的純帳號名（一行一個，後面可接理由）也收
      if (!ms.length && !line.includes('://')) { const b = line.match(/^\s*([A-Za-z0-9._]+)/); if (b) ms = [{ 1: b[1], index: b.index, 0: b[0] }]; }
      for (const m of ms) {
        const handle = m[1].replace(/\.+$/, '');
        if (!handle || seen.has(handle)) continue;
        seen.add(handle);
        const note = ms.length === 1 ? line.slice(m.index + m[0].length).replace(/^\/?\S*/, '').trim() : '';
        out.push({ handle, note });
      }
    }
    return out;
  }

  // 貼文頁：只抓「內文裡貼出來的 threads.com/@xxx 連結」，不抓頭像、作者名、留言者名
  function grabFromPost() {
    const author = (location.pathname.match(/^\/@([A-Za-z0-9._]+)\/post\//) || [])[1];
    const text = [...document.querySelectorAll('a[href]')]
      .filter((a) => !panel.contains(a) && /threads\.(com|net)\/@/.test(a.innerText))
      .map((a) => { try { return decodeURIComponent(a.href); } catch { return a.href; } })
      .map((h) => (h.match(/threads\.(?:com|net)\/@([A-Za-z0-9._]+)/) || [])[1])
      .filter((h) => h && h !== author)
      .map((h) => '@' + h)
      .join('\n');
    return parseList(text);
  }

  const currentHandle = () => {
    const m = location.pathname.match(/^\/@([A-Za-z0-9._]+)\/?$/);
    return m ? m[1] : null;
  };

  // ---------- DOM 小工具 ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (e) => e && e.offsetParent !== null;

  function findByText(text, selector = '[role="button"],[role="menuitem"],button,[role="link"]') {
    const hits = [...document.querySelectorAll(selector)].filter((e) => visible(e) && e.innerText.trim() === text);
    if (hits.length) return hits[hits.length - 1];
    // 退一步：找文字剛好相等的葉節點，再往上找可點的元素
    const leaf = [...document.querySelectorAll('span,div')].filter(
      (e) => visible(e) && e.children.length === 0 && e.textContent.trim() === text
    ).pop();
    return leaf ? leaf.closest('[role="button"],[role="menuitem"],button,[tabindex]') || leaf : null;
  }

  async function waitFor(fn, timeout = 5000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const r = fn();
      if (r) return r;
      await sleep(200);
    }
    return null;
  }

  async function step(label, el) {
    if (!el) throw new Error(`找不到「${label}」`);
    if (state.stepMode && !state.auto && !confirm(`逐步模式：下一步要點「${label}」，確定？`)) throw new Error('你取消了');
    el.click();
    await sleep(900);
  }

  // 最內層那個含「位粉絲」的元素（數字本身包在子 span 裡，所以不能要求沒有子元素）
  const followersRow = () => [...document.querySelectorAll('span,div')].find(
    (e) => visible(e) && /位粉絲/.test(e.textContent) && ![...e.children].some((c) => /位粉絲/.test(c.textContent)) && !panel.contains(e)
  );

  // 捲到底，等載出新內容（高度變了）就回來，最多等 1.2 秒。el 不給＝捲整頁
  async function scrollMore(el) {
    const box = el || document.documentElement;
    const h = box.scrollHeight;
    if (el) el.scrollTop = h; else window.scrollTo(0, h);
    if (await waitFor(() => box.scrollHeight !== h, 1200)) await sleep(250);
  }

  // 主頁：點「N 位粉絲」打開粉絲視窗，一路往下捲把帳號全部收進來。
  // 不靠「視窗長什麼樣」認名單，改認「點了之後頁面上新冒出來的帳號連結」：
  // 找得到包住它的視窗（root）就只收視窗裡的；找不到就收全頁新出現的。
  const profileHandle = (a) => (a.getAttribute('href').match(/^(?:https:\/\/www\.threads\.(?:com|net))?\/@([A-Za-z0-9._]+)\/?$/) || [])[1];
  const pageLinks = (scope) => [...scope.querySelectorAll('a[href]')].filter((a) => !panel.contains(a));

  async function openFollowersDialog() {
    const target = currentHandle();
    const row = followersRow();
    if (!row) throw new Error('找不到「N 位粉絲」，請先捲回主頁最上面');
    const before = new Set(pageLinks(document).map(profileHandle).filter(Boolean));
    const beforeHrefs = new Set(pageLinks(document).map((a) => a.getAttribute('href')));
    row.click();
    const first = await waitFor(() => pageLinks(document).find((a) => profileHandle(a) && !before.has(profileHandle(a))), 6000);
    const root = first ? first.closest('[role="dialog"]') : null;
    // 一個新帳號連結都沒出現時，記下點了之後多出來的連結長什麼樣，方便查原因
    const sample = first ? '' : pageLinks(document).map((a) => a.getAttribute('href')).filter((h) => !beforeHrefs.has(h)).slice(0, 5).join(' ');
    return { target, before, root, win: !!root, sample };
  }

  // 連 3 輪捲不出新帳號就停；中途把視窗關掉＝停下，已抓到的照收
  async function scrollCollect(ctx, label) {
    const handles = new Set();
    let idle = 0;
    while (idle < 3) {
      const n = handles.size;
      let last = null;
      for (const a of pageLinks(ctx.root || document)) {
        const h = profileHandle(a);
        if (h && h !== ctx.target && (ctx.root || !ctx.before.has(h))) { handles.add(h); last = a; }
      }
      idle = handles.size === n ? idle + 1 : 0;
      msg(`抓${label}中…已 ${handles.size} 個（關掉視窗＝停）`);
      // 捲「最後一個帳號連結」外面那層可捲動的容器
      let box = last && last.parentElement;
      while (box && !(box.scrollHeight > box.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      if (box) await scrollMore(box); else { if (last) last.scrollIntoView(); await sleep(1200); }
      if (ctx.root && !document.contains(ctx.root)) break;
    }
    return [...handles];
  }

  async function grabFollowers() {
    const ctx = await openFollowersDialog();
    return (await scrollCollect(ctx, '粉絲')).map((handle) => ({ handle, note: `@${ctx.target} 的粉絲（未逐一查證）` }));
  }

  // 粉絲＋追蹤中兩份名單合併（找同夥用）。找不到「追蹤中」分頁就只回粉絲。dbg＝診斷文字，顯示在統計行
  async function grabNet() {
    const ctx = await openFollowersDialog();
    const fans = await scrollCollect(ctx, '粉絲');
    let following = null;
    const tab = ctx.root && [...ctx.root.querySelectorAll('[role="tab"],[role="button"],div,span')]
      .filter((e) => visible(e) && /^追蹤中/.test(e.innerText.trim()) && e.innerText.trim().length < 20).pop();
    if (tab && document.contains(ctx.root)) {
      tab.click();
      await sleep(1500);
      following = await scrollCollect(ctx, '追蹤中');
    }
    const dbg = `粉絲 ${fans.length}＋追蹤中 ${following ? following.length : '沒找到分頁'}；${ctx.win ? '有認到視窗' : '沒認到視窗'}${ctx.sample ? `；新連結：${ctx.sample}` : ''}`;
    return { net: [...new Set([...fans, ...(following || [])])], dbg };
  }

  // ---------- 找同夥 ----------
  // 兩種訊號：①同時出現在 ≥NET_MIN 個已確認帳號的粉絲／追蹤名單 ②跟已確認帳號一起在 ≥CO_MIN 篇貼文底下留言
  const SCAN_POSTS = 15;
  const SCAN_SCROLLS = 10; // 每篇貼文最多往下捲幾次載留言
  const NET_MIN = 2;
  const CO_MIN = 3;

  // 頁面上所有貼文／留言的永久連結（每則留言的時間戳都連到 /@留言者/post/代碼），不含面板、側欄、內文 @提及
  const postLinks = () => [...document.querySelectorAll('a[href]')]
    .filter((a) => !panel.contains(a))
    .map((a) => a.getAttribute('href').match(/^(?:https:\/\/www\.threads\.(?:com|net))?\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]+)/))
    .filter(Boolean)
    .map((m) => ({ handle: m[1], path: `/@${m[1]}/post/${m[2]}` }));

  // 每則貼文／留言的文字：從它的永久連結往上找，找到「裡面只有這一則永久連結」的最大區塊
  function postBlocks() {
    const key = (a) => { const m = a.getAttribute('href').match(/^(?:https:\/\/www\.threads\.(?:com|net))?\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]+)/); return m ? `${m[1]}/${m[2]}` : null; };
    const out = new Map();
    for (const a of document.querySelectorAll('a[href]')) {
      const k = !panel.contains(a) && key(a);
      if (!k || out.has(k)) continue;
      let el = a;
      while (el.parentElement && new Set([...el.parentElement.querySelectorAll('a[href]')].map(key).filter(Boolean)).size <= 1) el = el.parentElement;
      out.set(k, { key: k, handle: k.split('/')[0], text: el.innerText.replace(/\s+/g, ' ').trim() });
    }
    return [...out.values()];
  }

  async function scrollPage(times) {
    for (let i = 0; i < times; i++) await scrollMore();
  }

  // 邊捲邊收貼文／留言（捲走的留言可能被頁面移除，所以每捲一次就收一次）
  async function collectComments(max) {
    const all = new Map();
    let idle = 0;
    for (let i = 0; i < max && idle < 2 && state.scan; i++) {
      const n = all.size;
      for (const b of postBlocks()) if (!all.has(b.key)) all.set(b.key, b);
      idle = all.size === n ? idle + 1 : 0;
      await scrollMore();
    }
    for (const b of postBlocks()) if (!all.has(b.key)) all.set(b.key, b);
    return [...all.values()];
  }

  async function startScan() {
    const seed = currentHandle();
    if (busy || !seed) return;
    if (!confirm(`把 @${seed} 記成「已確認網軍」，並掃描他的粉絲／追蹤名單和最近留言過的 ${SCAN_POSTS} 篇貼文？\n會自動換頁幾分鐘（每篇貼文會往下捲載更多留言），按 Esc 中止。要在封鎖他之前掃，封鎖後就看不到了。`)) return;
    busy = true;
    try {
      // 先等名單抓完再寫進 state：開粉絲視窗可能換網址，換網址時 state 會整個重新載入，
      // 寫成一行的話名單會寫進舊的那份 state 而不見
      const { net, dbg } = await grabNet();
      state.seeds[seed] = { net, co: {}, dbg };
      state.scan = { seed, posts: null, i: 0, co: {}, au: {}, tx: {}, at: Date.now() };
      save(state);
      location.href = `/@${seed}/replies`;
    } catch (e) {
      msg(e.message);
    } finally {
      busy = false;
    }
  }

  // 掃描跨頁進行：每到一頁做一步，存檔後換下一頁
  let scanning = false;
  async function scanStep() {
    const sc = state.scan;
    if (!sc || scanning) return;
    const want = sc.posts ? sc.posts[sc.i] : `/@${sc.seed}/replies`;
    const here = location.pathname.replace(/\/$/, '') === want;
    // 15 秒還沒到該到的頁：回覆頁到不了就放棄，貼文到不了就跳過那篇
    if (!here && Date.now() - sc.at < 15000) return;
    scanning = true;
    try {
      if (!sc.posts) {
        if (!here) { state.scan = null; save(state); msg('打不開他的回覆頁，掃描中止（粉絲／追蹤名單已存）'); return; }
        msg(`掃描 @${sc.seed}：讀他留言過的貼文…（Esc 中止）`);
        await waitFor(() => postLinks().length, 4000);
        await sleep(500);
        await scrollPage(3);
        sc.posts = [...new Set(postLinks().filter((l) => l.handle !== sc.seed).map((l) => l.path))].slice(0, SCAN_POSTS);
      } else {
        if (here) {
          msg(`掃描 @${sc.seed}：第 ${sc.i + 1}／${sc.posts.length} 篇（Esc 中止）`);
          await waitFor(() => postLinks().length, 4000);
          await sleep(500);
          const blocks = await collectComments(SCAN_SCROLLS);
          const author = want.match(/^\/@([^/]+)/)[1];
          if (author !== sc.seed) sc.au[author] = (sc.au[author] || 0) + 1;
          for (const h of new Set(blocks.map((b) => b.handle))) {
            if (h !== sc.seed && h !== author) sc.co[h] = (sc.co[h] || 0) + 1;
          }
          for (const b of blocks) {
            if (b.handle === sc.seed || b.handle === author) continue;
            const kept = (sc.tx[b.handle] = sc.tx[b.handle] || []);
            if (kept.length < 3) kept.push(b.text.slice(0, 150));
          }
        }
        sc.i++;
      }
      if (!state.scan) return; // 中途按了 Esc
      sc.at = Date.now();
      if (sc.i < sc.posts.length) {
        state.scan = sc; save(state);
        location.href = sc.posts[sc.i];
      } else {
        state.seeds[sc.seed] = { ...(state.seeds[sc.seed] || { net: [] }), co: sc.co, au: sc.au, posts: sc.posts.length, tx: sc.tx };
        state.scan = null; save(state);
        location.href = `/@${sc.seed}`;
      }
    } finally {
      scanning = false;
    }
  }

  // 候選＝達到任一門檻、且還沒在佇列／已處理／已確認名單裡的帳號；兩種訊號都中的排最前
  // 立場相近＝掃描存下的留言裡含你填的關鍵詞。這不是網軍證據，加入佇列後只會封鎖、不檢舉
  function stance() {
    const out = {};
    if (!state.words.length) return [];
    for (const s of Object.values(state.seeds)) {
      for (const [h, texts] of Object.entries(s.tx || {})) {
        for (const raw of texts) {
          // 存下來的文字前面帶帳號名和日期、後面帶按讚／回覆數，去掉再比對，免得關鍵詞中到帳號名
          let t = raw.startsWith(h) ? raw.slice(h.length) : raw;
          t = t.replace(/^\s*(\d{4}-\d{1,2}-\d{1,2}|\d+\s*(秒|分鐘|小時|天|週))\s*/, '').replace(/(\s+[\d,.]+萬?)+\s*$/, '').trim();
          const w = state.words.find((x) => t.includes(x));
          if (w && !out[h]) out[h] = { handle: h, word: w, sample: t.slice(0, 60) };
        }
      }
    }
    return Object.values(out).filter((c) => !state.seeds[c.handle] && !state.done[c.handle] && !state.queue.some((q) => q.handle === c.handle));
  }

  // 每個帳號跟已確認帳號的關聯：net＝出現在幾個已確認帳號的名單、co＝一起留言幾篇、
  // au＝已確認帳號去他幾篇貼文底下留言（他是貼文作者）
  function tally() {
    const c = {};
    const at = (h) => (c[h] = c[h] || { net: 0, co: 0, au: 0 });
    for (const s of Object.values(state.seeds)) {
      for (const h of s.net) at(h).net++;
      for (const [h, n] of Object.entries(s.co)) at(h).co += n;
      for (const [h, n] of Object.entries(s.au || {})) at(h).au += n;
    }
    return c;
  }

  function candidates() {
    return Object.entries(tally())
      .filter(([h, v]) => (v.net >= NET_MIN || v.co >= CO_MIN || v.au >= CO_MIN) && !state.seeds[h] && !state.done[h] && !state.queue.some((q) => q.handle === h))
      .map(([handle, v]) => {
        const why = [];
        if (v.net >= NET_MIN) why.push(`在 ${v.net} 個已確認帳號的粉絲／追蹤名單`);
        if (v.co >= CO_MIN) why.push(`一起留言 ${v.co} 篇`);
        // 被留言的作者可能是同夥互相拉抬，也可能是被他們圍攻的對象，兩種都會中
        if (v.au >= CO_MIN) why.push(`貼文作者：已確認帳號去他 ${v.au} 篇貼文留言（可能是同夥，也可能是被圍攻的對象）`);
        return { handle, ...v, why: why.join('、') };
      })
      .sort((a, b) => (b.net >= NET_MIN && b.co >= CO_MIN) - (a.net >= NET_MIN && a.co >= CO_MIN) || b.net - a.net || b.co - a.co);
  }

  // 頁面上有很多顆 ⋯：頂端列一顆、頭像旁一顆、每篇貼文各一顆。
  // 頭像旁那顆 = 「N 位粉絲」同一行右邊那排圖示（IG、鈴鐺、⋯）裡最右邊那顆。
  // 不靠 aria-label 認，只靠位置，頂端列那顆跟粉絲數不同行會被排除。
  // ---------- 檢查帳號 ----------
  // 三級訊號：
  // ○ 弱：新帳號、粉絲少…很多真人也會中，單靠它們最多只說「像新帳號」。
  // ◆ 強：假帳號常見特徵——只回覆不發文、所在地不在台灣。
  // ● 協同：跟已確認帳號有行為關聯（一起留言／名單交叉）。立場不是訊號。
  function judge(sig, now = Date.now()) {
    const weak = [];
    const strong = [];
    const coord = [];
    if (!sig.postDates.length && sig.replies > 0) strong.push(`只回覆不發文：主頁 0 篇貼文，回覆頁看得到 ${sig.replies} 則回覆、對象 ${sig.targets} 個帳號`);
    if (sig.location && !/台灣|臺灣|Taiwan/i.test(sig.location)) {
      if (/未分享|不分享|未提供|隱藏/.test(sig.location)) weak.push('所在地未分享');
      else strong.push(`所在地顯示「${sig.location}」`);
    }
    if (/\d{4,}$/.test(sig.handle)) weak.push('帳號名結尾是一串數字');
    if (sig.followers !== null && sig.followers < 10) weak.push(`粉絲只有 ${sig.followers} 位`);
    if (!sig.postDates.length && !sig.replies) weak.push(sig.replies === 0 ? '沒有貼文也沒有回覆' : '主頁看不到任何貼文');
    else if (sig.postDates.length && sig.postDates.every((t) => now - t < 30 * 864e5)) weak.push('看得到的貼文全在最近 30 天內');
    if (sig.joined !== null && now - sig.joined < 90 * 864e5) weak.push('加入 Threads 不到 90 天');
    if (sig.ev.co >= CO_MIN) coord.push(`跟已確認帳號一起留言 ${sig.ev.co} 篇`);
    if (sig.ev.net >= NET_MIN) coord.push(`出現在 ${sig.ev.net} 個已確認帳號的粉絲／追蹤名單`);
    const verdict = coord.length ? '有協同訊號，請人工看過再決定'
      : strong.length ? '有假帳號常見特徵，還沒有協同證據'
        : weak.length >= 2 ? '像新帳號或低活躍帳號，但沒有協同證據，不能判定是網軍'
        : '沒有可疑訊號';
    return { verdict, weak, strong, coord };
  }

  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let lastCheck = null; // { handle, html }
  let closing = false;

  async function checkAccount() {
    const handle = currentHandle();
    if (busy || !handle) return;
    busy = true;
    try {
      const fm = ((followersRow() || {}).textContent || '').match(/([\d,.]+)\s*(萬)?\s*位粉絲/);
      const followers = fm ? Math.round(parseFloat(fm[1].replace(/,/g, '')) * (fm[2] ? 1e4 : 1)) : null;
      const postDates = [...document.querySelectorAll('time[datetime]')].filter((t) => !panel.contains(t)).map((t) => Date.parse(t.getAttribute('datetime'))).filter(Boolean);
      // 「關於這個個人檔案」：讀得到就附上原文（加入時間、所在地），讀不到不影響其他訊號
      let about = '';
      let aboutLines = [];
      try {
        await openProfileMenu();
        const item = [...document.querySelectorAll('[role="menuitem"]')].filter((e) => visible(e) && /^關於/.test(e.innerText.trim())).pop();
        if (!item) throw new Error('選單裡沒有「關於…」');
        const before = new Set(document.body.innerText.split('\n').map((l) => l.trim()));
        item.click();
        await sleep(2000);
        aboutLines = document.body.innerText.split('\n').map((l) => l.trim()).filter((l) => l && !before.has(l)).slice(0, 12);
        about = aboutLines.join('｜').slice(0, 200);
        closing = true;
        (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
        closing = false;
        await sleep(500);
      } catch (e) {
        about = `（讀不到：${e.message}）`;
      }
      const jm = about.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/);
      const joined = jm ? new Date(+jm[1], +jm[2] - 1, 1).getTime() : null;
      // 所在地＝「所在地」標籤同一行冒號後面，或它的下一行
      const li = aboutLines.findIndex((l) => /所在地點?/.test(l));
      const location = li >= 0 ? (aboutLines[li].replace(/.*所在地點?[:：]?\s*/, '') || aboutLines[li + 1] || '') : '';
      // 切到「回覆」分頁數他的回覆（單頁應用內切換，不重新載入），數完切回來
      let replies = null;
      let targets = 0;
      let mine = []; // 他自己的回覆原文，最多 8 則
      const hrefOf = (suffix) => [...document.querySelectorAll('a[href]')].find((a) => !panel.contains(a) && a.getAttribute('href').replace(/^https:\/\/www\.threads\.(com|net)/, '').replace(/\/$/, '') === `/@${handle}${suffix}`);
      const tab = hrefOf('/replies');
      if (tab) {
        msg('讀他的回覆分頁…');
        tab.click();
        await sleep(2500);
        await scrollPage(2);
        const links = postLinks();
        replies = new Set(links.filter((l) => l.handle === handle).map((l) => l.path)).size;
        targets = new Set(links.filter((l) => l.handle !== handle).map((l) => l.handle)).size;
        mine = postBlocks().filter((b) => b.handle === handle).map((b) => b.text.replace(new RegExp(`^${handle.replace(/\./g, '\\.')}\\s*`), '').slice(0, 140)).slice(0, 8);
        const back = hrefOf('');
        if (back) back.click(); else history.back();
        await sleep(1500);
        window.scrollTo(0, 0);
      }
      const r = judge({ handle, followers, postDates, joined, location, replies, targets, ev: tally()[handle] || { net: 0, co: 0 } });
      lastCheck = { handle, html: `<div style="margin:6px 0;padding:6px;border:1px solid #555;border-radius:6px"><b>${esc(r.verdict)}</b>
        ${r.coord.map((t) => `<div style="color:#f77">● ${esc(t)}</div>`).join('')}
        ${r.strong.map((t) => `<div style="color:#f96">◆ ${esc(t)}</div>`).join('')}
        ${r.weak.map((t) => `<div style="color:#fc6">○ ${esc(t)}</div>`).join('')}
        <div style="opacity:.7">回覆分頁：${replies === null ? '讀不到' : `${replies} 則`}｜關於：${esc(about) || '讀不到'}</div>
        ${mine.length ? `<details><summary>他的回覆原文 ${mine.length} 則</summary><div style="max-height:160px;overflow:auto">${mine.map((t) => `<div style="border-top:1px solid #444;padding:2px 0">${esc(t)}</div>`).join('')}</div></details>` : ''}
        <div style="opacity:.7">○ 真人也常中　◆ 假帳號常見特徵　● 協同證據。立場不列入。</div></div>` };
      render();
    } finally {
      busy = false;
    }
  }

  async function openProfileMenu() {
    // 錨點＝「N 位粉絲」那一行（IG、鈴鐺、⋯ 跟它同一行）。
    // 不用「追蹤」按鈕當錨點：按鈕文字會變（追蹤／追蹤對方／追蹤中），左側欄也有個「追蹤中」會認錯。
    const row = followersRow();
    if (!row) throw new Error('找不到「N 位粉絲」那一行，沒辦法定位頭像旁的 ⋯（請先捲回主頁最上面）');
    const rr = row.getBoundingClientRect();
    const mid = (rr.top + rr.bottom) / 2;
    const btns = [...document.querySelectorAll('[role="button"]')]
      .filter((b) => {
        if (!visible(b) || !b.querySelector('svg') || panel.contains(b)) return false;
        const r = b.getBoundingClientRect();
        return r.top <= mid + 4 && r.bottom >= mid - 4 && r.left > rr.right;
      })
      .sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    if (!btns.length) throw new Error('找不到頭像旁的 ⋯（請先捲回主頁最上面）');
    btns[0].click();
    const ok = await waitFor(() => findByText('檢舉', '[role="menuitem"]') || findByText('封鎖', '[role="menuitem"]'), 3000);
    if (ok) return true;
    const items = [...document.querySelectorAll('[role="menuitem"]')].filter(visible).map((e) => e.innerText.trim()).join('、');
    throw new Error(`點了頭像旁的 ⋯，但選單裡沒有「檢舉/封鎖」。看到的是：${items || '（沒有選單）'}`);
  }

  async function doReport(reason) {
    await openProfileMenu();
    await step('檢舉', findByText('檢舉', '[role="menuitem"]'));
    await step('檢舉個人檔案', await waitFor(() => findByText('檢舉個人檔案')));
    if (reason === '可能未滿最低年齡限制') {
      // 這個理由跟「內容不應該顯示…」同一頁，直接點。
      // 字面完全相等會對不到（可能夾了看不見的字元），改成找「含『年齡』、字最少」的可點元素
      const ageRow = () => [...document.querySelectorAll('[role="button"],[role="menuitem"],[role="link"],button,[tabindex]')]
        .filter((e) => visible(e) && !panel.contains(e) && /年齡/.test(e.innerText) && e.innerText.length < 40)
        .sort((a, b) => a.innerText.length - b.innerText.length)[0];
      await step(reason, await waitFor(ageRow));
      // 接著是「關於檢舉未滿最低年齡限制的用戶」說明頁，按底下黑色「檢舉」鈕才送出
      await waitFor(() => findByText('關於檢舉未滿最低年齡限制的用戶', 'span,div,h1,h2'));
      await step('說明頁的「檢舉」（點下去就會送出檢舉）', await waitFor(() => findByText('檢舉', '[role="button"],button')));
    } else {
      await step('內容不應該顯示在 Threads 上', await waitFor(() => findByText('該帳號發佈的內容不應該顯示在 Threads 上。') || findByText('該帳號發佈的內容不應該顯示在 Threads 上')));
      await step(reason, await waitFor(() => findByText(reason)));
      // 有些理由（例如仇恨言論）點下去會先跳「…守則」說明頁，底下黑色「提交檢舉」才送出；
      // 其他理由直接到成功頁。兩種都等，看先出現哪個。
      const thanks = () => findByText('謝謝你的意見回饋', 'span,div,h1,h2') || findByText('謝謝你檢舉這個個人檔案', 'span,div,h1,h2');
      const next = await waitFor(() => thanks() || findByText('提交檢舉', '[role="button"],button'));
      if (next && !thanks()) await step('提交檢舉（點下去就會送出檢舉）', next);
    }
    // 成功頁：「謝謝你的意見回饋」＋「完成」
    // 年齡理由的成功頁標題不同：「謝謝你檢舉這個個人檔案」
    const ok = await waitFor(() => findByText('謝謝你的意見回饋', 'span,div,h1,h2') || findByText('謝謝你檢舉這個個人檔案', 'span,div,h1,h2'), 5000);
    if (!ok) throw new Error('沒看到「謝謝你的意見回饋／謝謝你檢舉這個個人檔案」，檢舉可能沒送出，已停下（沒有封鎖）。請看一下畫面。');
    const done = await waitFor(() => findByText('完成', '[role="button"],button'), 2000);
    if (done) done.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(800);
  }

  async function doBlock() {
    if (findByText('解除封鎖', '[role="button"]')) return '已經封鎖過';
    await openProfileMenu();
    await step('封鎖（選單）', findByText('封鎖', '[role="menuitem"]'));
    await step('封鎖（確認視窗）', await waitFor(() => findByText('封鎖', '[role="button"],button')));
    return '已封鎖';
  }

  // ---------- 面板 ----------
  const panel = document.createElement('div');
  panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;width:280px;background:#1e1e1e;color:#eee;border:1px solid #444;border-radius:10px;padding:10px;font:13px/1.5 system-ui;box-shadow:0 4px 16px #0008';
  document.body.appendChild(panel);
  // 在面板裡打字／貼上時，不讓 Threads 的快捷鍵攔走
  for (const ev of ['keydown', 'keyup', 'keypress', 'paste', 'input']) panel.addEventListener(ev, (e) => { if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) e.stopPropagation(); });

  let busy = false;
  function msg(t) { const m = panel.querySelector('#trb-msg'); if (m) m.textContent = t; }

  function render() {
    const h = currentHandle();
    const total = state.queue.length;
    const item = state.queue.find((q) => q.handle === h);
    const doneCount = Object.keys(state.done).length;
    const seedCount = Object.keys(state.seeds).length;
    const checked = !!(h && lastCheck && lastCheck.handle === h);
    const cands = seedCount ? candidates() : [];
    const sames = seedCount ? stance() : [];
    const txCount = Object.values(state.seeds).reduce((n, v) => n + Object.keys(v.tx || {}).length, 0);
    panel.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center"><b>檢舉＋封鎖</b>
        <span style="cursor:pointer;opacity:.6" id="trb-min">－</span></div>
      <div id="trb-body">
        <div style="opacity:.8">佇列 ${total} 個 · 已處理 ${doneCount}</div>
        ${h ? `<div style="margin:6px 0">目前：<b>@${h}</b>${state.done[h] ? `（${state.done[h]}）` : ''}<br>
          ${item && item.blockOnly ? '<b style="color:#9cf">只封鎖</b>　' : ''}理由：${item ? (item.note || '<span style="color:#f90">未查證</span>') : '<span style="opacity:.6">不在佇列</span>'}</div>` : `<div style="margin:6px 0;opacity:.7">打開某個帳號的主頁才能操作</div>
          ${/\/post\//.test(location.pathname) ? '<button id="trb-grab" style="width:100%;margin-bottom:6px">抓這篇貼文裡列的帳號</button>' : ''}`}
        <select id="trb-reason" style="width:100%;margin-bottom:6px">${REASONS.map((r) => `<option ${r === state.reason ? 'selected' : ''}>${r}</option>`).join('')}</select>
        ${h ? `<button id="trb-check" style="width:100%;margin-bottom:6px">${checked ? '重新檢查' : '檢查這個帳號'}</button>` : ''}
        ${checked ? `${lastCheck.html}
          <div style="display:flex;gap:6px;margin-bottom:6px">
            <button id="trb-seed" style="flex:1" title="你看過確定是網軍再按；要在封鎖他之前掃">${state.seeds[h] ? '重新掃描同夥' : '確認是網軍，掃描同夥'}</button>
            <button id="trb-fans" style="flex:1" title="粉絲不等於網軍，全部加入佇列前先想清楚">粉絲全進佇列</button>
          </div>` : ''}
        <div style="display:flex;gap:6px">
          <button id="trb-rb" ${h ? '' : 'disabled'} style="flex:1">檢舉＋封鎖</button>
          <button id="trb-b" ${h ? '' : 'disabled'}>只封鎖</button>
          <button id="trb-skip" ${h ? '' : 'disabled'} title="快捷鍵 K：記成已略過，不會再跳回來">略過 K</button>
          <button id="trb-next" title="快捷鍵 J">下一個 J</button>
        </div>
        <label style="display:block;margin-top:6px"><input type="checkbox" id="trb-step" ${state.stepMode ? 'checked' : ''}> 逐步模式（每點一步先問）</label>
        <label style="display:block" title="勾了就一個接一個自動檢舉＋封鎖，中間自己等 ${COOLDOWN_MS / 1000} 秒冷卻；按 Esc 或取消勾選就停"><input type="checkbox" id="trb-auto" ${state.auto ? 'checked' : ''}> 自動連續檢舉＋封鎖（自己等冷卻，Esc 停）</label>
        <label style="display:block" title="勾了之後，自動模式不送檢舉，只封鎖"><input type="checkbox" id="trb-autob" ${state.autoBlockOnly ? 'checked' : ''}> 自動模式只封鎖（不檢舉）</label>
        <div id="trb-msg" style="margin-top:6px;color:#9cf;min-height:1em"></div>
        ${seedCount ? `<details style="margin-top:6px"><summary>疑似網軍同夥 ${cands.length} 個（已確認 ${seedCount} 個）</summary>
          <div style="opacity:.7">依行為抓的：跟已確認帳號反覆一起留言，或同在多份粉絲／追蹤名單。可檢舉＋封鎖。</div>
          <div style="max-height:180px;overflow:auto">${cands.map((c) => `<label style="display:block"><input type="checkbox" data-h="${c.handle}"> <a href="/@${c.handle}" target="_blank" style="color:#9cf">@${c.handle}</a> <span style="opacity:.7">${c.why}</span></label>`).join('') || '<span style="opacity:.7">還沒有達到門檻的帳號。名單交叉比對要至少確認 2 個帳號才有結果。</span>'}</div>
          <div style="opacity:.7;margin-top:4px">${Object.entries(state.seeds).map(([s, v]) => `@${s}：名單 ${v.net.length} 人、掃了 ${v.posts === undefined ? '?' : v.posts} 篇貼文、一起留言過的帳號 ${Object.keys(v.co).length} 個、貼文作者 ${Object.keys(v.au || {}).length} 個${v.dbg ? `（${esc(v.dbg)}）` : ''}`).join('<br>')}</div>
          <button id="trb-cadd">勾選的加入佇列</button> <button id="trb-cclear">清空已確認名單</button>
          <div style="opacity:.7">候選只是推測，點帳號開新分頁看過再勾。</div>
        </details>
        <details style="margin-top:6px"><summary>立場相近 ${sames.length} 個（只封鎖，不檢舉）</summary>
          <div style="opacity:.7">依留言用詞抓的，不是網軍名單，多半是真人。加入佇列後只會封鎖。</div>
          <textarea id="trb-words" rows="3" style="width:100%" placeholder="關鍵詞，一行一個">${esc(state.words.join('\n'))}</textarea>
          <button id="trb-wsave">存關鍵詞</button> <span style="opacity:.7">已存 ${txCount} 個帳號的留言</span>
          <div style="max-height:180px;overflow:auto">${sames.map((c) => `<label style="display:block"><input type="checkbox" data-s="${c.handle}"> <a href="/@${c.handle}" target="_blank" style="color:#9cf">@${c.handle}</a> <span style="opacity:.7">含「${esc(c.word)}」：${esc(c.sample)}</span></label>`).join('') || `<span style="opacity:.7">${state.words.length ? '沒有留言含這些關鍵詞。' : '先填關鍵詞。'}${txCount ? '' : '留言文字要 0.10.0 之後掃描的才有，請重新掃描同夥。'}</span>`}</div>
          <button id="trb-sadd">勾選的加入佇列（只封鎖）</button>
        </details>` : ''}
        <details style="margin-top:6px"><summary>貼名單</summary>
          <textarea id="trb-list" rows="5" style="width:100%" placeholder="一行一個：&#10;https://www.threads.com/@xxx 理由"></textarea>
          <button id="trb-load">載入（自動去重）</button> <button id="trb-clear">清空進度</button>
        </details>
      </div>`;
    panel.querySelector('#trb-min').onclick = () => { const b = panel.querySelector('#trb-body'); b.style.display = b.style.display === 'none' ? '' : 'none'; };
    panel.querySelector('#trb-reason').onchange = (e) => { state.reason = e.target.value; save(state); };
    panel.querySelector('#trb-step').onchange = (e) => { state.stepMode = e.target.checked; save(state); };
    panel.querySelector('#trb-auto').onchange = (e) => setAuto(e.target.checked);
    panel.querySelector('#trb-autob').onchange = (e) => { state.autoBlockOnly = e.target.checked; save(state); msg(state.autoBlockOnly ? '自動模式改成只封鎖，不送檢舉' : '自動模式改回檢舉＋封鎖'); };
    panel.querySelector('#trb-rb').onclick = () => run(true);
    panel.querySelector('#trb-b').onclick = () => run(false);
    panel.querySelector('#trb-skip').onclick = skip;
    panel.querySelector('#trb-next').onclick = next;
    const grab = panel.querySelector('#trb-grab');
    if (grab) grab.onclick = () => {
      const added = grabFromPost().filter((q) => !state.queue.some((x) => x.handle === q.handle));
      state.queue.push(...added); save(state); render();
      msg(`從這頁抓到並新增 ${added.length} 個（重複的已略過）。只抓得到畫面上已展開的留言。`);
    };
    const fans = panel.querySelector('#trb-fans');
    if (fans) fans.onclick = async () => {
      if (busy) return;
      busy = true;
      try {
        const added = (await grabFollowers()).filter((q) => !state.queue.some((x) => x.handle === q.handle));
        state.queue.push(...added); save(state); render();
        msg(`粉絲新增 ${added.length} 個（重複的已略過）。粉絲不等於網軍，建議先看一眼再決定檢舉或只封鎖。`);
      } catch (e) {
        msg(e.message);
      } finally {
        busy = false;
      }
    };
    const checkBtn = panel.querySelector('#trb-check');
    if (checkBtn) checkBtn.onclick = checkAccount;
    const seedBtn = panel.querySelector('#trb-seed');
    if (seedBtn) seedBtn.onclick = startScan;
    const cadd = panel.querySelector('#trb-cadd');
    if (cadd) cadd.onclick = () => {
      const picked = new Set([...panel.querySelectorAll('input[data-h]:checked')].map((b) => b.dataset.h));
      const added = cands.filter((c) => picked.has(c.handle)).map((c) => ({ handle: c.handle, note: `疑似同夥：${c.why}` }));
      state.queue.push(...added); save(state); render(); msg(`候選加入佇列 ${added.length} 個`);
    };
    const wsave = panel.querySelector('#trb-wsave');
    if (wsave) wsave.onclick = () => {
      state.words = [...new Set(panel.querySelector('#trb-words').value.split('\n').map((w) => w.trim()).filter(Boolean))];
      save(state); render(); msg(`存了 ${state.words.length} 個關鍵詞`);
    };
    const sadd = panel.querySelector('#trb-sadd');
    if (sadd) sadd.onclick = () => {
      const picked = new Set([...panel.querySelectorAll('input[data-s]:checked')].map((b) => b.dataset.s));
      const added = sames.filter((c) => picked.has(c.handle)).map((c) => ({ handle: c.handle, note: `立場相近：留言含「${c.word}」`, blockOnly: true }));
      state.queue.push(...added); save(state); render(); msg(`加入佇列 ${added.length} 個，這些只會封鎖`);
    };
    const cclear = panel.querySelector('#trb-cclear');
    if (cclear) cclear.onclick = () => {
      if (confirm('清空已確認網軍名單和候選同夥？（佇列和已處理紀錄不動）')) { state.seeds = {}; state.scan = null; save(state); render(); }
    };
    panel.querySelector('#trb-load').onclick = () => {
      // 文字框被 Threads 擋掉貼上時，改用瀏覽器原生的輸入框
      let text = panel.querySelector('#trb-list').value;
      if (!parseList(text).length) text = prompt('把名單貼在這裡（一行一個，或全部擠在一行也可以）：') || '';
      const added = parseList(text).filter((q) => !state.queue.some((x) => x.handle === q.handle));
      state.queue.push(...added); save(state); render(); msg(`新增 ${added.length} 個（重複的已略過）`);
    };
    panel.querySelector('#trb-clear').onclick = () => {
      if (confirm('清空佇列和已處理紀錄？')) { state = { ...state, queue: [], idx: 0, done: {} }; save(state); render(); }
    };
  }

  async function run(withReport) {
    const h = currentHandle();
    if (busy || !h) return;
    const wait = state.lastAction + COOLDOWN_MS - Date.now();
    if (wait > 0) { msg(`冷卻中，${Math.ceil(wait / 1000)} 秒後再按`); return; }
    // 從「立場相近」加進來的帳號只封鎖，不送檢舉
    if ((state.queue.find((q) => q.handle === h) || {}).blockOnly) withReport = false;
    busy = true;
    try {
      if (withReport) { msg('檢舉中…'); await doReport(state.reason); }
      msg('封鎖中…');
      const r = await doBlock();
      state.done[h] = withReport ? `已檢舉（${state.reason}）＋${r}` : r;
      state.lastAction = Date.now();
      save(state); render();
      // 做完自動跳下一個主頁，你看一眼再決定要不要按
      if (state.queue.some((q) => !state.done[q.handle])) { msg('完成，1.5 秒後跳下一個…'); await sleep(1500); next(); }
      else msg('完成');
    } catch (e) {
      if (state.auto) {
        // 自動模式下失敗就記下來往下走，不然會卡在同一個帳號一直重試
        state.done[h] = `自動失敗：${e.message}`;
        save(state); render();
        msg(`${e.message}，已記成失敗，1.5 秒後跳下一個…`);
        await sleep(1500); next();
      } else msg(e.message);
    } finally {
      busy = false;
    }
  }

  function setAuto(on) {
    state.auto = on; save(state);
    const box = panel.querySelector('#trb-auto');
    if (box) box.checked = on;
    msg(on ? '自動模式開了，會一個接一個處理' : '自動模式已停');
  }

  function next() {
    const h = currentHandle();
    // 這個帳號早就封鎖過（畫面上是「解除封鎖」）就記成已處理，不然會一直跳回來
    if (h && !state.done[h] && findByText('解除封鎖', '[role="button"]')) { state.done[h] = '已經封鎖過'; save(state); }
    // 從目前這個的下一個開始往後找，不再每次從頭找
    const i = state.queue.findIndex((q) => q.handle === h);
    const order = [...state.queue.slice(i + 1), ...state.queue.slice(0, i + 1)];
    const todo = order.find((q) => !state.done[q.handle] && q.handle !== h);
    if (!todo) { msg('佇列已全部處理完'); return; }
    location.href = `/@${todo.handle}`;
  }

  // 看過覺得是正常人：記成已略過，佇列繞回來也不會再停在這裡
  function skip() {
    const h = currentHandle();
    if (busy || !h) return;
    state.done[h] = '已略過';
    save(state); render();
    next();
  }

  document.addEventListener('keydown', (e) => {
    if (closing) return;
    if (e.key === 'Escape' && state.scan) { state.scan = null; save(state); msg('掃描同夥已中止'); return; }
    if (e.key === 'Escape' && state.auto) { setAuto(false); return; }
    const k = e.key.toLowerCase();
    if (k !== 'j' && k !== 'k') return;
    const t = e.target;
    if (t && (t.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(t.tagName))) return;
    k === 'j' ? next() : skip();
  });

  // Threads 是單頁應用，換頁不會重新載入；網址變了就重畫面板
  let lastPath = location.pathname;
  let skipping = false;
  setInterval(() => {
    if (location.pathname !== lastPath) { lastPath = location.pathname; skipping = false; state = load(); state.seeds = state.seeds || {}; state.words = state.words || []; render(); }
    scanStep();
    // 帳號已刪除或被停權時，Threads 會顯示「這個頁面真的走丟了」：記成已處理，1.5 秒後自動跳下一個
    const h = currentHandle();
    if (!h || skipping || busy || state.done[h] || !document.body.innerText.includes('頁面真的走丟了')) return;
    skipping = true;
    state.done[h] = '帳號不存在';
    save(state); render();
    msg('這個帳號已不存在，1.5 秒後跳下一個…');
    setTimeout(next, 1500);
  }, 500);

  // 自動模式：目前這頁在佇列裡又還沒處理，就等冷卻時間到自動按「檢舉＋封鎖」（勾了只封鎖就按「只封鎖」）；做完 run() 會自己跳下一個
  setInterval(() => {
    if (!state.auto || busy || skipping) return;
    const h = currentHandle();
    if (!h || state.done[h] || !state.queue.some((q) => q.handle === h)) return;
    const wait = state.lastAction + COOLDOWN_MS - Date.now();
    if (wait > 0) { msg(`自動模式：冷卻中，${Math.ceil(wait / 1000)} 秒後處理 @${h}（Esc 停）`); return; }
    run(!state.autoBlockOnly);
  }, 500);
  render();
})();
