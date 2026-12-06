// ============================================================
// novelImporter/proofreadUi.js - 译文校对（原文对照）：界面
//
// 在「小说导入改写」弹窗里开一个全屏页：选外文原文和中文译文 → 按章对齐、按「每层字数」分层 →
// 每层让 AI 对照原文挑出有问题的句子 → 一条条采用 / 不采用 / 改一下 → 导出校对后的译文（原文件不动）。
//
// 逻辑在 proofread.js（window.NovelImporterProofread），网络、存储、导出借用 ui.js 交出来的 hub。
// 挂到 window.NovelImporterProofreadUI，入口 open(hub)。
// ============================================================

(function () {
    'use strict';

    const P = window.NovelImporterProofread;
    const KV_TEXT = 'proofread-text';
    const KV_STATE = 'proofread-state';
    const TYPE_COLOR = { 误译: 'red', 漏译: 'orange', 多译: 'orange', 术语: 'blue', 不通顺: 'violet', 存疑句: 'blue' };
    const STATUS_TEXT = { todo: '未定', ok: '采用', no: '不采用' };

    let H = null; // ui.js 的 hub
    const S = {
        restored: false,
        srcName: '',
        tgtName: '',
        srcText: '',
        tgtText: '',
        // 下面这些按上面两份文本算出来
        sLines: [],
        tLines: [],
        sc: [],
        tc: [],
        al: null,
        layers: [],
        keys: [],
        // 要存的
        cfg: { ...P.DEFAULTS },
        glossary: [],
        results: {}, // key -> {status, error, usage, raw, doubts, time, note}
        items: [], // {id, key, n, type, src, find, replace, note, at, status, edit}
        nextId: 1,
        // 界面
        view: 'home',
        cur: 0,
        filter: 'all',
        running: false,
        ctl: null,
        live: new Map(),
        liveKey: '',
        openCtx: new Set(),
        openEdit: new Set(),
    };

    const esc = (s) => H.esc(s);
    const $ = (id) => document.getElementById(id);
    const fmt = (n) => (n >= 10000 ? `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)}万` : String(n));

    // ============================================
    // 存取
    // ============================================

    let saveTimer = null;
    function save() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            H.kvPut(KV_STATE, { cfg: S.cfg, glossary: S.glossary, results: S.results, items: S.items, nextId: S.nextId, srcName: S.srcName, tgtName: S.tgtName }).catch((e) => H.log(`译文校对：保存进度失败：${e.message}`));
        }, 800);
    }

    function saveTexts() {
        return H.kvPut(KV_TEXT, { srcName: S.srcName, tgtName: S.tgtName, srcText: S.srcText, tgtText: S.tgtText });
    }

    async function restore() {
        if (S.restored) return;
        S.restored = true;
        const t = await H.kvGet(KV_TEXT);
        const st = await H.kvGet(KV_STATE);
        if (st) {
            S.cfg = { ...P.DEFAULTS, ...(st.cfg || {}) };
            S.glossary = P.normalizeGlossary(st.glossary);
            S.results = st.results || {};
            S.items = Array.isArray(st.items) ? st.items : [];
            S.nextId = st.nextId || S.items.reduce((m, it) => Math.max(m, it.id + 1), 1);
            // 上次关掉时还在跑的层算没跑完
            for (const k of Object.keys(S.results)) if (S.results[k].status === 'running') delete S.results[k];
        }
        if (t) {
            S.srcName = t.srcName || '';
            S.tgtName = t.tgtName || '';
            S.srcText = t.srcText || '';
            S.tgtText = t.tgtText || '';
        }
        rebuild();
    }

    /** 每层字数和「分层与清洗」里的是同一个设置 */
    function layerChars() {
        return Math.max(2000, Number(H.settings().layerChars) || 15000);
    }

    /** 按现在的文本、章节规则、每层字数重新对齐和分层。已有的修改按行号记，不受影响 */
    function rebuild() {
        S.sLines = P.normalizeLines(S.srcText);
        S.tLines = P.normalizeLines(S.tgtText);
        if (!S.srcText || !S.tgtText) {
            S.sc = S.tc = S.layers = S.keys = [];
            S.al = null;
            return;
        }
        S.sc = P.splitChapters(S.sLines, S.cfg.sourceRegex || P.DEFAULT_SOURCE_CHAPTER_REGEX);
        S.tc = P.splitChapters(S.tLines, S.cfg.targetRegex || P.DEFAULT_TARGET_CHAPTER_REGEX);
        S.al = P.alignChapters(S.sc, S.tc);
        S.layers = P.buildLayers(S.al.pairs, S.sc, S.tc, layerChars());
        S.keys = S.layers.map((l) => P.layerKey(l, S.al.pairs, S.sc, S.tc));
        if (S.cur >= S.layers.length) S.cur = 0;
    }

    function content(i) {
        return P.layerContent(S.layers[i], S.al.pairs, S.sc, S.tc, S.sLines, S.tLines);
    }

    /** 修改属于哪一层：按译文行号落在哪层的范围里（重新分层后也对） */
    function layerOfLine(line) {
        for (let i = 0; i < S.layers.length; i++) {
            const l = S.layers[i];
            const a = S.tc[S.al.pairs[l.from].t].start;
            const b = S.tc[S.al.pairs[l.to].t].end;
            if (line >= a && line < b) return i;
        }
        return -1;
    }

    function itemsOf(i) {
        const key = S.keys[i];
        const l = S.layers[i];
        const a = S.tc[S.al.pairs[l.from].t].start;
        const b = S.tc[S.al.pairs[l.to].t].end;
        return S.items.filter((it) => (it.at ? it.at.line >= a && it.at.line < b : it.key === key));
    }

    /** 这层每一章在译文里从哪行开始：改了每层字数重新分层后，按章看哪些已经校对过 */
    function chapterStarts(i) {
        const l = S.layers[i];
        return S.al.pairs.slice(l.from, l.to + 1).map((p) => S.tc[p.t].start);
    }

    function resultOf(i) {
        const own = S.results[S.keys[i]];
        if (own) return own;
        // 重新分层后这层是新的，但里面的章节以前都校对过了：算校对过
        const done = new Set();
        for (const r of Object.values(S.results)) if (r.status === 'done' && r.chapters) r.chapters.forEach((x) => done.add(x));
        const starts = chapterStarts(i);
        return starts.length && starts.every((x) => done.has(x)) ? { status: 'done', merged: true } : null;
    }

    // ============================================
    // 读文件
    // ============================================

    async function readFile(file) {
        if (/\.epub$/i.test(file.name)) {
            const r = await H.parseEpub(await file.arrayBuffer());
            return String(r.text || '').replace(/^〔插图\d+〕$/gm, '');
        }
        return H.decodeTxt(file);
    }

    async function onFile(which, file) {
        if (!file) return;
        if (S.running) return H.toast('正在校对，先停止再换文件', 'warning');
        let text;
        try {
            text = await readFile(file);
        } catch (e) {
            return H.toast(`读取失败：${e.message}`, 'error');
        }
        if (!text.trim()) return H.toast('文件是空的', 'warning');
        if (which === 'tgt') {
            const decided = S.items.filter((it) => it.status !== 'todo').length;
            if (S.tgtText && S.tgtText !== text && S.items.length) {
                if (!confirm(`换了译文，已有的 ${S.items.length} 条校对结果${decided ? `（其中 ${decided} 条已经采用或不采用）` : ''}会清空。确定吗？\n\n想留着的话先点「导出修改清单」。`)) return;
                S.items = [];
                S.results = {};
            }
            S.tgtText = text;
            S.tgtName = file.name;
        } else {
            if (S.srcText && S.srcText !== text && Object.keys(S.results).length && !confirm('换了原文，已经校对过的层会标成要重新校对（已有的修改建议留着）。确定吗？')) return;
            if (S.srcText !== text) S.results = {};
            S.srcText = text;
            S.srcName = file.name;
        }
        await saveTexts().catch((e) => H.toast(`存不进浏览器（${e.message}），关掉页面后要重新选文件`, 'warning'));
        rebuild();
        save();
        H.log(`译文校对：读取${which === 'tgt' ? '译文' : '原文'} ${file.name}，${fmt(P.countChars(text))} 字`);
        render();
    }

    // ============================================
    // 校对一层
    // ============================================

    async function ask(prompt, withPreset, key) {
        const messages = withPreset ? H.presetMessages(prompt) : null;
        const r = await H.chat(messages || [{ role: 'user', content: prompt }], {
            which: S.cfg.model,
            signal: S.ctl && S.ctl.signal,
            maxTokens: Math.max(8000, Number(H.settings().maxTokens) || 0),
            onChunk: (_d, full) => {
                S.live.set(key, full);
                S.liveKey = key;
                renderLive();
            },
        });
        return r;
    }

    function addUsage(acc, u) {
        if (!u) return;
        acc.input += Number(u.prompt_tokens || u.input_tokens || 0);
        acc.output += Number(u.completion_tokens || u.output_tokens || 0);
    }

    async function runLayer(i, note = '') {
        const key = S.keys[i];
        const c = content(i);
        const old = itemsOf(i);
        const prompt = P.buildPrompt(c, { glossary: S.glossary, fluency: S.cfg.fluency, doubtMarks: S.cfg.doubtMarks, extra: S.cfg.extra, note, prevItems: note ? old.map((it) => ({ ...it, find: it.find, replace: P.effectiveReplace(it) })) : [] });
        S.results[key] = { ...(S.results[key] || {}), status: 'running', error: '' };
        render();
        const usage = { input: 0, output: 0, estimated: false };
        const mode = S.cfg.usePreset || 'off';
        let parsed = null;
        let raw = '';
        let lastErr = '';
        const tries = mode === 'fail' ? [false, true] : [mode === 'on', mode === 'on'];
        for (const withPreset of tries) {
            if (S.ctl && S.ctl.signal.aborted) throw new Error('ABORTED');
            const r = await ask(prompt, withPreset, key);
            raw = r.text || '';
            if (r.usage) addUsage(usage, r.usage);
            else {
                usage.input += P.estimateTokens(prompt);
                usage.output += P.estimateTokens(raw);
                usage.estimated = true;
            }
            parsed = P.parseReply(raw);
            if (parsed.ok) break;
            lastErr = parsed.error;
            H.log(`译文校对：第 ${i + 1} 层${parsed.error}${withPreset || mode !== 'fail' ? '' : '，套上酒馆预设再试一次'}`);
        }
        S.live.delete(key);
        if (!parsed || !parsed.ok) {
            S.results[key] = { status: 'failed', error: lastErr || '回复不合格', raw: raw.slice(0, 200000), usage, time: Date.now() };
            return false;
        }
        // 这层旧的建议换成新的
        const oldIds = new Set(old.map((it) => it.id));
        S.items = S.items.filter((it) => !oldIds.has(it.id));
        const seen = new Set();
        let lost = 0;
        for (const it of parsed.items) {
            const at = P.locate(it, c.paras, S.tLines);
            const sig = at ? `${at.line}:${at.pos}:${at.len}` : `x:${it.find}`;
            if (seen.has(sig)) continue;
            seen.add(sig);
            if (!at) lost++;
            S.items.push({ id: S.nextId++, key, n: it.n, type: it.type, src: it.src, find: at ? at.orig : it.find, replace: it.replace, note: it.note, at, status: 'todo' });
        }
        const g = P.mergeGlossary(S.glossary, parsed.terms);
        S.glossary = g.list;
        const doubts = P.findDoubts(c.paras).length;
        S.results[key] = { status: 'done', raw: raw.slice(0, 200000), usage, doubts, lost, note, truncated: !!parsed.truncated, chapters: chapterStarts(i), time: Date.now() };
        H.log(`译文校对：第 ${i + 1} 层完成，${parsed.items.length} 条建议${lost ? `（${lost} 条在译文里没找到原句）` : ''}${g.added.length ? `，新术语 ${g.added.length} 个` : ''}`);
        return true;
    }

    function apiReady() {
        const s = H.settings();
        if (!s.apiEndpoint || !s.apiModel) {
            H.toast('先在设置「API」里填好接口地址和模型', 'warning');
            return false;
        }
        return true;
    }

    /** list：要校对的层号；不给就是所有没校对完的 */
    async function runMany(list, note = '') {
        if (S.running) return;
        if (!S.layers.length) return H.toast('先选好原文和译文', 'warning');
        if (!apiReady()) return;
        const todo = list || S.layers.map((_l, i) => i).filter((i) => (resultOf(i) || {}).status !== 'done');
        if (!todo.length) return H.toast('全部层都校对过了。要重来就点进某一层「重新校对」', 'info');
        S.running = true;
        S.ctl = new AbortController();
        render();
        let next = 0;
        let ok = 0;
        let failed = 0;
        const worker = async () => {
            while (next < todo.length && !S.ctl.signal.aborted) {
                const i = todo[next++];
                try {
                    if (await runLayer(i, note)) ok++;
                    else failed++;
                } catch (e) {
                    const key = S.keys[i];
                    S.live.delete(key);
                    if (e.message === 'ABORTED' || S.ctl.signal.aborted) {
                        if (S.results[key] && S.results[key].status === 'running') delete S.results[key];
                        break;
                    }
                    failed++;
                    S.results[key] = { status: 'failed', error: e.message, time: Date.now() };
                    H.log(`译文校对：第 ${i + 1} 层失败：${e.message}`);
                }
                save();
                render();
            }
        };
        const n = Math.max(1, Math.min(8, Number(S.cfg.concurrency) || 1, todo.length));
        await Promise.all(Array.from({ length: n }, worker));
        const stopped = S.ctl.signal.aborted;
        S.running = false;
        S.ctl = null;
        S.live.clear();
        save();
        render();
        H.toast(stopped ? `已停止：校对完 ${ok} 层` : `校对完 ${ok} 层${failed ? `，${failed} 层失败（点开那层可以重试）` : ''}`, failed ? 'warning' : 'success');
    }

    function stop() {
        if (S.ctl) S.ctl.abort();
    }

    // ============================================
    // 导出
    // ============================================

    function baseName(n) {
        return String(n || '译文').replace(/\.[^.]+$/, '');
    }

    function exportFixed() {
        if (!S.tgtText) return H.toast('先选译文', 'warning');
        const r = P.applyItems(S.tLines, S.items);
        if (!r.applied && !confirm('还没有采用任何修改，导出的会和原译文一样。继续吗？')) return;
        H.saveExport(r.text, `${baseName(S.tgtName)}-校对后.txt`, 'text/plain');
        H.log(`译文校对：导出校对后的译文，换了 ${r.applied} 处${r.skipped.length ? `，${r.skipped.length} 处没用上（${[...new Set(r.skipped.map((s) => s.reason))].join('、')}）` : ''}`);
        if (r.skipped.length) H.toast(`${r.skipped.length} 条采用了但没换进去，日志里有原因`, 'warning');
    }

    function exportList(all) {
        const list = all ? S.items : S.items.filter((it) => it.status === 'ok');
        if (!list.length) return H.toast(all ? '还没有校对结果' : '还没有采用的修改', 'warning');
        H.saveExport(`# ${baseName(S.tgtName)} 修改清单\n${P.changeList(S.items, S.tc, { all })}`, `${baseName(S.tgtName)}-${all ? '全部校对建议' : '修改清单'}.txt`, 'text/plain');
    }

    function exportTask() {
        const data = { kind: 'novel-proofread', version: 1, srcName: S.srcName, tgtName: S.tgtName, srcText: S.srcText, tgtText: S.tgtText, cfg: S.cfg, glossary: S.glossary, results: S.results, items: S.items, nextId: S.nextId };
        H.saveExport(JSON.stringify(data), `${baseName(S.tgtName)}-校对进度-${H.stamp()}.json`, 'application/json');
    }

    async function importTask(file) {
        if (S.running) return H.toast('正在校对，先停止', 'warning');
        let d;
        try {
            d = JSON.parse(await file.text());
        } catch (e) {
            return H.toast('不是校对进度文件', 'error');
        }
        if (!d || d.kind !== 'novel-proofread') return H.toast('不是校对进度文件', 'error');
        if ((S.items.length || S.srcText) && !confirm('导入会替换现在的校对进度，确定吗？')) return;
        Object.assign(S, { srcName: d.srcName || '', tgtName: d.tgtName || '', srcText: d.srcText || '', tgtText: d.tgtText || '', cfg: { ...P.DEFAULTS, ...(d.cfg || {}) }, glossary: P.normalizeGlossary(d.glossary), results: d.results || {}, items: d.items || [], nextId: d.nextId || 1 });
        await saveTexts().catch(() => {});
        rebuild();
        save();
        render();
        H.toast('已导入校对进度', 'success');
    }

    // ============================================
    // 界面
    // ============================================

    function html() {
        return `<div id="nim-pf" class="nim-sheet" hidden><div class="nim-sheet-box nim-pf-box" role="dialog" aria-label="译文校对">
          <div class="nim-sheet-head"><button class="nim-icon-btn" data-pf="back" id="nim-pf-back" title="返回" hidden>‹</button><div class="nim-pf-title"><b id="nim-pf-title">译文校对（原文对照）</b><div id="nim-pf-sub" class="nim-muted nim-ellipsis"></div></div><button class="nim-icon-btn" data-pf="close" title="关闭">✕</button></div>
          <div id="nim-pf-body" class="nim-sheet-body"></div>
          <div class="nim-sheet-foot nim-pf-foot">
            <div class="nim-pf-prog"><span id="nim-pf-prog"></span><div class="nim-bar"><div id="nim-pf-bar" class="nim-bar-fill"></div></div></div>
            <button id="nim-pf-start" class="nim-btn primary" data-pf="start">开始校对</button>
            <button id="nim-pf-stop" class="nim-btn danger-ghost" data-pf="stop" hidden>停止</button>
          </div>
        </div></div>`;
    }

    const STYLE = `
#nim-pf .nim-pf-box{width:min(760px,100%);height:min(900px,100%);}
#nim-pf .nim-pf-title{flex:1;min-width:0;margin:0 8px;}
#nim-pf .nim-pf-foot{flex-wrap:wrap;}
#nim-pf .nim-pf-prog{flex:1 1 160px;min-width:0;font-size:12px;color:var(--muted);display:flex;flex-direction:column;gap:5px;}
#nim-pf .nim-pf-sec{border:1px solid var(--line);border-radius:14px;background:var(--surface);padding:12px 14px;display:flex;flex-direction:column;gap:8px;}
#nim-pf .nim-pf-sec>b{font-size:13px;}
#nim-pf .nim-pf-file{display:flex;align-items:center;gap:10px;}
#nim-pf .nim-pf-file>div{flex:1;min-width:0;}
#nim-pf .nim-pf-file .nim-btn{flex:none;}
#nim-pf .nim-pf-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;}
#nim-pf .nim-pf-stat{padding:8px;border-radius:10px;background:var(--bg);border:1px solid var(--line);text-align:center;font-size:11px;color:var(--muted);}
#nim-pf .nim-pf-stat b{display:block;font-size:16px;color:var(--text);}
#nim-pf .nim-pf-layer{display:flex;align-items:center;gap:10px;width:100%;padding:11px 12px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--text);font:inherit;text-align:left;cursor:pointer;}
#nim-pf .nim-pf-layer .nim-pf-lmain{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;}
#nim-pf .nim-pf-layers{display:flex;flex-direction:column;gap:6px;}
#nim-pf .nim-pf-item{border:1px solid var(--line);border-radius:12px;background:var(--surface);padding:11px 12px;display:flex;flex-direction:column;gap:7px;font-size:14px;line-height:1.65;}
#nim-pf .nim-pf-item.ok{border-color:rgba(60,207,145,.55);}
#nim-pf .nim-pf-item.no{opacity:.55;}
#nim-pf .nim-pf-ihead{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);flex-wrap:wrap;}
#nim-pf .nim-pf-src{font-size:13px;color:var(--muted);}
#nim-pf .nim-pf-del{background:rgba(240,100,100,.22);color:#ffb3b3;text-decoration:line-through;border-radius:3px;}
#nim-pf .nim-pf-add{background:rgba(60,207,145,.22);color:#9ff0c9;border-radius:3px;}
#nim-pf .nim-pf-lbl{display:inline-block;min-width:2.6em;font-size:11px;color:var(--muted);}
#nim-pf .nim-pf-acts{display:flex;gap:6px;flex-wrap:wrap;}
#nim-pf .nim-pf-acts .nim-btn{flex:1;}
#nim-pf .nim-btn.on-ok{background:var(--ok);border-color:var(--ok);color:#06281a;}
#nim-pf .nim-btn.on-no{background:var(--surface2);border-color:var(--bad);color:var(--bad);}
#nim-pf .nim-pf-ctx{font-size:13px;color:var(--muted);padding:8px 10px;border-radius:8px;background:var(--bg);}
#nim-pf .nim-pf-ctx mark{background:rgba(242,180,65,.3);color:var(--text);}
#nim-pf .nim-pf-warn{font-size:12px;color:var(--warn);}
#nim-pf .nim-pf-chips{display:flex;gap:6px;flex-wrap:wrap;}
#nim-pf .nim-pf-live{max-height:30vh;}
#nim-pf .nim-pf-pairs{max-height:40vh;overflow:auto;font-size:12px;display:flex;flex-direction:column;gap:2px;}
#nim-pf .nim-pf-pair{display:flex;gap:6px;padding:3px 0;border-bottom:1px solid var(--line);}
#nim-pf .nim-pf-pair span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
#nim-pf .nim-pf-pair.odd{color:var(--warn);}
@media (max-width:760px){
  #nim-pf .nim-pf-box{height:100%;max-height:100%;border-radius:0;}
  #nim-pf .nim-pf-stats{grid-template-columns:repeat(2,1fr);}
  #nim-pf .nim-pf-foot .nim-btn{flex:1 1 40%;}
}`;

    function setHead(title, sub, back) {
        $('nim-pf-title').textContent = title;
        $('nim-pf-sub').textContent = sub || '';
        $('nim-pf-back').hidden = !back;
    }

    function layerRange(i) {
        const l = S.layers[i];
        const a = S.tc[S.al.pairs[l.from].t];
        const b = S.tc[S.al.pairs[l.to].t];
        const t = (c) => c.title || '（开头）';
        return l.from === l.to ? t(a) : `${t(a)} ～ ${t(b)}`;
    }

    function counts(list) {
        const c = { todo: 0, ok: 0, no: 0 };
        for (const it of list) c[it.status] = (c[it.status] || 0) + 1;
        return c;
    }

    function tokenSum() {
        let input = 0;
        let output = 0;
        let est = false;
        for (const r of Object.values(S.results)) {
            if (!r.usage) continue;
            input += r.usage.input || 0;
            output += r.usage.output || 0;
            est = est || r.usage.estimated;
        }
        return { input, output, est };
    }

    function renderFoot() {
        const total = S.layers.length;
        const done = S.layers.filter((_l, i) => (resultOf(i) || {}).status === 'done').length;
        const tk = tokenSum();
        $('nim-pf-prog').textContent = total ? `已校对 ${done}/${total} 层${tk.input ? ` · 输入 ${fmt(tk.input)} / 输出 ${fmt(tk.output)} token${tk.est ? '（估算）' : ''}` : ''}${S.running ? ' · 校对中…' : ''}` : '先选原文和译文';
        $('nim-pf-bar').style.width = total ? `${(done / total) * 100}%` : '0';
        $('nim-pf-start').hidden = S.running;
        $('nim-pf-stop').hidden = !S.running;
        $('nim-pf-start').textContent = !done ? '开始校对' : done < total ? '继续校对' : '全部校对完了';
        $('nim-pf-start').disabled = !total || done === total;
    }

    function fileRow(which) {
        const name = which === 'src' ? S.srcName : S.tgtName;
        const text = which === 'src' ? S.srcText : S.tgtText;
        const chaps = which === 'src' ? S.sc : S.tc;
        const label = which === 'src' ? '原文（日文）' : '译文（中文）';
        const state = name ? `${esc(name)} · ${fmt(P.countChars(text))} 字${chaps.length ? ` · ${chaps.filter((c) => c.title).length} 章` : ''}` : '还没选';
        return `<div class="nim-pf-file"><div><b>${label}</b><div class="nim-muted nim-ellipsis">${state}</div></div><label class="nim-btn sm">${name ? '换一个' : '选文件'}<input type="file" data-pf-file="${which}" accept=".txt,.epub" hidden></label></div>`;
    }

    function alignHtml() {
        if (!S.al) return '';
        const al = S.al;
        const odd = al.pairs.filter((p) => p.odd);
        const t = (c) => esc(c.title || '（第一章之前）');
        const warn = [];
        if (al.onlySource.length) warn.push(`原文多出 ${al.onlySource.length} 章没对上：${al.onlySource.slice(0, 5).map((i) => t(S.sc[i])).join('、')}${al.onlySource.length > 5 ? ' 等' : ''}`);
        if (al.onlyTarget.length) warn.push(`译文多出 ${al.onlyTarget.length} 段没对上：${al.onlyTarget.slice(0, 5).map((i) => t(S.tc[i])).join('、')}${al.onlyTarget.length > 5 ? ' 等' : ''}（译者前言这种正常）`);
        if (odd.length) warn.push(`${odd.length} 章字数比例和全书差很多，可能漏译了一大段或者对错了章（下面标黄）`);
        const pairs = al.pairs
            .map((p) => `<div class="nim-pf-pair ${p.odd ? 'odd' : ''}"><span>${t(S.sc[p.s])}</span><span>${t(S.tc[p.t])}</span><span style="flex:none">${fmt(S.sc[p.s].chars)} → ${fmt(S.tc[p.t].chars)}</span></div>`)
            .join('');
        return `<div class="nim-pf-sec"><b>章节对齐</b>
          <div>对上 <b>${al.pairs.length}</b> 章，按每层约 ${fmt(layerChars())} 字（只在章与章之间切）分成 <b>${S.layers.length}</b> 层。</div>
          ${warn.map((w) => `<div class="nim-pf-warn">⚠️ ${w}</div>`).join('')}
          ${al.pairs.length < 2 ? '<div class="nim-pf-warn">⚠️ 章节几乎没认出来，在下面「设置」里改章节标题规则</div>' : ''}
          <details class="nim-fold"><summary>看每一章怎么对的</summary><div class="nim-pf-pairs">${pairs}</div></details>
        </div>`;
    }

    function cfgHtml() {
        const c = S.cfg;
        const sel = (k, opts) => `<select class="nim-input" data-pf-cfg="${k}">${opts.map(([v, t]) => `<option value="${v}" ${String(c[k]) === String(v) ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
        const chk = (k, t, hint) => `<label class="nim-check"><input type="checkbox" data-pf-cfg="${k}" ${c[k] ? 'checked' : ''}><span class="nim-switch"></span><span>${t}<span class="nim-hint">${hint}</span></span></label>`;
        return `<details class="nim-pf-sec nim-fold" id="nim-pf-cfg"><summary><b>设置</b> <span class="nim-muted">每层 ${fmt(layerChars())} 字 · ${c.model === 'side' ? '预扫描模型' : '主模型'} · 同时 ${c.concurrency} 层</span></summary>
          <div class="nim-field"><label>每层字数 <span class="nim-hint">和「分层与清洗」的每层字数是同一个设置；会上下浮动到完整的一章，一章不拆开</span></label><input class="nim-input" type="number" min="2000" step="1000" data-pf-layer value="${layerChars()}"></div>
          <div class="nim-field"><label>用哪个模型</label>${sel('model', [
              ['main', `主 API（${esc(H.settings().apiModel || '没填')}）`],
              ['side', `剧情地图的预扫描模型（${esc(H.modelName('side') || '没填，用主 API')}）`],
          ])}</div>
          <div class="nim-field"><label>同时校对几层</label><input class="nim-input" type="number" min="1" max="8" data-pf-cfg="concurrency" value="${c.concurrency}"></div>
          <div class="nim-field"><label>套用酒馆预设 <span class="nim-hint">AI 拒绝校对时用</span></label>${sel('usePreset', [
              ['off', '不套'],
              ['fail', 'AI 没按格式回时套上再试一次'],
              ['on', '每层都套'],
          ])}</div>
          ${chk('fluency', '也改读不通的句子', '关掉就只查误译、漏译、术语，不动文笔')}
          ${chk('doubtMarks', '重点核对（）里的存疑句', '译者拿不准的句子用括号括起来的：译对了就去掉括号，译错了改对再去掉括号')}
          <div class="nim-field"><label>额外要求 <span class="nim-hint">每层都会带上，例如「主角自称统一用『我』」</span></label><textarea class="nim-input nim-textarea" rows="3" data-pf-cfg="extra">${esc(c.extra || '')}</textarea></div>
          <div class="nim-field"><label>术语表（日文 → 译名，一行一条） <span class="nim-hint">校对时 AI 会把新出现的专有名词按译文现在的译法加进来</span></label><textarea class="nim-input nim-textarea" rows="5" data-pf-gloss>${esc(P.glossaryToLines(S.glossary))}</textarea>
            <div class="nim-row"><button class="nim-btn sm" data-pf="gloss-nim">从「小说导入改写」的术语表读取</button></div></div>
          <div class="nim-field"><label>原文章节标题规则（正则，留空用默认）</label><input class="nim-input" data-pf-cfg="sourceRegex" value="${esc(c.sourceRegex || '')}" placeholder="默认认第1話、１話、第一章、プロローグ、幕間……"></div>
          <div class="nim-field"><label>译文章节标题规则（正则，留空用默认）</label><input class="nim-input" data-pf-cfg="targetRegex" value="${esc(c.targetRegex || '')}" placeholder="默认认第1话、第一章、序章、尾声、番外……"></div>
          <div class="nim-row"><button class="nim-btn sm" data-pf="relayer">按现在的规则重新对齐分层</button></div>
        </details>`;
    }

    function layerRow(i) {
        const r = resultOf(i);
        const list = itemsOf(i);
        const c = counts(list);
        const l = S.layers[i];
        const st = !r ? '<span class="nim-tag">没校对</span>' : r.status === 'running' ? '<span class="nim-tag blue">校对中</span>' : r.status === 'failed' ? '<span class="nim-tag red">失败</span>' : list.length ? `<span class="nim-tag ${c.todo ? 'orange' : ''}">${list.length} 条${c.todo ? ` · ${c.todo} 未定` : ''}</span>` : '<span class="nim-tag">没问题</span>';
        const odd = S.al.pairs.slice(l.from, l.to + 1).some((p) => p.odd);
        return `<button class="nim-pf-layer" data-pf-layer-open="${i}"><span class="nim-pf-lmain"><span><b>第 ${i + 1} 层</b> <span class="nim-muted">${fmt(l.chars)} 字</span></span><span class="nim-muted nim-ellipsis">${esc(layerRange(i))}</span></span>${odd ? '<span class="nim-tag orange">字数可疑</span>' : ''}${st}<span class="nim-chev r"></span></button>`;
    }

    function renderHome() {
        const c = counts(S.items);
        setHead('译文校对（原文对照）', S.tgtName ? baseName(S.tgtName) : '', false);
        const ready = S.layers.length > 0;
        const failed = S.layers.map((_l, i) => i).filter((i) => (resultOf(i) || {}).status === 'failed');
        $('nim-pf-body').innerHTML = `
          <div class="nim-muted">拿日文原文对照你的中文译文，每层让 AI 挑出误译、漏译、读不通的句子和（）里拿不准的句子，给出改法。你一条条确认后，导出一份新的译文；原来的译文文件不会被改。</div>
          <div class="nim-pf-sec">${fileRow('src')}${fileRow('tgt')}</div>
          ${alignHtml()}
          ${cfgHtml()}
          ${
              ready
                  ? `<div class="nim-pf-stats"><div class="nim-pf-stat"><b>${S.items.length}</b>条建议</div><div class="nim-pf-stat"><b>${c.todo}</b>未定</div><div class="nim-pf-stat"><b>${c.ok}</b>采用</div><div class="nim-pf-stat"><b>${c.no}</b>不采用</div></div>
          <div class="nim-pf-sec"><b>导出</b>
            <div class="nim-muted">导出的是一份新文件，只换掉「采用」的句子，其余一个字不动（空行、缩进都保留）。</div>
            <div class="nim-row" style="margin-top:0"><button class="nim-btn sm primary" data-pf="export">导出校对后的译文</button><button class="nim-btn sm" data-pf="export-list">导出修改清单</button><button class="nim-btn sm" data-pf="export-all">导出全部建议</button></div>
            <div class="nim-row" style="margin-top:0"><button class="nim-btn sm" data-pf="accept-all" ${c.todo ? '' : 'disabled'}>所有未定的都采用</button><button class="nim-btn sm" data-pf="task-export">导出校对进度</button><label class="nim-btn sm">导入校对进度<input type="file" data-pf-task accept=".json" hidden></label></div>
          </div>
          <details class="nim-fold" id="nim-pf-livebox" ${S.running ? 'open' : ''}><summary>实时输出</summary><pre id="nim-pf-live" class="nim-pre nim-pf-live"></pre></details>
          ${failed.length ? `<div class="nim-row" style="margin-top:0"><span class="nim-pf-warn nim-grow">${failed.length} 层失败</span><button class="nim-btn sm" data-pf="retry-failed" ${S.running ? 'disabled' : ''}>重试失败的层</button></div>` : ''}
          <div class="nim-pf-layers">${S.layers.map((_l, i) => layerRow(i)).join('')}</div>`
                  : `<div class="nim-empty">选好原文和译文后，这里会列出每一层</div>
          <div class="nim-row" style="margin-top:0"><label class="nim-btn sm">导入校对进度<input type="file" data-pf-task accept=".json" hidden></label></div>`
          }`;
        renderLive();
    }

    function ctxHtml(it) {
        if (!it.at) return '';
        const t = S.tLines[it.at.line];
        return `<div class="nim-pf-ctx">${esc(t.slice(0, it.at.pos))}<mark>${esc(t.substr(it.at.pos, it.at.len))}</mark>${esc(t.slice(it.at.pos + it.at.len))}</div>`;
    }

    function itemHtml(it) {
        const rep = P.effectiveReplace(it);
        const d = P.diffMiddle(it.find, rep);
        const edited = it.edit !== undefined && it.edit !== null;
        return `<div class="nim-pf-item ${it.status}" data-pf-item="${it.id}">
          <div class="nim-pf-ihead"><span class="nim-tag ${TYPE_COLOR[it.type] || ''}">${esc(it.type)}</span>${it.at ? `<span>第 ${it.at.line + 1} 行</span>` : ''}${it.at && it.at.loose ? '<span title="AI 抄的句子标点和译文不完全一样，按文字对上的">大致对上</span>' : ''}${edited ? '<span class="nim-tag violet">改过</span>' : ''}<span class="nim-grow-sp" style="flex:1"></span><span>${STATUS_TEXT[it.status]}</span></div>
          ${it.src ? `<div class="nim-pf-src"><span class="nim-pf-lbl">原文</span>${esc(it.src)}</div>` : ''}
          <div><span class="nim-pf-lbl">原译</span>${esc(d.pre)}<span class="nim-pf-del">${esc(d.a)}</span>${esc(d.post)}</div>
          <div><span class="nim-pf-lbl">改为</span>${esc(d.pre)}<span class="nim-pf-add">${esc(d.b)}</span>${esc(d.post)}</div>
          ${it.note ? `<div class="nim-muted" style="font-size:13px">${esc(it.note)}</div>` : ''}
          ${it.at ? '' : '<div class="nim-pf-warn">在译文里没找到这句（AI 抄错了），采用也换不进去，可以照着自己改</div>'}
          ${S.openCtx.has(it.id) ? ctxHtml(it) : ''}
          ${S.openEdit.has(it.id) ? `<textarea class="nim-input nim-textarea" rows="3" data-pf-edit="${it.id}">${esc(rep)}</textarea><div class="nim-row" style="margin-top:0"><button class="nim-btn sm" data-pf-it="edit-done" data-id="${it.id}">改好了，采用</button>${edited ? `<button class="nim-btn sm ghost" data-pf-it="edit-reset" data-id="${it.id}">恢复 AI 的改法</button>` : ''}</div>` : ''}
          <div class="nim-pf-acts">
            <button class="nim-btn sm ${it.status === 'ok' ? 'on-ok' : ''}" data-pf-it="ok" data-id="${it.id}" ${it.at ? '' : 'disabled'}>采用</button>
            <button class="nim-btn sm ${it.status === 'no' ? 'on-no' : ''}" data-pf-it="no" data-id="${it.id}">不采用</button>
            <button class="nim-btn sm ghost" data-pf-it="edit" data-id="${it.id}" ${it.at ? '' : 'disabled'}>改一下</button>
            <button class="nim-btn sm ghost" data-pf-it="ctx" data-id="${it.id}" ${it.at ? '' : 'disabled'}>整段</button>
          </div>
        </div>`;
    }

    function renderLayer() {
        const i = S.cur;
        if (!S.layers[i]) {
            S.view = 'home';
            return renderHome();
        }
        const r = resultOf(i);
        const all = itemsOf(i).sort((a, b) => (a.at ? a.at.line * 1e5 + a.at.pos : 1e12) - (b.at ? b.at.line * 1e5 + b.at.pos : 1e12));
        const c = counts(all);
        const list = S.filter === 'all' ? all : all.filter((it) => it.status === S.filter);
        setHead(`第 ${i + 1} 层`, layerRange(i), true);
        const doubtsNow = P.findDoubts(content(i).paras).length;
        const tk = r && r.usage ? ` · 输入 ${fmt(r.usage.input)} / 输出 ${fmt(r.usage.output)} token${r.usage.estimated ? '（估算）' : ''}` : '';
        const head = !r
            ? '<div class="nim-muted">这层还没校对</div>'
            : r.status === 'running'
              ? '<div class="nim-muted">校对中…</div>'
              : r.status === 'failed'
                ? `<div class="nim-pf-warn">⚠️ 失败：${esc(r.error || '')}</div>`
                : `<div class="nim-muted">${r.merged ? '改过每层字数，这层的章节之前已经校对过。' : ''}${all.length} 条建议：${c.todo} 未定 · ${c.ok} 采用 · ${c.no} 不采用${r.lost ? ` · ${r.lost} 条没找到原句` : ''}${tk}${r.truncated ? ' · 回复被截断了，后面可能还有没挑出来的，可以在设置「API」把最大输出 tokens 调大再重新校对' : ''}</div>`;
        $('nim-pf-body').innerHTML = `
          ${head}
          ${doubtsNow ? `<div class="nim-muted">这层译文里还有 ${doubtsNow} 处带括号${all.some((it) => it.type === '存疑句') ? `，AI 处理了 ${all.filter((it) => it.type === '存疑句').length} 处` : ''}</div>` : ''}
          <div class="nim-pf-chips">${[
              ['all', `全部 ${all.length}`],
              ['todo', `未定 ${c.todo}`],
              ['ok', `采用 ${c.ok}`],
              ['no', `不采用 ${c.no}`],
          ]
              .map(([k, t]) => `<button class="nim-chip ${S.filter === k ? 'on' : ''}" data-pf-filter="${k}">${t}</button>`)
              .join('')}</div>
          ${all.length ? `<div class="nim-row" style="margin-top:0"><button class="nim-btn sm" data-pf="layer-ok" ${c.todo ? '' : 'disabled'}>这层未定的都采用</button><button class="nim-btn sm" data-pf="layer-no" ${c.todo ? '' : 'disabled'}>这层未定的都不采用</button></div>` : ''}
          ${list.map(itemHtml).join('') || `<div class="nim-empty">${r && r.status === 'done' ? (all.length ? '这个筛选下没有' : 'AI 认为这层没有要改的') : '校对完会列在这里'}</div>`}
          <div class="nim-pf-sec"><b>${r ? '重新校对这层' : '只校对这层'}</b>
            <textarea class="nim-input nim-textarea" rows="2" id="nim-pf-note" placeholder="可以写意见，例如「第3段的『先辈』是学长的意思」「漏译的地方再仔细找找」">${esc((r && r.note) || '')}</textarea>
            <div class="nim-row" style="margin-top:0"><button class="nim-btn sm" data-pf="layer-run" ${S.running ? 'disabled' : ''}>${r ? '重新校对（这层的建议会换成新的）' : '校对这层'}</button></div>
          </div>
          ${r && r.raw ? `<details class="nim-fold"><summary>AI 的原始回复</summary><pre class="nim-pre">${esc(r.raw)}</pre></details>` : ''}
          <details class="nim-fold" id="nim-pf-livebox" ${r && r.status === 'running' ? 'open' : ''}><summary>实时输出</summary><pre id="nim-pf-live" class="nim-pre nim-pf-live"></pre></details>
          <div class="nim-row" style="margin-top:0"><button class="nim-btn sm" data-pf="prev" ${i ? '' : 'disabled'}>‹ 上一层</button><span class="nim-grow-sp" style="flex:1"></span><button class="nim-btn sm" data-pf="next" ${i < S.layers.length - 1 ? '' : 'disabled'}>下一层 ›</button></div>`;
        renderLive();
    }

    let liveRaf = 0;
    function renderLive() {
        if (liveRaf) return;
        liveRaf = requestAnimationFrame(() => {
            liveRaf = 0;
            const el = $('nim-pf-live');
            if (!el) return;
            const key = S.view === 'layer' ? S.keys[S.cur] : S.liveKey;
            const txt = S.live.get(key) || (S.view === 'layer' ? '' : [...S.live.values()].pop() || '');
            const follow = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            el.textContent = txt || (S.running ? '等待回复…' : '没有在校对');
            if (follow) el.scrollTop = el.scrollHeight;
        });
    }

    function render() {
        if (!$('nim-pf') || $('nim-pf').hidden) return;
        const body = $('nim-pf-body');
        // 正在打字时不重画，免得输入框被换掉
        const a = document.activeElement;
        if (a && body.contains(a) && /^(TEXTAREA|INPUT|SELECT)$/.test(a.tagName)) {
            renderFoot();
            renderLive();
            pendingRender = true;
            return;
        }
        const top = body.scrollTop;
        const sameView = render.lastView === `${S.view}:${S.cur}`;
        const cfgOpen = $('nim-pf-cfg') && $('nim-pf-cfg').open;
        if (S.view === 'layer') renderLayer();
        else renderHome();
        if (cfgOpen && $('nim-pf-cfg')) $('nim-pf-cfg').open = true;
        if (sameView) body.scrollTop = top;
        else body.scrollTop = 0;
        render.lastView = `${S.view}:${S.cur}`;
        renderFoot();
    }
    let pendingRender = false;

    function setStatus(ids, status) {
        const set = new Set(ids);
        for (const it of S.items) if (set.has(it.id) && (status !== 'ok' || it.at)) it.status = status;
        save();
        render();
    }

    function bind() {
        const box = $('nim-pf');
        box.addEventListener('focusout', () => {
            if (!pendingRender) return;
            setTimeout(() => {
                const a = document.activeElement;
                if (a && box.contains(a) && /^(TEXTAREA|INPUT|SELECT)$/.test(a.tagName)) return;
                pendingRender = false;
                render();
            }, 0);
        });
        box.addEventListener('change', (ev) => {
            const t = ev.target;
            if (t.dataset.pfFile) return onFile(t.dataset.pfFile, t.files[0]).finally(() => (t.value = ''));
            if (t.dataset.pfTask !== undefined) return importTask(t.files[0]).finally(() => (t.value = ''));
            if (t.dataset.pfLayer !== undefined) {
                const v = Math.max(2000, Math.round(Number(t.value) || 0));
                if (!v || v === layerChars()) return;
                H.setLayerChars(v);
                rebuild();
                H.log(`译文校对：每层字数改成 ${v}，重新分成 ${S.layers.length} 层（已有的校对结果按行号留着）`);
                return render();
            }
            if (t.dataset.pfGloss !== undefined) {
                S.glossary = P.parseGlossaryLines(t.value);
                save();
                return;
            }
            const k = t.dataset.pfCfg;
            if (!k) return;
            if (t.type === 'checkbox') S.cfg[k] = t.checked;
            else if (t.type === 'number') S.cfg[k] = Math.max(1, Math.min(8, Number(t.value) || 1));
            else S.cfg[k] = t.value;
            save();
            if (k === 'sourceRegex' || k === 'targetRegex') {
                rebuild();
                render();
            }
        });
        box.addEventListener('input', (ev) => {
            const t = ev.target;
            if (t.dataset.pfEdit) {
                const it = S.items.find((x) => x.id === Number(t.dataset.pfEdit));
                if (it) {
                    it.edit = t.value === it.replace ? null : t.value;
                    save();
                }
            }
        });
        box.addEventListener('click', (ev) => {
            if (ev.target === box) return;
            const b = ev.target.closest('button');
            if (!b || b.disabled) return;
            if (b.dataset.pfLayerOpen !== undefined) {
                S.cur = Number(b.dataset.pfLayerOpen);
                S.view = 'layer';
                S.filter = 'all';
                return render();
            }
            if (b.dataset.pfFilter) {
                S.filter = b.dataset.pfFilter;
                return render();
            }
            if (b.dataset.pfIt) {
                const id = Number(b.dataset.id);
                const it = S.items.find((x) => x.id === id);
                if (!it) return;
                const act = b.dataset.pfIt;
                if (act === 'ok' || act === 'no') return setStatus([id], it.status === act ? 'todo' : act);
                if (act === 'ctx') S.openCtx.has(id) ? S.openCtx.delete(id) : S.openCtx.add(id);
                else if (act === 'edit') S.openEdit.has(id) ? S.openEdit.delete(id) : S.openEdit.add(id);
                else if (act === 'edit-done') {
                    const ta = box.querySelector(`[data-pf-edit="${id}"]`);
                    if (ta) it.edit = ta.value === it.replace ? null : ta.value;
                    S.openEdit.delete(id);
                    if (ta) ta.blur();
                    pendingRender = false;
                    return setStatus([id], 'ok');
                } else if (act === 'edit-reset') {
                    it.edit = null;
                    S.openEdit.delete(id);
                    save();
                }
                pendingRender = false;
                return render();
            }
            const act = b.dataset.pf;
            if (!act) return;
            if (act === 'close') return close();
            if (act === 'back') {
                S.view = 'home';
                return render();
            }
            if (act === 'start') return runMany();
            if (act === 'stop') return stop();
            if (act === 'retry-failed') return runMany(S.layers.map((_l, i) => i).filter((i) => (resultOf(i) || {}).status === 'failed'));
            if (act === 'export') return exportFixed();
            if (act === 'export-list') return exportList(false);
            if (act === 'export-all') return exportList(true);
            if (act === 'task-export') return exportTask();
            if (act === 'relayer') {
                rebuild();
                return render();
            }
            if (act === 'gloss-nim') {
                const r = P.mergeGlossary(S.glossary, H.glossary());
                S.glossary = r.list;
                save();
                H.toast(r.added.length ? `读到 ${r.added.length} 条新术语` : '没有新的术语', r.added.length ? 'success' : 'info');
                return render();
            }
            if (act === 'accept-all') {
                const ids = S.items.filter((it) => it.status === 'todo' && it.at).map((it) => it.id);
                if (!ids.length) return;
                if (!confirm(`把所有 ${ids.length} 条未定的建议都采用？之后还能逐条改成不采用。`)) return;
                return setStatus(ids, 'ok');
            }
            if (act === 'layer-ok' || act === 'layer-no') {
                const ids = itemsOf(S.cur)
                    .filter((it) => it.status === 'todo')
                    .map((it) => it.id);
                return setStatus(ids, act === 'layer-ok' ? 'ok' : 'no');
            }
            if (act === 'layer-run') {
                const decided = itemsOf(S.cur).filter((it) => it.status !== 'todo').length;
                if (decided && !confirm(`这层已经有 ${decided} 条采用或不采用了，重新校对会换成新的建议。确定吗？`)) return;
                const note = ($('nim-pf-note') || {}).value || '';
                return runMany([S.cur], note);
            }
            if (act === 'prev' || act === 'next') {
                S.cur = Math.max(0, Math.min(S.layers.length - 1, S.cur + (act === 'prev' ? -1 : 1)));
                S.filter = 'all';
                return render();
            }
        });
    }

    async function open(hub) {
        H = hub;
        const modal = document.getElementById('nim-modal');
        if (!modal) return;
        if (!document.getElementById('nim-pf-style')) {
            const st = document.createElement('style');
            st.id = 'nim-pf-style';
            st.textContent = STYLE;
            document.head.appendChild(st);
        }
        if (!$('nim-pf')) {
            const wrap = document.createElement('div');
            wrap.innerHTML = html();
            modal.querySelector('.nim-modal').appendChild(wrap.firstElementChild);
            bind();
        }
        await restore();
        // 「分层与清洗」里可能改了每层字数：每次打开按现在的重分（已有结果按行号留着）
        if (!S.running) rebuild();
        $('nim-pf').hidden = false;
        render.lastView = '';
        render();
    }

    function close() {
        const el = $('nim-pf');
        if (el) el.hidden = true;
    }

    /** 弹窗被关掉重开时 DOM 没了，标一下让下次重新建 */
    function detach() {
        const el = $('nim-pf');
        if (el) el.remove();
    }

    window.NovelImporterProofreadUI = { open, close, detach, _state: S };
})();
