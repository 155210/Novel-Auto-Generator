// ============================================================
// novelImporter/ui.js - 小说导入改写：界面
//
// 依赖 core.js（window.NovelImporterCore）和 stBridge.js（window.NovelImporterST）。
// 挂到 window.NovelImporter，入口 open()。
// ============================================================

(function () {
    'use strict';

    const C = window.NovelImporterCore;
    const ST = window.NovelImporterST;
    const DB_NAME = 'NovelImporterDB';
    const STORE = 'task';
    // 每本书的进度存在 book:编号，书架卡片的信息存在 meta:编号；'current' 是只能存一本书的老版本留下的
    const BOOK_PREFIX = 'book:';
    const META_PREFIX = 'meta:';
    const LEGACY_KEY = 'current';
    const SETTINGS_KEY = 'novelImporterSettings';

    const API_DEFAULTS = {
        // 剧情地图：预扫描用的模型（留空用主 API）、并发、单价、雷点、指令模板
        mapScanModel: '',
        mapScanExtra: '', // 扫描时的额外要求
        // 扫描套不套酒馆预设：off 不套；fail 失败的层套（扫描时失败自动套预设再试一次，重扫失败层直接套）；on 每层都套
        mapScanPreset: 'off',
        mapPlanPreset: 'off',
        // 「拉取模型列表」拉到的模型存下来，主模型和剧情地图的模型都从这里选
        apiModels: [],
        mapScanEndpoint: '',
        mapScanKey: '',
        mapConcurrency: 3,
        mapPriceIn: 0,
        mapPriceOut: 0,
        mapVariants: 2,
        // 「AI 提议改写点」「整体改写方案」发出去的剧情地图最多多少字，超过自动压成简版
        mapPromptChars: 80000,
        mapToxic: '',
        mapTemplates: null,
        // 预设方案：存几套预设，按模型切换（[{name, preset}]，「插件默认」不存，随时能切回）
        presetLibrary: [],
        apiEndpoint: '',
        apiKey: '',
        apiModel: '',
        temperature: 0.7,
        maxTokens: 16000,
        apiTimeout: 300000,
        // 思考强度：空 = 不传，按模型和中转站默认；low/medium/high 作为 reasoning_effort 发出去
        reasoningEffort: '',
        // 额外请求参数（JSON），原样合并进请求体，给不认 reasoning_effort 的中转站用
        extraBody: '',
        // 有请求在跑时放一段听不见的声音，页面切到后台不容易被浏览器 / 系统暂停
        keepAlive: true,
        // 加强：再循环播放一段极小声的音频文件；有的系统只认这种，但可能会把正在放的音乐暂停
        keepAliveStrong: false,
        // 用独立线程接收回复：页面不在最前面时，有的浏览器内核会停下页面里的接收，独立线程不受影响
        bgReceive: true,
    };

    // ============================================
    // 多本小说：每本书一份独立的状态（createInstance），互不相通
    // ============================================
    // 同一个页面里可以同时处理几本小说。为了保证每本书的正文、世界书、表格、剧情地图绝不串到别的书里，
    // 下面整个界面逻辑都包在 createInstance 里：每本书调用一次，各有各的 State、引擎、定时器、请求。
    // 所有书共用的只有 Shared 里这几样（数据库连接、导出文件夹、后台保活、接口设置）。
    // （为了不让整份文件的缩进都变一遍，createInstance 里面的代码没有再多缩进一层。）

    /** 所有小说共用的设置：接口、模型、预设方案库这些。除此以外的设置都跟着书走 */
    const GLOBAL_KEYS = [
        'apiEndpoint', 'apiKey', 'apiModel', 'apiModels', 'temperature', 'maxTokens', 'apiTimeout', 'reasoningEffort', 'extraBody',
        'keepAlive', 'keepAliveStrong', 'bgReceive', 'netRetries',
        'mapScanModel', 'mapScanEndpoint', 'mapScanKey', 'mapConcurrency', 'mapPriceIn', 'mapPriceOut',
        'presetLibrary', 'wbDefaultEntries',
    ];
    const GLOBAL_KEY_SET = new Set(GLOBAL_KEYS);
    /** 新书不从上一本书那里继承的设置：主角原名、主角别名、不替换的称呼、清洗时特意留下的行 */
    const NEW_BOOK_RESET = ['protagonistName', 'protagonistAliases', 'aliasBlacklist', 'cleanKeep'];
    const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

    const Shared = {
        db: null,
        exportDir: undefined,
        exportServer: undefined,
        keepAlive: null,
        /** 共用设置现在的值（给后台保活用）：由书架那边指过来 */
        settings: () => null,
        /** 写到所有打开着的书的日志里（后台保活这类不属于哪一本书的消息） */
        log: (msg) => console.log(`[NovelImporter] ${msg}`),
    };

    /**
     * 是不是导出的任务进度：不能只看扩展名。手机上同名文件重复下载会被改成「xx-任务.json 8」「xx.json(1)」这类名字，
     * 只认 .json 结尾的话会被当成小说正文读进来（整个 JSON 变成上千万字、0 层）。小说正文不会以 { 开头，再看一眼开头。
     */
    async function isTaskFile(file) {
        if (file && file.volumes) return false;
        if (/\.epub$/i.test(file.name)) return false;
        if (/\.json/i.test(file.name)) return true;
        try {
            const head = await file.slice(0, 64).text();
            return head.replace(/^\uFEFF/, '').trimStart().startsWith('{');
        } catch (e) {
            return false;
        }
    }

    // ============================================
    // 多卷小说：一次选了好几个文件，弹出来按卷号排好，能拖动 / ↑↓ 调整，确认后合成一本书
    // ============================================

    const isNovelFileName = (name) => /\.(txt|epub)$/i.test(name);
    const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

    /**
     * files：一次选中的多个文件。只有一个就直接返回它；多个就弹窗让人确认顺序，
     * 返回 { name, volumes: [File...] }（当成一本书读），取消返回 null
     */
    function pickVolumes(files, host) {
        const say = (msg, type = 'info') => (window.toastr && window.toastr[type] ? window.toastr[type](msg) : console.log(`[NovelImporter] ${msg}`));
        const list = Array.from(files || []);
        const ok = list.filter((f) => isNovelFileName(f.name));
        const skipped = list.filter((f) => !isNovelFileName(f.name));
        if (skipped.length) {
            const packed = skipped.filter((f) => /\.(rar|zip|7z)$/i.test(f.name)).length;
            say(`多选时只合并 TXT 和 EPUB，跳过了 ${skipped.length} 个${packed ? '（RAR / ZIP 压缩包要先解压，再选里面的 TXT 或 EPUB）' : ''}：${skipped.map((f) => f.name).join('、')}`, 'warning');
        }
        if (!ok.length) return Promise.resolve(null);
        if (ok.length === 1) return Promise.resolve(ok[0]);
        const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
        let order = C.sortVolumes(ok);
        const box = document.createElement('div');
        box.className = 'nim-sheet nim-vol';
        box.innerHTML = `<div class="nim-sheet-box" role="dialog" aria-label="合并多卷">
  <div class="nim-sheet-head"><b>把 ${ok.length} 卷合成一本书</b><button type="button" class="nim-icon-btn" data-vol="cancel" title="关闭">✕</button></div>
  <div class="nim-sheet-body">
    <label class="nim-vol-name"><span class="nim-muted">书名</span><input type="text" class="nim-input" data-vol="name" value="${esc(C.volumeBookName(ok.map((f) => f.name)))}"></label>
    <div class="nim-muted">已按文件名里的卷号排好（01、02…10，全角数字、「第十二卷」「Vol.3」都认）。顺序不对就按住左边 ≡ 拖动，或点 ↑ ↓。从上到下接成一整本，书架上只有这一本。</div>
    <div class="nim-vol-warn" data-vol="warn" hidden></div>
    <div class="nim-vol-list" data-vol="list"></div>
  </div>
  <div class="nim-sheet-foot"><button type="button" class="nim-btn ghost sm" data-vol="auto">按卷号重排</button><button type="button" class="nim-btn ghost sm" data-vol="rev">倒过来</button><span class="nim-grow-sp"></span><button type="button" class="nim-btn" data-vol="cancel">取消</button><button type="button" class="nim-btn primary" data-vol="ok">合并导入</button></div>
</div>`;
        (host || document.body).appendChild(box);
        const listEl = box.querySelector('[data-vol="list"]');
        const render = () => {
            listEl.innerHTML = order
                .map((f, i) => {
                    const v = C.volumeInfo(f.name);
                    return `<div class="nim-vol-row" data-i="${i}">
  <span class="nim-vol-handle" title="按住拖动" aria-label="拖动">≡</span>
  <span class="nim-vol-idx">${i + 1}</span>
  <span class="nim-vol-main"><span class="nim-vol-file">${esc(f.name)}</span><span class="nim-vol-meta ${v.label ? '' : 'bad'}">${v.label ? esc(v.label) : '没认出卷号'} · ${fmtSize(f.size || 0)}</span></span>
  <button type="button" class="nim-icon-btn sm" data-mv="-1" title="上移" aria-label="上移" ${i ? '' : 'disabled'}>↑</button>
  <button type="button" class="nim-icon-btn sm" data-mv="1" title="下移" aria-label="下移" ${i < order.length - 1 ? '' : 'disabled'}>↓</button>
  <button type="button" class="nim-icon-btn sm" data-rm title="这卷不要" aria-label="移除">✕</button>
</div>`;
                })
                .join('');
            const chk = C.checkVolumes(order.map((f) => f.name));
            const warns = [];
            if (chk.duplicates.length) warns.push(`卷号重复：第 ${chk.duplicates.join('、')} 卷，看看是不是同一卷下了两次`);
            if (chk.missing.length) {
                // 连着的缺卷写成一段：3-8、11-28
                const runs = [];
                for (const n of chk.missing) {
                    const last = runs[runs.length - 1];
                    if (last && n === last[1] + 1) last[1] = n;
                    else runs.push([n, n]);
                }
                warns.push(`中间好像缺了：第 ${runs.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join('、')} 卷`);
            }
            if (chk.unknown) warns.push(`${chk.unknown} 个文件没认出卷号，放在了最后，请拖到正确位置`);
            const w = box.querySelector('[data-vol="warn"]');
            w.hidden = !warns.length;
            w.innerHTML = warns.map((x) => `<div>${esc(x)}</div>`).join('');
            box.querySelector('[data-vol="ok"]').textContent = `合并导入（${order.length} 卷）`;
            box.querySelector('[data-vol="ok"]').disabled = !order.length;
        };
        render();
        return new Promise((resolve) => {
            const done = (val) => {
                box.remove();
                resolve(val);
            };
            box.addEventListener('click', (ev) => {
                if (ev.target === box) return done(null);
                const b = ev.target.closest('button');
                if (!b || b.disabled) return;
                const row = b.closest('.nim-vol-row');
                if (row && b.dataset.mv) {
                    const i = Number(row.dataset.i);
                    const j = i + Number(b.dataset.mv);
                    if (j < 0 || j >= order.length) return;
                    [order[i], order[j]] = [order[j], order[i]];
                    render();
                    const moved = listEl.querySelector(`[data-i="${j}"]`);
                    if (moved) {
                        moved.classList.add('flash');
                        moved.scrollIntoView({ block: 'nearest' });
                    }
                } else if (row && b.hasAttribute('data-rm')) {
                    order.splice(Number(row.dataset.i), 1);
                    render();
                } else if (b.dataset.vol === 'auto') {
                    order = C.sortVolumes(order);
                    render();
                } else if (b.dataset.vol === 'rev') {
                    order.reverse();
                    render();
                } else if (b.dataset.vol === 'cancel') done(null);
                else if (b.dataset.vol === 'ok') {
                    if (!order.length) return;
                    const name = box.querySelector('[data-vol="name"]').value.trim() || C.volumeBookName(order.map((f) => f.name));
                    if (order.length === 1) return done(order[0]);
                    done({ name: `${name.replace(/\.(txt|epub)$/i, '')}.txt`, volumes: order.slice(), size: order.reduce((a, f) => a + (f.size || 0), 0) });
                }
            });
            // 拖动排序：手机、电脑都用 pointer 事件，只有按住 ≡ 才拖，列表其他地方照常滑动
            let drag = null;
            listEl.addEventListener('pointerdown', (ev) => {
                const h = ev.target.closest('.nim-vol-handle');
                if (!h) return;
                ev.preventDefault();
                const row = h.closest('.nim-vol-row');
                drag = { row, id: ev.pointerId };
                row.classList.add('dragging');
                try {
                    h.setPointerCapture(ev.pointerId);
                } catch (e) {
                    /* 不支持就算了 */
                }
            });
            listEl.addEventListener('pointermove', (ev) => {
                if (!drag || ev.pointerId !== drag.id) return;
                ev.preventDefault();
                const scroller = listEl.closest('.nim-sheet-body');
                if (scroller) {
                    const r = scroller.getBoundingClientRect();
                    if (ev.clientY < r.top + 40) scroller.scrollTop -= 12;
                    else if (ev.clientY > r.bottom - 40) scroller.scrollTop += 12;
                }
                const rows = [...listEl.querySelectorAll('.nim-vol-row')].filter((x) => x !== drag.row);
                let before = null;
                for (const x of rows) {
                    const r = x.getBoundingClientRect();
                    if (ev.clientY < r.top + r.height / 2) {
                        before = x;
                        break;
                    }
                }
                if (before) {
                    if (drag.row.nextElementSibling !== before) listEl.insertBefore(drag.row, before);
                } else if (listEl.lastElementChild !== drag.row) listEl.appendChild(drag.row);
            });
            const endDrag = (ev) => {
                if (!drag || ev.pointerId !== drag.id) return;
                const newOrder = [...listEl.querySelectorAll('.nim-vol-row')].map((x) => order[Number(x.dataset.i)]);
                drag = null;
                order = newOrder;
                render();
            };
            listEl.addEventListener('pointerup', endDrag);
            listEl.addEventListener('pointercancel', endDrag);
        });
    }

    function sharedOpenDB() {
        return new Promise((resolve, reject) => {
            if (Shared.db) return resolve(Shared.db);
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = (e) => e.target.result.createObjectStore(STORE, { keyPath: 'key' });
            req.onsuccess = (e) => resolve((Shared.db = e.target.result));
            req.onerror = (e) => reject(e.target.error);
        });
    }

    /** 读设置里存的那一份（所有书共用的部分 + 新书的初始值） */
    function readStoredSettings() {
        try {
            const raw = localStorage.getItem(SETTINGS_KEY);
            if (raw) return JSON.parse(raw);
        } catch (e) {
            /* 用默认值 */
        }
        return null;
    }

    /** 只留跟着书走的那部分设置 */
    function bookSettingsOf(settings) {
        const out = {};
        for (const k of Object.keys(settings || {})) if (!GLOBAL_KEY_SET.has(k)) out[k] = settings[k];
        return clone(out);
    }

    /**
     * 一本书的全部界面逻辑和状态。ctx：{ id, hub }。
     * hub 是书架（见文件末尾），实例通过它知道自己现在是不是正显示在屏幕上、排队等名额、通知进度变化。
     */
    function createInstance(ctx) {
    const hub = ctx.hub;
    // 这本书没显示在屏幕上时（在后台跑，或者屏幕上是另一本书、书架），按「窗口关了」处理：
    // 查不到任何界面元素。这样后台的书绝不会把自己的内容画到正在看的那本书的界面里。
    const realDocument = window.document;
    const shown = () => hub.isShown(ctx.id);
    const scopedDoc = {
        getElementById: (id) => (shown() ? realDocument.getElementById(id) : null),
        querySelector: (sel) => (shown() ? realDocument.querySelector(sel) : null),
        querySelectorAll: (sel) => (shown() ? realDocument.querySelectorAll(sel) : []),
    };
    // eslint-disable-next-line no-shadow
    const document = new Proxy(realDocument, {
        get(target, prop) {
            if (Object.prototype.hasOwnProperty.call(scopedDoc, prop)) return scopedDoc[prop];
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
        },
    });

    const State = {
        bookId: ctx.id,
        logLines: [], // 这本书的日志（窗口关着、在后台跑时也记着，打开时补上）
        queued: false, // 点了开始，在等「同时最多跑几本」的名额
        settings: null, // 模块设置 + API 设置
        text: '',
        fileName: '',
        engine: null,
        tableTemplate: null,
        seedWorldbook: null,
        seedGlossary: null, // [{source, target, note}]
        glossaryRemoved: [], // 用户在术语表里删掉的原文，AI 之后再报也不收
        ledgerManual: [], // 用户手动加或改过的既成事实：[{from（从第几层起，0 开始）, text}]
        ledgerRemoved: [], // 用户删掉或改掉的 AI 事实原句，AI 之后再报也不收
        plan: window.NovelImporterPlotMap ? window.NovelImporterPlotMap.normalizePlan(null) : {}, // 剧情地图：人物名单、每层的扫描结果和改写安排
        planBook: '', // 剧情地图属于哪本书（全文哈希），导入别的书时清空地图
        stWorlds: null, // 酒馆里开着的世界书：[{name, source, count, chars, rules}]，开始处理时重读
        outputRules: '', // 勾选的那几本拼成的输出要求
        compareText: '', // 对照原文：小说是中文译文时另选的外文原文，每层带上对应章节让 AI 校对译文
        compareName: '',
        images: [], // EPUB 插图：[{id, name, mime, data(base64)}]，正文里是〔插图id〕
        imagePaths: null, // 已上传到酒馆的插图：{card, map: {id: path}}
        tab: 'file',
        meta: { cardName: '', worldName: '', avatar: '', description: '', scenario: '' },
        selected: null,
        stream: '',
        importing: false,
    };

    // ============================================
    // 小工具
    // ============================================

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    }

    function $(id) {
        return document.getElementById(id);
    }

    function toast(msg, type = 'info') {
        // 这本书没显示在屏幕上：提示前面带上书名，免得以为是正在看的那本
        if (!shown() && State.fileName) msg = `《${baseName()}》${msg}`;
        if (window.toastr && window.toastr[type]) window.toastr[type](msg);
        else console.log(`[NovelImporter] ${msg}`);
    }

    function sleep(ms) {
        return new Promise((r) => setTimeout(r, ms));
    }

    /** 复制到剪贴板；有的手机浏览器不给写剪贴板，退回用选中文字的老办法 */
    async function copyToClipboard(text, okMsg) {
        try {
            await navigator.clipboard.writeText(text);
            return toast(okMsg, 'success');
        } catch (err) {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand && document.execCommand('copy');
            ta.remove();
            toast(ok ? okMsg : '复制不了，用「导出为文件」', ok ? 'success' : 'warning');
        }
    }

    function download(content, filename, mime = 'application/json') {
        const blob = content instanceof Blob ? content : new Blob([content], { type: `${mime};charset=utf-8` });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            URL.revokeObjectURL(a.href);
            a.remove();
        }, 1000);
    }

    // ============================================
    // 导出文件夹：选一个主文件夹，每本小说导出到「主文件夹/小说名/」
    // 要浏览器支持 showDirectoryPicker（电脑版 Chrome/Edge、新版安卓 Chrome），且页面是 https 或 localhost；
    // 不支持或没选时照旧走浏览器下载，文件名本来就带小说名
    // ============================================

    function canPickDir() {
        return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function' && window.isSecureContext !== false;
    }

    async function kvPut(key, value) {
        const db = await sharedOpenDB();
        await new Promise((res, rej) => {
            const tx = db.transaction([STORE], 'readwrite');
            if (value === null) tx.objectStore(STORE).delete(key);
            else tx.objectStore(STORE).put({ key, value, time: Date.now() });
            tx.oncomplete = res;
            tx.onerror = () => rej(tx.error);
        });
    }

    async function kvGet(key) {
        try {
            const db = await sharedOpenDB();
            return await new Promise((res) => {
                const req = db.transaction([STORE], 'readonly').objectStore(STORE).get(key);
                req.onsuccess = () => res(req.result ? req.result.value : null);
                req.onerror = () => res(null);
            });
        } catch (e) {
            return null;
        }
    }

    /** 选过的主文件夹句柄存在 IndexedDB 里，刷新后还在（浏览器可能要再点一次「允许」） */
    async function getExportDir() {
        if (!canPickDir()) return null;
        if (Shared.exportDir === undefined) Shared.exportDir = (await kvGet('exportDir')) || null;
        return Shared.exportDir;
    }

    async function pickExportDir() {
        if (!canPickDir()) {
            const msg = exportDirUnsupportedMsg();
            log(`选导出文件夹：${msg}`);
            return toast(msg, 'warning');
        }
        try {
            const h = await window.showDirectoryPicker({ id: 'nim-export', mode: 'readwrite' });
            Shared.exportDir = h;
            await kvPut('exportDir', h);
            toast(`导出主文件夹：${h.name}`, 'success');
        } catch (e) {
            if (e && e.name === 'AbortError') return;
            toast(`选文件夹失败：${e.message}`, 'error');
        }
        renderExportDir();
    }

    async function clearExportDir() {
        Shared.exportDir = null;
        setServerRoot('');
        try {
            await kvPut('exportDir', null);
        } catch (e) {
            /* 清不掉也无所谓，下次选新的会覆盖 */
        }
        toast('已改回浏览器下载', 'info');
        renderExportDir();
    }

    function exportDirUnsupportedMsg() {
        const origin = (typeof location !== 'undefined' && location.origin) || '';
        if (typeof window !== 'undefined' && window.isSecureContext === false)
            return `现在的酒馆地址 ${origin} 是 http，浏览器只在 https 或 localhost 下允许选文件夹。可以在 Chrome 地址栏打开 chrome://flags/#unsafely-treat-insecure-origin-as-secure，把 ${origin} 填进去、选 Enabled、重启浏览器；不弄的话导出照旧下载到浏览器的下载目录`;
        return '这个浏览器不支持选文件夹（柏宝阁这类内嵌网页、小米自带浏览器、Firefox、Via 等都不支持）。酒馆在本机跑的话装上酒馆服务端插件 novel-export 就能用（见插件说明），不装导出照旧下载到浏览器的下载目录';
    }

    // ---- 酒馆服务端插件 novel-export：酒馆在本机（Termux）跑时由后台代写，柏宝阁等内嵌网页也能用 ----
    const SERVER_ROOT_KEY = 'nim-export-server-root';

    /** 插件在不在：{ defaultRoot } 或 false；结果缓存，装好后刷新页面才重新查 */
    async function detectServer() {
        if (Shared.exportServer !== undefined) return Shared.exportServer;
        try {
            const r = await fetch('/api/plugins/novel-export/ping', { cache: 'no-cache' });
            const j = r.ok ? await r.json() : null;
            Shared.exportServer = j && j.ok ? j : false;
        } catch (e) {
            Shared.exportServer = false;
        }
        return Shared.exportServer;
    }

    function serverRoot() {
        try {
            return localStorage.getItem(SERVER_ROOT_KEY) || '';
        } catch (e) {
            return '';
        }
    }

    function setServerRoot(v) {
        try {
            if (v) localStorage.setItem(SERVER_ROOT_KEY, v);
            else localStorage.removeItem(SERVER_ROOT_KEY);
        } catch (e) {
            /* 存不了就算了 */
        }
    }

    function stHeaders() {
        const st = typeof window !== 'undefined' && window.SillyTavern && window.SillyTavern.getContext ? window.SillyTavern.getContext() : null;
        return st && st.getRequestHeaders ? st.getRequestHeaders() : { 'Content-Type': 'application/json' };
    }

    async function serverPost(api, body) {
        const r = await fetch(`/api/plugins/novel-export/${api}`, { method: 'POST', headers: stHeaders(), body: JSON.stringify(body) });
        let j = null;
        try {
            j = await r.json();
        } catch (e) {
            /* 不是 JSON */
        }
        if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || `HTTP ${r.status}`);
        return j;
    }

    /** 填好主文件夹点保存：先让后台试写一次，写得进才存 */
    async function saveServerRoot() {
        const input = document.getElementById('nim-exportdir-path');
        const v = input ? input.value.trim() : '';
        if (!v) {
            setServerRoot('');
            toast('已改回浏览器下载', 'info');
            return renderExportDir();
        }
        try {
            const j = await serverPost('check', { root: v });
            setServerRoot(j.root);
            toast(`导出主文件夹：${j.root}`, 'success');
        } catch (e) {
            toast(`这个文件夹用不了：${e.message}`, 'error');
        }
        renderExportDir();
    }

    /** 现在导出会不会进小说文件夹（决定任务进度文件名要不要带时间） */
    async function hasExportTarget() {
        if (serverRoot() && (await detectServer())) return true;
        return !!(await getExportDir());
    }

    /**
     * 角色卡名 -> 小说文件夹名 的对照，存在 localStorage 里给别的脚本读（同一个酒馆页面）：
     * 酒馆助手脚本「聊天记录导出」用它把 TXT/EPUB 存进当前角色卡对应的那本小说的文件夹。
     * 角色卡名默认就是小说名，改过卡名的书靠这份对照才能找对文件夹。
     */
    const FOLDER_MAP_KEY = 'nim-export-folders';
    function rememberNovelFolder() {
        if (!State.fileName) return;
        try {
            const folder = novelFolderName();
            const map = JSON.parse(localStorage.getItem(FOLDER_MAP_KEY) || '{}') || {};
            const names = [State.meta && State.meta.cardName, baseName()].map((n) => String(n || '').trim()).filter(Boolean);
            if (names.every((n) => map[n] === folder)) return;
            for (const n of names) {
                delete map[n]; // 删了再加，排到最后，下面超量时先丢最久没用的
                map[n] = folder;
            }
            const keys = Object.keys(map);
            for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete map[k];
            localStorage.setItem(FOLDER_MAP_KEY, JSON.stringify(map));
        } catch (e) {
            /* 存不了就算了，那边按角色卡名找 */
        }
    }

    /** 小说名当文件夹名：去掉系统不让用的字符 */
    function novelFolderName() {
        const s = baseName()
            .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
            .replace(/[. ]+$/, '')
            .trim();
        return s.slice(0, 120) || '小说';
    }

    async function renderExportDir() {
        const el = document.getElementById('nim-exportdir-state');
        if (!el) return;
        const clr = document.getElementById('nim-exportdir-clear');
        const pick = document.getElementById('nim-exportdir-pick');
        const srvRow = document.getElementById('nim-exportdir-srv');
        const srv = await detectServer();
        if (srv) {
            // 有服务端插件就用它：不挑浏览器，柏宝阁里也能用
            const root = serverRoot();
            if (srvRow) srvRow.hidden = false;
            if (pick) pick.hidden = true;
            const input = document.getElementById('nim-exportdir-path');
            if (input && document.activeElement !== input) {
                input.value = root;
                input.placeholder = srv.defaultRoot || '/storage/emulated/0/Download/小说导出';
            }
            el.textContent = root
                ? `由酒馆后台写到「${root}/${novelFolderName()}/」，换小说会自动换到那本的文件夹，第一次导出时新建；导出配置放在「配置」文件夹`
                : `没填，导出照旧下载。在下面填主文件夹（比如 ${srv.defaultRoot}）点保存`;
            if (clr) clr.hidden = !root;
            return;
        }
        if (srvRow) srvRow.hidden = true;
        if (pick) pick.hidden = false;
        if (!canPickDir()) {
            // 按钮不禁用：点了要能看到为什么不行
            el.textContent = exportDirUnsupportedMsg();
            if (clr) clr.hidden = true;
            return;
        }
        const h = await getExportDir();
        el.textContent = h ? `导出到「${h.name}/${novelFolderName()}/」，换小说会自动换到那本的文件夹，第一次导出时新建；导出配置放在「配置」文件夹` : '没选，导出照旧下载到浏览器的下载目录';
        if (clr) clr.hidden = !h;
    }

    /**
     * 导出一个文件：选了主文件夹就写进「主文件夹/小说名/」，否则照旧下载。
     * content 可以是 Promise（比如要先打包插图），先在点击的那一刻拿到写入权限，再等内容。
     */
    /** folder：放在主文件夹下的哪个子文件夹，默认当前小说名 */
    async function saveExport(content, filename, mime = 'application/json', folder = null) {
        const sub0 = folder || novelFolderName();
        const sroot = serverRoot();
        if (sroot && (await detectServer())) {
            try {
                const data = await content;
                const text = data instanceof Blob ? await data.text() : String(data);
                const j = await serverPost('save', { root: sroot, folder: sub0, name: filename, content: text });
                return toast(`已存到「${j.path}」`, 'success');
            } catch (e) {
                toast(`写不进导出文件夹（${e.message}），改为浏览器下载`, 'warning');
                return download(await content, filename, mime);
            }
        }
        const root = await getExportDir();
        if (!root) return download(await content, filename, mime);
        try {
            let perm = root.queryPermission ? await root.queryPermission({ mode: 'readwrite' }) : 'granted';
            if (perm !== 'granted' && root.requestPermission) perm = await root.requestPermission({ mode: 'readwrite' });
            if (perm !== 'granted') throw new Error('浏览器没给这个文件夹的写入权限');
            const sub = await root.getDirectoryHandle(sub0, { create: true });
            const data = await content;
            const blob = data instanceof Blob ? data : new Blob([data], { type: `${mime};charset=utf-8` });
            const fh = await sub.getFileHandle(filename, { create: true });
            const w = await fh.createWritable();
            await w.write(blob);
            await w.close();
            toast(`已存到「${root.name}/${sub.name}/${filename}」`, 'success');
        } catch (e) {
            toast(`写不进导出文件夹（${e.message}），改为浏览器下载`, 'warning');
            download(await content, filename, mime);
        }
    }

    /** 任务进度存进小说文件夹时带上时间，每次导出都留一份，不覆盖上一次的 */
    function stamp() {
        const d = new Date();
        const p = (x) => String(x).padStart(2, '0');
        return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    }

    function readFileText(file) {
        return file.text();
    }

    /**
     * 认编码：能按 UTF-8 完整解码就用 UTF-8（GB18030 几乎能把任何字节解出字来，按字数比会误判）；
     * 否则在 GB18030 和 Big5 里取乱码最少的；带 UTF-16 BOM 的按 UTF-16。
     */
    async function decodeTxt(file) {
        const buf = await file.arrayBuffer();
        const b = new Uint8Array(buf.slice(0, 2));
        if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
        if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(buf);
        } catch (e) {
            /* 不是 UTF-8 */
        }
        let best = null;
        for (const enc of ['gb18030', 'big5', 'utf-8']) {
            try {
                const text = new TextDecoder(enc).decode(buf);
                const bad = (text.match(/\uFFFD/g) || []).length;
                if (!best || bad < best.bad) best = { text, bad };
            } catch (e) {
                /* 不支持的编码 */
            }
        }
        return best ? best.text : '';
    }

    function getPath(obj, path) {
        return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
    }

    function setPath(obj, path, val) {
        const ks = path.split('.');
        let o = obj;
        for (let i = 0; i < ks.length - 1; i++) {
            if (o[ks[i]] == null || typeof o[ks[i]] !== 'object') o[ks[i]] = {};
            o = o[ks[i]];
        }
        o[ks[ks.length - 1]] = val;
    }

    // ============================================
    // 设置
    // ============================================

    function defaultSettings() {
        const d = JSON.parse(JSON.stringify(C.DEFAULT_SETTINGS));
        return { ...d, ...JSON.parse(JSON.stringify(API_DEFAULTS)), preset: C.presetDefaults() };
    }

    /** 补全设置；旧版的消息链转成预设条目 */
    function withDefaults(saved) {
        const d = defaultSettings();
        const out = { ...d, ...saved, tableRoles: { ...d.tableRoles, ...(saved.tableRoles || {}) } };
        out.worldbookCategories = C.normalizeCategories(saved.worldbookCategories || d.worldbookCategories);
        out.preset = saved.preset ? C.normalizePreset(saved.preset) : saved.messageChain ? C.presetFromMessageChain(saved.messageChain) : d.preset;
        delete out.messageChain;
        // 章节正则还是旧版默认值（没改过）的，换成新的默认值
        if ((C.LEGACY_CHAPTER_REGEXES || []).includes(saved.chapterRegex)) out.chapterRegex = d.chapterRegex;
        // 旧版默认改写要求里的「补说话人」两行删掉（只删原样没改过的那两行，只做一次）
        if (!saved.speakerRuleDropped) {
            out.rewritePrompt = C.dropOldSpeakerRule(out.rewritePrompt).trim() || d.rewritePrompt;
            out.speakerRuleDropped = true;
        }
        return out;
    }

    /** 新书的初始设置：设置里存的那一份（共用的部分 + 上次保存时的其余设置）。这本书自己的设置在恢复进度时再盖上去 */
    function loadSettings() {
        const saved = readStoredSettings();
        State.settings = saved ? withDefaults(saved) : defaultSettings();
        // 这几项说的是「上一本书」的主角和它那份正文，新书不能照搬（照搬了会拿别的书的主角名去换这本的正文）。
        // 这本书自己存过设置的话，恢复进度时会盖回来；从老版本搬过来的那一本保持原样
        if (!ctx.legacy) {
            const d = defaultSettings();
            for (const k of NEW_BOOK_RESET) State.settings[k] = d[k];
        }
    }

    /**
     * 存设置：整份写进 localStorage（共用的部分所有书都读它；其余部分只当新书的初始值），
     * 共用的部分马上同步给其他打开着的书，跟着书走的部分随这本书的进度一起存。
     */
    function saveSettings() {
        try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(State.settings));
            Shared.settingsFailAt = 0;
        } catch (e) {
            // 存不进去要说：不然刷新页面后接口、密钥、预设这些改动全没了。一直存不进去时每分钟最多提醒一次
            if (Date.now() - (Shared.settingsFailAt || 0) > 60000) {
                Shared.settingsFailAt = Date.now();
                toast(`设置没存进去（${String((e && e.message) || e).slice(0, 60)}）。多半是浏览器的存储空间满了，刷新页面后这次改的设置会丢，可以先「导出配置」留底`, 'error');
            }
        }
        hub.globalsChanged(ctx.id, State.settings);
        if (State.text || State.engine) saveProgress();
    }

    /** 别的书改了共用设置（接口、模型……）：这本书跟着换，自己的设置不动 */
    function applyGlobals(from) {
        if (!State.settings || !from) return;
        for (const k of GLOBAL_KEYS) {
            if (!(k in from)) continue;
            State.settings[k] = clone(from[k]);
            if (State.engine) State.engine.settings[k] = clone(from[k]);
        }
    }

    /** 把另一本书的设置抄过来（只抄跟着书走的部分）；已经分好的层不变 */
    function applyBookSettings(from) {
        State.settings = withDefaults({ ...State.settings, ...bookSettingsOf(from) });
        fillFields();
        collectFields();
        renderPreset();
        renderCategories();
        fillMapFields();
        renderAll();
    }

    // 界面字段定义：type 为 text/number/textarea/check/select/lines/json
    const POS_OPTIONS = [
        [0, '在角色定义之前'],
        [1, '在角色定义之后'],
        [2, '在作者注释之前'],
        [3, '在作者注释之后'],
        [4, '自定义深度'],
    ];

    const FIELDS = {
        layer: [
            { key: 'layerChars', label: '每层字数', type: 'number', hint: '默认 15000' },
            { key: 'alignToChapter', label: '尽量在章节标题处分层', type: 'check' },
            { key: 'chapterRegex', label: '章节标题正则', type: 'text', wide: true },
            { key: 'adPatterns', label: '广告行规则（每行一条正则，命中的行删掉）', type: 'lines' },
            { key: 'adRemovePrevLine', label: '同时删掉广告行上面那行短标题（如「书名」+「请收藏：」）', type: 'check' },
            { key: 'inlineAdPatterns', label: '行内水印规则（每行一条正则，只删命中的那段，如「bg90○ cc」）', type: 'lines' },
            { key: 'repeatParaLimit', label: '全书重复几次以上的段落当垃圾段删掉', type: 'number', hint: '盗版源常把整章换成同一段垃圾文字；0 为不删，默认 3' },
            { key: 'repeatParaMinChars', label: '参与重复检测的最短段落字数', type: 'number', hint: '默认 12，太短的句子不算；对话和分隔线不算' },
            { key: 'keepSeparatorLines', label: '保留「=====」这类分隔线', type: 'check', hint: '不勾的话，「=====」「-----」这类分隔线当垃圾行删掉（广告行规则里的 ^=+$ 等）；改了要重新选一次小说才生效' },
            { key: 'cleanKeep', label: '保留的段落（在「清掉的内容」里点保留会加到这里，每行一段，删掉一行就撤销）', type: 'lines' },
        ],
        translate: [
            {
                key: 'translateMode',
                label: '外文小说翻译成简体中文',
                type: 'select',
                options: [
                    ['auto', '自动识别（日文、英文、韩文等整本翻译）'],
                    ['on', '总是翻译'],
                    ['off', '不翻译'],
                    ['full', '中文也整层输出（不用补丁，对比输出量用）'],
                ],
                hint: '改了不用重新分层，之后跑的层（包括重 roll）按新模式；已经跑完的层不变',
            },
            { key: 'glossaryEnabled', label: '翻译时用术语表统一人名地名', type: 'check', hint: '每层顺带补充新词，只发给 AI，不进正文' },
            { key: 'compareFluency', label: '对照原文时也改读不通的句子', type: 'check', hint: '导入了对照原文才有用。关掉就只改误译、漏译、术语，不动文笔' },
            { key: 'compareDoubt', label: '对照原文时重点核对（）里的存疑句', type: 'check', hint: '译者把拿不准的句子用括号括起来的：译对了去掉括号，译错了改对再去掉括号' },
            { key: 'compareRegex', label: '对照原文的章节标题规则（正则）', type: 'text', hint: '空着用默认：认第1話、１話、第一章、プロローグ、幕間、あとがき 等。原文章节对不上时改这里' },
            { key: 'glossaryMax', label: '每层最多带多少条术语', type: 'number', hint: '只带本层原文里出现的，默认 300' },
            {
                key: 'titleMode',
                label: '楼层标题',
                type: 'select',
                options: [
                    ['ai', 'AI 按剧情起标题，章号用层号'],
                    ['original', '用原文章节标题和章号'],
                ],
            },
            { key: 'titleFormat', label: '楼层标题格式（写在 <bt> 里）', type: 'text', hint: '{n} 章号或层号，{unit} 章或话，{title} 标题；想要「第X层」就写 #第{n}层：{title}' },
            { key: 'nsfwMarkEnabled', label: '有色情内容的层在楼层标题后面加标记', type: 'check', hint: '每层让 AI 顺带回一句 <色情>是/否</色情>，程序按这个加标记，不会让 AI 改标题。已经生成好的层：在单层审阅「只让 AI 重新输出这部分」里勾「色情标记」补判，或者在「手动编辑这层」里自己勾' },
            { key: 'nsfwMark', label: '色情标记用什么符号', type: 'text', hint: '默认 🔞，也可以写 +18、[R18] 之类；加在楼层标题最后' },
            { key: 'bodyTitleFormat', label: '正文里章节标题的格式', type: 'text', hint: '一层里有好几章时，正文中间的「第X话」用这个；空着跟楼层标题格式一样，楼层标题是「第X层」时自动用 #第{n}{unit}：{title}' },
            {
                key: 'chapterUnit',
                label: '用「章」还是「话」',
                type: 'select',
                options: [
                    ['auto', '跟原文'],
                    ['章', '第X章'],
                    ['话', '第X话'],
                ],
            },
            { key: 'bodyBlankLines', label: '楼层里正文标签前后空一行（酒馆里分段显示）', type: 'check', hint: '不空的话，酒馆没装美化正则时正文的换行会被吞掉，整层挤成一坨；你的正则要是对不上了再关掉' },
            {
                key: 'importHighlight',
                label: '导入酒馆时标出 AI 补充的字',
                type: 'select',
                hint: '标了的话聊天记录导出 EPUB 时也带高亮；只影响导入酒馆和导出的聊天记录，TXT 不带',
                options: [
                    ['off', '不标'],
                    ['mark', '黄色底'],
                    ['color', '橙色字'],
                ],
            },
            {
                key: 'imageMode',
                label: 'EPUB 插图',
                type: 'select',
                options: [
                    ['bbi', '柏宝绘格式（聊天记录导出能打包进 EPUB）'],
                    ['img', '直接插入图片'],
                    ['off', '不导入插图'],
                ],
            },
        ],
        rewrite: [
            { key: 'expansionRatio', label: '扩写下限 %', type: 'number', hint: '至少补原文字数的百分之几；填 0 就是不要求，不用补的层可以不补。默认 0' },
            { key: 'expansionMax', label: '扩写上限 %', type: 'number', hint: '最多补原文字数的百分之几；填 0 就是不设上限。默认 10' },
            { key: 'maxPatchChars', label: '单条补丁最多字数', type: 'number' },
            { key: 'rewritePrompt', label: '改写要求', type: 'textarea', rows: 5 },
            {
                key: 'outputFormat',
                label: '输出格式',
                type: 'textarea',
                rows: 8,
                reset: true,
                hint: '放在提示词最后（原文后面）。<bt>、<摘要> 两行和 <补丁> 块别删：标题、摘要写法和翻译时的正文会自动替换进去',
            },
            { key: 'jsonReminder', label: '输出格式后面的 JSON 提醒', type: 'textarea', rows: 3, reset: true },
            { key: 'extraRules', label: '其他规则（随便写，会原样放进提示词）', type: 'textarea', rows: 3 },
            { key: 'prevTailChars', label: '带上一层正文结尾的字数', type: 'number', hint: '让本层开头和上一层接得上；0 不带。取的是上一层处理完的正文（补丁、翻译、改写后的）；翻译时还会带上一层原文结尾的同样字数，让 AI 补上漏译的最后几句' },
            { key: 'carryTags', label: '上一层回复里一起发的标签', type: 'text', hint: '逗号分隔，比如 Plotline, Calculated_data。从上一层 AI 的原始回复里取（楼层里没有也行），原样带给本层；哪层没输出就沿用最近一次的' },
            { key: 'recapLayers', label: '前情提要带几层摘要', type: 'number', hint: '每层带上最近几层改写后的摘要，新剧情接得上；剧情改写中会额外带上从改写起点开始的层（最多 10 层）。0 不带' },
            { key: 'divergenceEnabled', label: '启用剧情改写强规则', type: 'check' },
            { key: 'divergenceRules', label: '触发剧情改写的情节（每行一条，可以随意加）', type: 'textarea', rows: 4 },
            { key: 'divergenceDirection', label: '改写方向', type: 'textarea', rows: 3 },
            {
                key: 'reviewMode',
                label: '审阅',
                type: 'select',
                options: [
                    ['divergence', '剧情改写的层停下来让我看'],
                    ['every', '每层都停下来让我看'],
                    ['off', '不停'],
                ],
            },
            {
                key: 'feedbackEditMode',
                label: '按意见改一层时',
                type: 'select',
                options: [
                    ['smart', 'AI 自己找要改的段落，只输出那几段（省钱）；改不了才整层重做'],
                    ['full', '整层重新输出'],
                ],
            },
        ],
        stwb: [
            { key: 'stWorldEnabled', label: '把酒馆里开着的世界书当作输出要求发给 AI', type: 'check', hint: '全局、当前角色、当前聊天、人设绑定的世界书；关掉的条目不发' },
        ],
        alias: [
            { key: 'protagonistName', label: '主角原名', type: 'text', hint: '例如 路长远；不知道就留空，AI 会从前面的层认出主角' },
            { key: 'protagonistAliases', label: '主角的其他称呼（每行一个，AI 也会自己补充）', type: 'lines' },
            { key: 'aliasBlacklist', label: '不要替换的称呼（每行一个）', type: 'lines' },
            {
                key: 'aliasMode',
                label: '正文里主角替换成',
                type: 'select',
                options: [
                    ['user', '{{user}}'],
                    ['persona', '酒馆当前 user 的名字'],
                    ['custom', '自定义'],
                ],
            },
            { key: 'aliasTarget', label: '自定义称呼', type: 'text' },
            {
                key: 'userMacroToName',
                label: '导入酒馆时把楼层里的 {{user}} 换成酒馆当前用户名',
                type: 'check',
                hint: '酒馆显示楼层时不会替换 {{user}}；勾上就在导入和导出聊天记录时写成你现在的用户名。世界书里的不换（酒馆发给 AI 时会自己换）',
            },
            {
                key: 'aliasReplaceBy',
                label: '主角替换怎么做',
                type: 'select',
                options: [
                    ['mixed', '程序只换主角全名，昵称交给 AI（推荐）'],
                    ['ai', '全部交给 AI 按语境替换'],
                    ['text', '全部由程序按称呼直接替换'],
                ],
                hint: '推荐：全名这类不会认错的称呼导出时由程序直接换，AI 只管单字昵称和下面列出的易混称呼，补丁少很多。「全部交给 AI」在补丁模式下 AI 要给每一处名字写替换补丁，输出会很长。只对之后生成或重做的层有效',
            },
            {
                key: 'aliasAmbiguous',
                label: '交给 AI 判断的易混称呼',
                type: 'textarea',
                rows: 2,
                hint: '每行一个。别的角色也会这么叫、程序直接换会换错的称呼写这里（单字的自动算）。只在上面选了「程序换全名」时有用',
            },
            { key: 'titleTag', label: '标题标签', type: 'text' },
            { key: 'bodyTag', label: '正文标签', type: 'text' },
            {
                key: 'wordReplaceMode',
                label: '词语替换怎么做',
                type: 'select',
                options: [
                    ['ai', 'AI 输出时按语境替换（写进每层提示词）'],
                    ['text', '导出和导入酒馆时按文字直接替换'],
                ],
                hint: '交给 AI 时，AI 只换真正指这个人、这个东西的地方，称呼也会按新名字改，不会把别的词里的同一个字误换；只对之后生成或重做的层有效',
            },
            {
                key: 'wordReplace',
                label: '词语替换',
                type: 'textarea',
                rows: 4,
                hint: '每行一条：原词 → 新词（也可以写 ->）；新词留空就是删掉；原词写成 /正则/ 按正则替换。「立即应用到已生成的层」是按文字直接替换已经存下来的层，会先列出每一处给你核对；已生成的层想让 AI 按语境换，就重做那几层',
                button: { id: 'nim-wr-apply', label: '立即应用到已生成的层' },
            },
            {
                key: 'customTags',
                label: '自定义标签（每本书可以不一样，不要就清空）',
                type: 'textarea',
                rows: 4,
                hint: '每行一个：标签名：要 AI 往里写什么。比如「StatusBlock：主角当前拥有的 DP（代币）数量和道具清单，按本层剧情更新」。AI 每层写在正文后面，自动放进楼层正文后面，并把最新的一份带给下一层接着更新；要求写不下可以换行接着写',
            },
            {
                key: 'floorTagsBefore',
                label: '楼层里额外放在正文前面的标签',
                type: 'text',
                hint: '逗号分隔，比如 TimeFormat。放在标题和正文之间；从 AI 原始回复里取，正文最前面的同名标签也挪到这里（夹在正文中间的看下一项）',
            },
            {
                key: 'bodyInlineTags',
                label: '夹在正文中间时留在原位置的标签',
                type: 'text',
                hint: '逗号分隔，默认 TimeFormat。AI 在每个场景开头写的这些标签留在正文里原来的位置，不挪到正文前后；正文最前面的那块照旧放到「正文前面的标签」那里。清空就全部挪走（以前的做法）。是显示和导出时换算的，不用重跑',
            },
            {
                key: 'floorTags',
                label: '楼层里额外放在正文后面的标签',
                type: 'text',
                hint: '逗号分隔，比如 Calculated_data, Plotline。从这层 AI 的原始回复里取，放在正文后面、表格前面；回复里没有就不放。想让 AI 输出这些标签，在「输出格式」里加上',
            },
        ],
        worldbook: [
            { key: 'worldbookEnabled', label: '提取世界书', type: 'check' },
            { key: 'worldbookPrompt', label: '世界书额外要求', type: 'textarea', rows: 3 },
            { key: 'worldbookContextChars', label: '每层带给 AI 的已有条目字数上限', type: 'number' },
            {
                key: 'wbUpdateMode',
                label: '已有条目再次输出时',
                type: 'select',
                options: [
                    ['replace', '一律整条替换（不接在后面）'],
                    ['auto', 'AI 只写了追加的一段时接在旧内容后面'],
                ],
                hint: '整条替换时，AI 给的内容要包含旧信息（提示词里已经这样要求）；改了之后已生成的层会按新方式重新合并',
            },
            { key: 'summaryGuide', label: '每层摘要的写法', type: 'textarea', rows: 3, hint: '摘要会导出为「剧情 - 第N层」条目，也用在下一层的前情提要和角色卡简介里' },
            { key: 'plotSummaryEntries', label: '每层摘要也导出为「剧情」条目', type: 'check' },
            { key: 'floorSummaryEnabled', label: '每层楼里也写一份摘要（放在正文结束标签后面）', type: 'check', hint: '给酒馆里读楼层摘要的插件用；世界书「剧情」条目不受影响，已生成的层直接用，不用重跑' },
            { key: 'floorSummaryTemplate', label: '楼层摘要的格式', type: 'textarea', rows: 5, hint: '{{摘要}} 会换成本层摘要' },
            { key: 'plotPosition', label: '剧情条目的位置', type: 'select', options: POS_OPTIONS },
            { key: 'plotDepth', label: '剧情条目的深度（位置选自定义深度时）', type: 'number' },
            { key: 'plotOrder', label: '剧情条目的顺序', type: 'number', hint: '默认 50' },
            { key: 'plotAutoIncrement', label: '剧情条目顺序自动递增', type: 'check', hint: '按层从上面的顺序开始 50、51、52…' },
        ],
        table: [
            { key: 'tablesEnabled', label: '每层填写记忆表格', type: 'check' },
            { key: 'useMessageTemplate', label: '提示词里带上记忆插件的「消息模板」', type: 'check', hint: '只用里面的填写规则，insertRow 写法会去掉' },
            { key: 'tableMessageTemplate', label: '消息模板（从插件读取或导入模板文件时自动填入）', type: 'textarea', rows: 6 },
            { key: 'writeTableEdit', label: '楼层里写入 <tableEdit>（导入酒馆后重建表格要用）', type: 'check' },
            { key: 'tableRoles.singleRow', label: '只保留一行的表（每行一个表名）', type: 'lines' },
            { key: 'tableRoles.appendOnly', label: '只能插入的表（每行一个表名）', type: 'lines' },
            { key: 'tableRoles.multiRow', label: '同一个人可以占多行的表（每行「表名：用来区分各行的列名」）', type: 'lines', hint: '比如「重要物品表格：物品名」：同一个拥有人的几件物品各占一行，按物品名认是哪一件。没列在这里的表，第一列列名带「名」字的（角色名）一个名字只留一行' },
            { key: 'tableRoles.eventTable', label: '事件表', type: 'text' },
            { key: 'tableRoles.eventsPerLayer', label: '每层事件条数', type: 'text', hint: '例如 3到5' },
            { key: 'tableRoles.summaryTable', label: '大总结表', type: 'text' },
            { key: 'tableRoles.summaryThreshold', label: '事件满多少条触发大总结', type: 'number' },
            { key: 'tablePrompt', label: '表格额外要求', type: 'textarea', rows: 3 },
            { key: 'tableContextRows', label: '每张表带给 AI 的相关行数上限', type: 'number' },
            { key: 'tableContextAll', label: '每层把表格全部发给 AI', type: 'check', hint: '默认只发本层提到的角色/物品那几行（会按译名、世界书关键词、称呼去找）；勾上就每层都发整张表，更稳但更费 token' },
        ],
        api: [
            { key: 'apiEndpoint', label: 'API 地址（OpenAI 兼容）', type: 'text', hint: '例如 https://api.example.com/v1' },
            { key: 'apiKey', label: 'API Key', type: 'password' },
            { key: 'apiModel', label: '模型', type: 'text' },
            { key: 'temperature', label: '温度', type: 'number', step: 0.05 },
            { key: 'maxTokens', label: '最大输出 tokens', type: 'number' },
            {
                key: 'reasoningEffort',
                label: '思考强度',
                type: 'select',
                options: [
                    ['', '不设置（按模型和中转站默认）'],
                    ['low', '低（low）'],
                    ['medium', '中（medium）'],
                    ['high', '高（high）'],
                ],
                hint: '发 reasoning_effort 参数，只对会思考的模型有用；中转站不认这个参数时会自动去掉再发，日志里有提示。要彻底关思考，一般是换成不带 thinking 的模型名',
            },
            { key: 'extraBody', label: '额外请求参数（JSON，高级）', type: 'textarea', rows: 2, hint: '原样合并进请求体，比如 {"thinking": {"type": "enabled", "budget_tokens": 4000}}；具体写法看你的中转站支持什么，留空就不加' },
            { key: 'apiTimeout', label: '无响应超时（毫秒）', type: 'number' },
            { key: 'retries', label: '格式错误重试次数', type: 'number' },
            { key: 'netRetries', label: '请求失败重试次数', type: 'number', hint: '断网、超时、传到一半断了时最多再试几次，0 = 不重试直接算失败。每次「格式错误重试」都会各自按这个数重试，所以一层最多请求（格式错误重试次数 + 1）×（这个数 + 1）次' },
            { key: 'layerDelayMin', label: '每层之间最少等几秒', type: 'number', hint: '处理完一层后随机等一会儿再发下一层，在最少和最多之间随机取；两个都填 0 就不等' },
            { key: 'layerDelayMax', label: '每层之间最多等几秒', type: 'number' },
            { key: 'keepAlive', label: '处理时保持后台运行', type: 'check', hint: '有请求在跑时放一段听不见的声音，切到别的 App 时页面不容易被暂停；不打断正在放的音乐。日志里会写「后台保活已启动」，页面被暂停过也会写暂停了多少秒' },
            { key: 'keepAliveStrong', label: '后台保活加强', type: 'check', hint: '上面那项开着、日志里仍然出现「页面被暂停了」时再开：改成循环播放一段极小声的音频，有的系统只认这种。可能会把正在放的音乐暂停' },
            { key: 'bgReceive', label: '用独立线程接收回复', type: 'check', hint: '页面不在最前面（切到别的 App、开小窗）时，有的浏览器内核会暂停页面里的数据接收，回复收到一半就停。开着时由独立线程接收，超时也由它判断，回到前台直接接上。遇到请求发不出去再关掉' },
        ],
    };

    /** 不常用的设置：收在每组最下面，只列名字，要用再点开 */
    const ADV_KEYS = new Set(
        `chapterRegex adRemovePrevLine repeatParaLimit repeatParaMinChars keepSeparatorLines cleanKeep
         glossaryMax bodyTitleFormat bodyBlankLines compareRegex
         maxPatchChars outputFormat jsonReminder extraRules prevTailChars carryTags recapLayers
         aliasBlacklist aliasReplaceBy aliasAmbiguous customTags floorTagsBefore bodyInlineTags floorTags
         worldbookContextChars wbUpdateMode floorSummaryTemplate plotPosition plotDepth plotOrder plotAutoIncrement
         tableMessageTemplate tableRoles.singleRow tableRoles.appendOnly tableRoles.multiRow tableRoles.eventTable tableRoles.summaryTable tablePrompt tableContextRows tableContextAll
         extraBody apiTimeout retries netRetries layerDelayMin layerDelayMax`.split(/\s+/),
    );
    /** 选项少的下拉框做成一排按钮，一眼看到有哪几种 */
    const SEG_LABELS = {
        reviewMode: { off: '不停', divergence: '只在改写时', every: '每层都停' },
        feedbackEditMode: { smart: '只改那几段', full: '整层重做' },
        titleMode: { ai: 'AI 起标题', original: '用原文标题' },
        chapterUnit: { auto: '跟原文', 章: '第X章', 话: '第X话' },
        importHighlight: { off: '不标', mark: '黄色底', color: '橙色字' },
    };
    const shortLabel = (t) => String(t || '').split(/[（(，,：:]/)[0].trim();

    /** 一组设置：常用的直接排开，不常用的收起来 */
    function fieldsHtml(k) {
        const common = FIELDS[k].filter((x) => !ADV_KEYS.has(x.key));
        const adv = FIELDS[k].filter((x) => ADV_KEYS.has(x.key));
        const one = (x) => fieldHtml(x) + (x.key === 'expansionMax' ? '<div class="nim-calc" data-calc="expand"></div>' : '');
        return (
            `<div class="nim-grid">${common.map(one).join('')}</div>` +
            (adv.length ? `<details class="nim-adv"><summary><span><b>不常用的 ${adv.length} 项</b><span class="nim-adv-names">${esc(adv.map((x) => shortLabel(x.label)).join('、'))}</span></span><span class="nim-chev"></span></summary><div class="nim-grid">${adv.map(one).join('')}</div></details>` : '')
        );
    }

    function syncSegs() {
        document.querySelectorAll('#nim-modal [data-seg-for]').forEach((box) => {
            const sel = $(box.dataset.segFor);
            if (!sel) return;
            box.querySelectorAll('button').forEach((b) => {
                const on = b.dataset.v === sel.value;
                b.classList.toggle('on', on);
                b.setAttribute('aria-pressed', on ? 'true' : 'false');
            });
            const exp = box.parentElement.querySelector('.nim-seg-exp');
            const opt = sel.options[sel.selectedIndex];
            const on = box.querySelector('button.on');
            // 按钮上的字已经说清楚了就不再重复一遍
            if (exp) exp.textContent = opt && (!on || opt.textContent.trim() !== on.textContent.trim()) ? opt.textContent : '';
        });
    }

    function fieldHtml(f) {
        const id = `nim-f-${f.key.replace(/\./g, '-')}`;
        // 所有小说共用的设置在名字后面标出来，其余的只管现在这本
        const shared = GLOBAL_KEY_SET.has(f.key) ? ' <span class="nim-shared-tag" title="所有小说共用，改了每本都生效">共用</span>' : '';
        if (f.type === 'check') {
            const hint = f.hint ? `<span class="nim-hint">${esc(f.hint)}</span>` : '';
            return `<label class="nim-check"><input type="checkbox" id="${id}" data-key="${f.key}" data-type="check"><span class="nim-switch"></span><span>${esc(f.label)}${shared}${hint}</span></label>`;
        }
        const hint = f.hint ? ` <span class="nim-hint">${esc(f.hint)}</span>` : '';
        let input;
        const wide = f.type === 'textarea' || f.type === 'lines' || f.type === 'json';
        if (wide) {
            input = `<textarea id="${id}" class="nim-input nim-textarea" rows="${f.rows || 4}" data-key="${f.key}" data-type="${f.type}"></textarea>`;
        } else if (f.type === 'select') {
            input = `<select id="${id}" class="nim-input" data-key="${f.key}" data-type="select">${f.options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select>`;
        } else {
            const t = f.type === 'number' ? 'number' : f.type === 'password' ? 'password' : 'text';
            input = `<input id="${id}" class="nim-input" type="${t}" ${f.step ? `step="${f.step}"` : ''} data-key="${f.key}" data-type="${f.type}">`;
        }
        const reset = f.reset ? ` <button type="button" class="nim-btn ghost sm" data-reset="${f.key}">恢复默认</button>` : '';
        const btn = f.button ? ` <button type="button" class="nim-btn ghost sm" id="${f.button.id}">${esc(f.button.label)}</button>` : '';
        const seg = f.type === 'select' && SEG_LABELS[f.key];
        if (seg)
            return `<div class="nim-field wide nim-field-seg"><label>${esc(f.label)}${shared}${hint}</label><div class="nim-segc" data-seg-for="${id}" role="group" aria-label="${esc(f.label)}">${Object.keys(seg).map((v) => `<button type="button" data-v="${esc(v)}">${esc(seg[v])}</button>`).join('')}</div><div class="nim-hint nim-seg-exp"></div><div class="nim-seg-src">${input}</div></div>`;
        return `<div class="nim-field${wide || f.wide ? ' wide' : ''}"><label for="${id}">${esc(f.label)}${shared}${hint}${reset}${btn}</label>${input}</div>`;
    }

    function fillFields() {
        document.querySelectorAll('#nim-modal [data-key]').forEach((el) => {
            const v = getPath(State.settings, el.dataset.key);
            const t = el.dataset.type;
            if (t === 'check') el.checked = !!v;
            else if (t === 'lines') el.value = (v || []).join('\n');
            else if (t === 'json') el.value = JSON.stringify(v ?? null, null, 2);
            else el.value = v ?? '';
        });
        syncSegs();
    }

    function collectFields() {
        let ok = true;
        document.querySelectorAll('#nim-modal [data-key]').forEach((el) => {
            const t = el.dataset.type;
            let v;
            if (t === 'check') v = el.checked;
            else if (t === 'number') v = el.value === '' ? 0 : Number(el.value);
            else if (t === 'lines') v = el.value.split('\n').map((x) => x.trim()).filter(Boolean);
            else if (t === 'json') {
                try {
                    v = JSON.parse(el.value);
                    el.classList.remove('nim-bad');
                } catch (e) {
                    el.classList.add('nim-bad');
                    ok = false;
                    return;
                }
            } else v = el.value;
            setPath(State.settings, el.dataset.key, v);
        });
        if (State.settings.aliasMode === 'persona') State.settings.personaName = ST.currentUserName();
        saveSettings();
        if (State.engine) {
            // 已分好的层不变，其他设置即时生效
            const keep = { layerChars: State.engine.settings.layerChars, chapterRegex: State.engine.settings.chapterRegex, adPatterns: State.engine.settings.adPatterns };
            Object.assign(State.engine.settings, State.settings, keep);
            State.engine.settings.tableRoles = { ...C.DEFAULT_TABLE_ROLES, ...State.settings.tableRoles };
        }
        return ok;
    }

    // ============================================
    // API（OpenAI 兼容）
    // ============================================

    function chatUrl(endpoint) {
        let base = (endpoint || '').trim();
        if (!base) throw new Error('请先填写 API 地址');
        if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
        base = base.replace(/\/+$/, '');
        return /\/chat\/completions$/i.test(base) ? base : base + '/chat/completions';
    }

    function modelsUrl(endpoint) {
        let url = (endpoint || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
        if (/\/chat\/completions$/i.test(url)) return url.replace(/\/chat\/completions$/i, '/models');
        return /\/models$/i.test(url) ? url : url + '/models';
    }

    function headers() {
        const h = { 'Content-Type': 'application/json' };
        if (State.settings.apiKey) h.Authorization = `Bearer ${State.settings.apiKey}`;
        return h;
    }

    async function fetchModels() {
        const resp = await fetch(modelsUrl(State.settings.apiEndpoint), { headers: headers() });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : data?.models || [];
        return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
    }

    const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
    /** 网络错误隔多久重试（秒）：网络抖一下常常十几秒才恢复，退避要比它长，一共等两分钟左右 */
    const NET_BACKOFF = [2, 4, 8, 15, 30, 60];

    // ============================================
    // 后台保活
    // ============================================
    // 手机上页面切到后台后，浏览器会把定时器和网络请求放慢甚至暂停，有的系统还会把整个应用冻住，
    // 挂机处理到一半就断了。正在出声的页面不会被这样对待，所以有请求在跑时放一段听不见的低频声音
    // （30Hz、音量约千分之二）。用 Web Audio 而不是 <audio>：不抢音频焦点，不会打断正在放的音乐。
    const KeepAlive = Shared.keepAlive || (Shared.keepAlive = (() => {
        const document = realDocument; // 保活不属于哪一本书，直接用页面本身
        let ctx = null;
        let media = null; // 「加强」模式用的 <audio>
        let users = 0;
        let offTimer = null;
        let beat = null;
        let lastBeat = 0;
        let hiddenAt = 0;
        let told = ''; // 上次在日志里报的状态，变了才再报
        // 共用设置由书架给（哪本书建的这个对象不重要，那本书之后可能被删掉）
        const enabled = () => !!Shared.settings() && Shared.settings().keepAlive !== false;
        const strong = () => enabled() && !!Shared.settings().keepAliveStrong;
        const log = (msg) => Shared.log(msg);

        // 另外两种浏览器认的「这个页面有事在忙，别停」的信号：占着一把 Web Lock、开着一个 WebRTC 连接对象
        let lockRelease = null;
        let peer = null;
        function holdExtras() {
            try {
                if (!lockRelease && typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) {
                    // 锁是过一会儿才拿到的：拿到时要是已经不需要了，马上放掉
                    let wanted = true;
                    lockRelease = () => (wanted = false);
                    Promise.resolve(navigator.locks.request('novel-importer-keepalive', () => (wanted ? new Promise((res) => (lockRelease = res)) : undefined))).catch(() => {});
                }
            } catch (e) {
                /* 忽略 */
            }
            try {
                const PC = typeof window !== 'undefined' && (window.RTCPeerConnection || window.webkitRTCPeerConnection);
                if (!peer && PC) {
                    peer = new PC();
                    if (peer.createDataChannel) peer.createDataChannel('keepalive');
                }
            } catch (e) {
                peer = null;
            }
        }
        function dropExtras() {
            if (lockRelease) lockRelease();
            lockRelease = null;
            if (peer) {
                try {
                    peer.close();
                } catch (e) {
                    /* 忽略 */
                }
            }
            peer = null;
        }
        function open() {
            holdExtras();
            if (ctx) return;
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            try {
                ctx = new AC();
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.frequency.value = 30;
                gain.gain.value = 0.002;
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start();
            } catch (e) {
                ctx = null;
            }
        }
        /** 2 秒、8kHz、16 位的 30Hz 极小声正弦波，循环播放 */
        function quietWav() {
            const n = 16000;
            const buf = new ArrayBuffer(44 + n * 2);
            const v = new DataView(buf);
            const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
            str(0, 'RIFF');
            v.setUint32(4, 36 + n * 2, true);
            str(8, 'WAVEfmt ');
            v.setUint32(16, 16, true);
            v.setUint16(20, 1, true);
            v.setUint16(22, 1, true);
            v.setUint32(24, 8000, true);
            v.setUint32(28, 16000, true);
            v.setUint16(32, 2, true);
            v.setUint16(34, 16, true);
            str(36, 'data');
            v.setUint32(40, n * 2, true);
            for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(60 * Math.sin((2 * Math.PI * 30 * i) / 8000)), true);
            return new Blob([buf], { type: 'audio/wav' });
        }
        function playMedia() {
            if (!strong()) return;
            try {
                if (!media) {
                    media = new Audio(URL.createObjectURL(quietWav()));
                    media.loop = true;
                }
                if (media.paused) Promise.resolve(media.play()).catch(() => {});
            } catch (e) {
                media = null;
            }
        }
        function resume() {
            if (ctx && ctx.state === 'suspended') Promise.resolve(ctx.resume()).catch(() => {});
        }
        const running = () => (!!ctx && ctx.state === 'running') || (!!media && !media.paused);
        function shut() {
            clearInterval(beat);
            beat = null;
            told = '';
            dropExtras();
            if (media) {
                try {
                    media.pause();
                } catch (e) {
                    /* 忽略 */
                }
            }
            if (ctx) {
                const c = ctx;
                ctx = null;
                Promise.resolve(c.close()).catch(() => {});
            }
        }
        function idleLater() {
            clearTimeout(offTimer);
            offTimer = setTimeout(() => users === 0 && shut(), 90000);
        }
        /** 状态变了在日志里说一声：没启动的话，用户得知道要点一下页面 */
        let offFor = 0;
        function report() {
            const now = running() ? 'on' : 'off';
            // 刚开始那一两秒声音还没起来，不算没启动
            offFor = now === 'off' ? offFor + 1 : 0;
            if (now === told || (now === 'off' && offFor < 3)) return;
            told = now;
            log(now === 'on' ? '后台保活已启动' : '后台保活没能启动（浏览器要先有一次点按才让出声）：点一下页面任意位置就会启动');
        }
        function tick() {
            const t = Date.now();
            const gap = t - lastBeat;
            lastBeat = t;
            // 正常每秒一次；隔了很久才轮到，说明这段时间页面被浏览器或系统停住了
            if (gap > 20000) log(`页面被暂停了约 ${Math.round(gap / 1000)} 秒（切到后台后被浏览器或系统停住）${running() ? '' : '，后台保活没在运行'}`);
            if (users > 0) report();
        }
        if (typeof document !== 'undefined' && document.addEventListener) {
            // 浏览器只在点按的那一下允许开始出声，所以窗口开着时每次点按都把声音准备好；
            // 点「开始」的那一下就已经在出声了，之后的请求不用再等点按
            document.addEventListener(
                'pointerdown',
                () => {
                    if (!enabled() || (users === 0 && !document.querySelector('#nim-modal, #nim-shelf'))) return;
                    open();
                    resume();
                    playMedia();
                    if (users === 0) idleLater();
                },
                true,
            );
            document.addEventListener('visibilitychange', () => {
                if (users === 0) return;
                if (document.hidden) hiddenAt = Date.now();
                else if (hiddenAt) {
                    log(`回到前台，离开了 ${Math.round((Date.now() - hiddenAt) / 1000)} 秒，后台保活${running() ? '一直在运行' : '没在运行'}`);
                    hiddenAt = 0;
                    resume();
                }
            });
        }
        return {
            acquire() {
                if (!enabled()) return false;
                users++;
                clearTimeout(offTimer);
                open();
                resume();
                playMedia();
                if (!beat) {
                    lastBeat = Date.now();
                    beat = setInterval(tick, 1000);
                }
                return true;
            },
            /** 两层之间会歇一会儿，过一阵没有新请求才真的关掉 */
            release() {
                users = Math.max(0, users - 1);
                if (users === 0) idleLater();
            },
            active: running,
        };
    })());

    /** 流式调用，超时按「多久没收到新数据」算 */
    // 有的中转站不认 stream_options，报错一次后就不再带
    let usageOptOk = true;
    // 中转站不认 reasoning_effort 时报错一次就不再带（改了设置也不重试，刷新页面才重新试）
    let effortOk = true;

    /** 「额外请求参数」：JSON 对象，写错了直接报错，免得悄悄没生效 */
    function parseExtraBody(text) {
        const t = String(text || '').trim();
        if (!t) return {};
        let v;
        try {
            v = JSON.parse(t);
        } catch (e) {
            throw new Error(`「额外请求参数」不是合法的 JSON：${e.message}`);
        }
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('「额外请求参数」要写成 {...} 这样的 JSON 对象');
        for (const k of ['model', 'messages', 'stream']) delete v[k];
        return v;
    }

    // ============================================
    // 独立线程接收
    // ============================================
    // 页面不在最前面时，有的内核（安卓 WebView）会停下页面里「接收数据」这类任务，定时器却照常走：
    // 回复收到一半就没了下文，页面等到超时才当成断线重发，上游其实已经生成完、钱也花了。
    // 所以把请求放到 Worker 里发、在 Worker 里收：它不归页面这套规则管，「多久没数据」也由它来算。
    // 收到的数据通过消息交给页面，页面一时处理不了也只是排着队，不会丢。
    const BG_WORKER_SRC = `
let ctl = null;
onmessage = async (e) => {
    const m = e.data;
    if (m.t === 'abort') { if (ctl) ctl.abort(); return; }
    ctl = new AbortController();
    let got = 0, idle = false, timer = null;
    const t0 = Date.now();
    let last = t0;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => { idle = true; ctl.abort(); }, m.idleMs); };
    try {
        arm();
        const r = await fetch(m.url, { method: m.method, headers: m.headers, body: m.body, signal: ctl.signal });
        postMessage({ t: 'head', status: r.status, ct: r.headers.get('content-type') || '' });
        if (r.body) {
            const rd = r.body.getReader();
            for (;;) {
                arm();
                const { done, value } = await rd.read();
                if (done) break;
                got += value.byteLength;
                last = Date.now();
                postMessage({ t: 'chunk', buf: value });
            }
        }
        clearTimeout(timer);
        postMessage({ t: 'done' });
    } catch (err) {
        clearTimeout(timer);
        postMessage({ t: 'err', idle, name: err && err.name, message: String((err && err.message) || err), got, secs: Math.round((Date.now() - t0) / 1000), quiet: Math.round((Date.now() - last) / 1000) });
    }
};`;
    let bgWorkerUrl = null;
    let bgBroken = false;

    function bgUsable() {
        return !bgBroken && State.settings && State.settings.bgReceive !== false && typeof Worker === 'function' && typeof Blob === 'function' && typeof URL !== 'undefined' && !!URL.createObjectURL;
    }

    /**
     * 和 fetch 用法差不多，但请求在 Worker 里跑。idleMs：多久没收到数据算断（Worker 自己计时）。
     * 返回的对象只有这里用得到的那几样：ok、status、headers.get、text()、json()、body.getReader()。
     * 超时或被停止时抛 AbortError，err.info 里带着收了多少、多久没数据。
     */
    function bgFetch(url, init, idleMs, signal) {
        return new Promise((resolve, reject) => {
            let worker;
            try {
                if (!bgWorkerUrl) bgWorkerUrl = URL.createObjectURL(new Blob([BG_WORKER_SRC], { type: 'text/javascript' }));
                worker = new Worker(bgWorkerUrl);
            } catch (e) {
                bgBroken = true;
                const err = new Error('BG_UNAVAILABLE');
                err.bgUnavailable = true;
                reject(err);
                return;
            }
            const queue = [];
            let waiter = null;
            let ended = false;
            let failure = null;
            let headed = false;
            const finish = () => {
                if (signal) signal.removeEventListener('abort', onAbort);
                try {
                    worker.terminate();
                } catch (e) {
                    /* 忽略 */
                }
            };
            const toError = (m) => {
                const aborted = m.idle || m.name === 'AbortError';
                const err = new Error(aborted ? 'aborted' : m.message);
                err.name = aborted ? 'AbortError' : m.name || 'TypeError';
                err.info = { idle: !!m.idle, got: m.got || 0, secs: m.secs || 0, quiet: m.quiet || 0 };
                return err;
            };
            const pump = () => {
                if (!waiter) return;
                if (queue.length) {
                    const w = waiter;
                    waiter = null;
                    w.resolve({ done: false, value: queue.shift() });
                } else if (failure) {
                    const w = waiter;
                    waiter = null;
                    w.reject(failure);
                } else if (ended) {
                    const w = waiter;
                    waiter = null;
                    w.resolve({ done: true, value: undefined });
                }
            };
            function onAbort() {
                try {
                    worker.postMessage({ t: 'abort' });
                } catch (e) {
                    /* 忽略 */
                }
            }
            const readAll = async () => {
                const parts = [];
                const rd = resp.body.getReader();
                for (;;) {
                    const { done, value } = await rd.read();
                    if (done) break;
                    parts.push(value);
                }
                const dec = new TextDecoder();
                return parts.map((p) => dec.decode(p, { stream: true })).join('') + dec.decode();
            };
            const resp = {
                ok: false,
                status: 0,
                headers: { get: () => '' },
                body: { getReader: () => ({ read: () => new Promise((res, rej) => ((waiter = { resolve: res, reject: rej }), pump())) }) },
                text: readAll,
                json: async () => JSON.parse(await readAll()),
                close: () => finish(),
            };
            worker.onmessage = (e) => {
                const m = e.data || {};
                if (m.t === 'head') {
                    headed = true;
                    resp.status = m.status;
                    resp.ok = m.status >= 200 && m.status < 300;
                    resp.headers = { get: (k) => (String(k).toLowerCase() === 'content-type' ? m.ct : '') };
                    resolve(resp);
                } else if (m.t === 'chunk') {
                    queue.push(m.buf);
                    pump();
                } else if (m.t === 'done') {
                    ended = true;
                    finish();
                    pump();
                } else if (m.t === 'err') {
                    failure = toError(m);
                    finish();
                    if (headed) pump();
                    else reject(failure);
                }
            };
            worker.onerror = (e) => {
                // Worker 本身起不来（被安全策略拦了之类）：以后都走页面里的老办法
                if (!headed) bgBroken = true;
                failure = new Error(`独立线程出错：${(e && e.message) || '未知'}`);
                failure.bgUnavailable = !headed;
                finish();
                if (headed) pump();
                else reject(failure);
            };
            if (signal) {
                if (signal.aborted) onAbort();
                else signal.addEventListener('abort', onAbort);
            }
            worker.postMessage({ url, method: init.method, headers: init.headers, body: init.body, idleMs });
        });
    }

    /** 断线时在日志里多说一句：收了多少、多久没数据，好判断是真断还是页面没收到 */
    function stallNote(e) {
        const i = e && e.info;
        if (!i) return '';
        const p = e.partial;
        const tail = p ? `，正文已到 ${p.chars} 字${p.think && !p.chars ? `（还在思考，思考 ${p.think} 字）` : ''}，没等到结束标记` : '';
        return `（请求已进行 ${i.secs} 秒，收到 ${(i.got / 1024).toFixed(1)}KB，最后 ${i.quiet} 秒没有数据${tail}）`;
    }

    /** 返回回复文本；接口给了真实用量就放在 State.lastUsage */
    /**
     * meta：这次请求的用量、思考写在这里（几层同时改时各算各的）；State.lastUsage/lastThink 也照旧写一份。
     */
    async function callAPI(messages, onChunk, meta = {}) {
        const s = State.settings;
        State.lastUsage = null;
        State.lastThink = '';
        meta.usage = null;
        meta.think = '';
        meta.truncated = '';
        const setUsage = (u) => (State.lastUsage = meta.usage = u);
        const setThink = (t) => (State.lastThink = meta.think = t);
        const timeout = Number(s.apiTimeout) || 300000;
        const body = { model: s.apiModel || 'gpt-4o', messages, temperature: Number(s.temperature), stream: true };
        if (s.maxTokens) body.max_tokens = Number(s.maxTokens);
        if (usageOptOk) body.stream_options = { include_usage: true };
        if (s.reasoningEffort && effortOk) body.reasoning_effort = s.reasoningEffort;
        Object.assign(body, parseExtraBody(s.extraBody));
        const controller = new AbortController();
        State.abort = controller;
        // 几个请求同时在跑时，「停止」要把它们都停掉
        (State.aborts || (State.aborts = new Set())).add(controller);
        const kept = KeepAlive.acquire();
        try {
            return await callAPIWith(messages, onChunk, meta, { s, body, controller, timeout, setUsage, setThink });
        } finally {
            State.aborts.delete(controller);
            if (kept) KeepAlive.release();
        }
    }

    async function callAPIWith(messages, onChunk, meta, { s, body, controller, timeout, setUsage, setThink }) {
        // 独立线程接收时由它自己算超时：页面的定时器在后台照常走，数据却可能还排着队没交过来，不能拿它判断断没断
        const bg = bgUsable();
        let timer = bg ? null : setTimeout(() => controller.abort(), timeout);
        let resp;
        try {
            const init = { method: 'POST', headers: headers(), body: JSON.stringify(body) };
            resp = bg ? await bgFetch(chatUrl(s.apiEndpoint), init, timeout, controller.signal) : await fetch(chatUrl(s.apiEndpoint), { ...init, signal: controller.signal });
        } catch (e) {
            clearTimeout(timer);
            // 独立线程起不来：这次起改回页面里收
            if (e.bgUnavailable) return callAPIWith(messages, onChunk, meta, { s, body, controller, timeout, setUsage, setThink });
            const err = new Error(e.name === 'AbortError' ? `请求超时或已停止${stallNote(e)}` : `网络错误：${e.message}`);
            err.retryable = e.name !== 'AbortError' || !State.stopped;
            throw err;
        }
        if (!resp.ok) {
            clearTimeout(timer);
            const t = await resp.text().catch(() => '');
            if (usageOptOk && resp.status === 400 && /stream_options|include_usage/i.test(t)) {
                usageOptOk = false;
                return callAPI(messages, onChunk, meta);
            }
            if (body.reasoning_effort && resp.status === 400 && /reasoning_effort|reasoning/i.test(t)) {
                effortOk = false;
                log('中转站不认「思考强度」（reasoning_effort），这次起不再发这个参数；可以改用「额外请求参数」');
                return callAPI(messages, onChunk, meta);
            }
            const err = new Error(`API 返回 ${resp.status}：${t.slice(0, 300)}`);
            err.retryable = RETRYABLE.has(resp.status);
            throw err;
        }
        const ct = resp.headers.get('content-type') || '';
        if (!ct.includes('event-stream') || !resp.body) {
            clearTimeout(timer);
            const data = await resp.json();
            if (data && data.usage) setUsage(data.usage);
            const msg = data?.choices?.[0]?.message || {};
            const text = msg.content || '';
            const th = msg.reasoning_content || msg.reasoning || msg.thinking || '';
            if (typeof th === 'string') setThink(th);
            // 不是流式的回复没有「结束标记」一说，只看接口给的结束原因
            meta.truncated = truncatedKind(data?.choices?.[0]?.finish_reason, true);
            if (onChunk) onChunk(text, text);
            return text;
        }
        try {
            return await readSSE(resp, {
                onDelta: onChunk,
                onUsage: setUsage,
                onThink: setThink,
                onEnd: ({ finish, done }) => (meta.truncated = truncatedKind(finish, done)),
                onTick: () => {
                    if (bg) return;
                    clearTimeout(timer);
                    timer = setTimeout(() => controller.abort(), timeout);
                },
            });
        } catch (e) {
            if (e.name === 'AbortError') {
                const err = new Error(`响应中断：太久没有收到新数据${stallNote(e)}`);
                err.retryable = !State.stopped;
                throw err;
            }
            // 回复传到一半断了（网络抖动、中转站报流式错误）：和连不上一样，等一会儿再试
            if (e.retryable === undefined) {
                if (!/^流式错误/.test(e.message || '')) e.message = `回复传到一半断了：${e.message}`;
                e.retryable = !State.stopped;
                e.midStream = true;
            }
            throw e;
        } finally {
            clearTimeout(timer);
            // 提前用了已收全的内容时，连接可能还挂着：关掉
            if (resp.close) resp.close();
            else if (!controller.signal.aborted) controller.abort();
        }
    }

    /**
     * 读 OpenAI 格式的 SSE 流：每段增量调 onDelta(delta, full, think)，每次收到数据先调 onTick（续超时）。
     * DeepSeek 等推理模型先在 reasoning_content 里输出思考，think 是累计的思考内容，只用来显示，不算进回复。
     */
    const FINISH_GRACE = 5000;

    async function readSSE(resp, { onDelta, onUsage, onTick, onThink, onEnd }) {
        // 收完时告诉调用方是怎么结束的：finish 是接口给的结束原因（length = 到了最大输出长度被截断），
        // done 是有没有见到 [DONE]。两个都没有就是连接半路关了，回复多半不全
        let finishReason = '';
        const end = (done) => {
            if (onEnd) onEnd({ finish: finishReason, done });
            return full;
        };
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let full = '';
        let think = '';
        // 正文已经给了结束标记（finish_reason）之后，只剩用量和 [DONE]。有的环境（页面在后台或小窗）
        // 这最后一小段或「连接已关闭」迟迟交不过来，干等只会等到超时、把一份完整的回复当成断线重发。
        // 所以见到结束标记后最多再等 FINISH_GRACE 毫秒，等不到就直接用已经收全的正文。
        let finished = false;
        let pending = null;
        const TIMEOUT = {};
        for (;;) {
            if (onTick) onTick();
            let res;
            try {
                if (!pending) pending = reader.read();
                if (finished) {
                    let tm;
                    res = await Promise.race([pending, new Promise((r) => (tm = setTimeout(() => r(TIMEOUT), FINISH_GRACE)))]);
                    clearTimeout(tm);
                    if (res === TIMEOUT) {
                        pending.catch(() => {});
                        log('回复已经收全，结束信号没等到，直接用收到的内容');
                        break;
                    }
                } else {
                    res = await pending;
                }
            } catch (e) {
                // 结束标记都到了才断的，正文是全的
                if (finished && !State.stopped) break;
                if (e && typeof e === 'object') e.partial = { chars: full.length, think: think.length };
                throw e;
            }
            pending = null;
            const { done, value } = res;
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            for (const line of lines) {
                const t = line.trim();
                if (!t.startsWith('data:')) continue;
                const d = t.slice(5).trim();
                if (!d) continue;
                if (d === '[DONE]') return end(true);
                let j;
                try {
                    j = JSON.parse(d);
                } catch (e) {
                    continue;
                }
                if (j.error) throw new Error(`流式错误：${j.error.message || JSON.stringify(j.error)}`);
                if (j.usage && onUsage) onUsage(j.usage);
                const dl = j.choices?.[0]?.delta || {};
                if (j.choices?.[0]?.finish_reason) {
                    finished = true;
                    finishReason = String(j.choices[0].finish_reason);
                }
                const r = dl.reasoning_content || dl.reasoning || dl.thinking || '';
                if (r && typeof r === 'string') {
                    think += r;
                    if (onThink) onThink(think);
                    if (onDelta) onDelta('', full, think);
                }
                const delta = dl.content || j.choices?.[0]?.message?.content || '';
                if (delta) {
                    full += delta;
                    if (onDelta) onDelta(delta, full, think);
                }
            }
        }
        return end(false);
    }

    /** 回复是不是被截断了：length = 到了最大输出长度；noend = 没有结束原因也没有 [DONE]，连接就关了 */
    function truncatedKind(finish, done) {
        if (/^(length|max_tokens|MAX_TOKENS)$/.test(String(finish || ''))) return 'length';
        return !finish && !done ? 'noend' : '';
    }

    /** 实时输出框里显示的内容：有思考就先列思考，再列正文 */
    function liveText(full, think) {
        if (!think) return full;
        return full ? `【思考】\n${think}\n\n【正文】\n${full}` : `【思考中】\n${think}`;
    }

    /** 给引擎用：网络错误自己退避重试，格式错误交给引擎重试 */
    async function callModel(messages, info) {
        let last;
        // 请求失败最多再试几次（设置里能改）；传到一半才断的前面那段已经花了 token，同样算在里面
        const maxRetry = Math.max(0, Math.min(20, Math.floor(Number(State.settings.netRetries ?? 3)) || 0));
        for (let k = 0; k <= maxRetry; k++) {
            if (State.stopped) throw new Error('ABORTED');
            try {
                const meta = {};
                // 几层同时改时，实时输出按层分开存，界面显示当前看的那层（没有就显示最近有动静的）
                const live = { info, text: '', body: 0, thinking: false };
                (State.lives || (State.lives = new Map())).set(info.layer, live);
                State.stream = '';
                State.streamBody = 0;
                State.streamThinking = false;
                let text;
                try {
                    text = await callAPI(
                        messages,
                        (_d, full, think) => {
                            live.text = liveText(full, think);
                            live.body = full.length;
                            live.thinking = !!think && !full;
                            State.lastLive = live;
                            renderStream(info);
                        },
                        meta,
                    );
                } finally {
                    if (State.lives.get(info.layer) === live) State.lives.delete(info.layer);
                }
                // 思考（reasoning_content）也交给引擎记在这次请求上，原始输出里能看到
                // 回复被截断（到了最大输出长度，或者没等到结束标记连接就关了）也告诉引擎：缺东西时它会重来，不会当成完整的收下
                if (meta.truncated) log(`第 ${info.layer + 1} 层的回复${meta.truncated === 'length' ? '到了最大输出长度，被截断了（可以调大「最大输出」，或者把每层字数调小）' : '没等到结束标记连接就关了，可能不完整'}`);
                return { text, usage: meta.usage, think: meta.think || '', truncated: meta.truncated || '' };
            } catch (e) {
                last = e;
                if (!e.retryable || k >= maxRetry) {
                    if (e.retryable && maxRetry) log(`第 ${info.layer + 1} 层请求失败，已重试 ${maxRetry} 次，不再重试（「请求失败重试次数」可改）：${e.message}`);
                    throw e;
                }
                const wait = NET_BACKOFF[Math.min(k, NET_BACKOFF.length - 1)];
                log(`第 ${info.layer + 1} 层请求失败，${wait} 秒后重试（第 ${k + 1}/${maxRetry} 次）：${e.message}`);
                // 等的时候每秒看一眼，点了停止马上停
                for (let t = 0; t < wait && !State.stopped; t++) await sleep(1000);
            }
        }
        throw last;
    }

    // ============================================
    // 断点续传（IndexedDB）
    // ============================================

    /** 书架上这本书那张卡片要显示的东西：和进度一起存，书架不用把每本书的全部内容读出来 */
    function bookMeta() {
        const e = State.engine;
        const results = e ? e.results : [];
        return {
            id: ctx.id,
            name: baseName(),
            chars: State.text.length,
            total: e ? e.layers.length : 0,
            done: results.filter((r) => r && r.status === 'done').length,
            reviewing: e && e.reviewing !== null ? e.reviewing : null,
            failed: results.some((r) => r && r.status === 'failed'),
            time: Date.now(),
        };
    }

    /** 每本书存在自己的位置（book:书的编号），和别的书互不覆盖；书架卡片的信息（meta:编号）在同一次写入里一起存 */
    let saveFailAt = 0;
    /** 存成功返回 true。存不进去（浏览器空间满了之类）要让人看见：不然以为存好了，刷新页面进度就没了 */
    async function dbPut(value) {
        if (ctx.dead) return false; // 这本书已经从书架删掉了
        try {
            const db = await sharedOpenDB();
            const meta = bookMeta();
            await new Promise((res, rej) => {
                const tx = db.transaction([STORE], 'readwrite');
                tx.objectStore(STORE).put({ key: BOOK_PREFIX + ctx.id, value, time: Date.now() });
                tx.objectStore(STORE).put({ key: META_PREFIX + ctx.id, value: meta, time: Date.now() });
                // 从老版本搬过来的那一本：存成功了才算搬完（和这次写入同成同败），没存成下次打开页面再搬
                if (ctx.legacy) tx.objectStore(STORE).put({ key: MIGRATED_KEY, value: true, time: Date.now() });
                tx.oncomplete = res;
                tx.onerror = () => rej(tx.error);
                tx.onabort = () => rej(tx.error);
            });
            State.saved = true;
            saveFailAt = 0;
            rememberNovelFolder();
            return true;
        } catch (e) {
            const msg = (e && e.message) || String(e);
            State.saved = false;
            log(`保存进度失败：${msg}`);
            // 一直存不进去时每分钟最多提醒一次
            if (Date.now() - saveFailAt > 60000) {
                saveFailAt = Date.now();
                toast(`《${baseName() || '小说'}》的进度没存进去（${String(msg).slice(0, 60)}）。多半是浏览器的存储空间满了，请先「导出任务进度」留底`, 'error');
            }
            return false;
        }
    }

    async function dbGet() {
        try {
            const db = await sharedOpenDB();
            return await new Promise((res) => {
                // 搬老版本进度时（ctx.legacy）读老位置，之后都读写这本书自己的位置
                const req = db.transaction([STORE], 'readonly').objectStore(STORE).get(ctx.legacy ? LEGACY_KEY : BOOK_PREFIX + ctx.id);
                req.onsuccess = () => res(req.result ? req.result.value : null);
                req.onerror = () => res(null);
            });
        } catch (e) {
            return null;
        }
    }

    function snapshot() {
        return {
            bookId: ctx.id,
            // 跟着这本书走的设置（接口、模型这些共用的不在里面）
            settings: bookSettingsOf(State.settings),
            text: State.text,
            fileName: State.fileName,
            tableTemplate: State.tableTemplate,
            seedWorldbook: State.seedWorldbook,
            seedGlossary: State.seedGlossary,
            glossaryRemoved: State.glossaryRemoved,
            ledgerManual: State.ledgerManual,
            ledgerRemoved: State.ledgerRemoved,
            plan: State.plan,
            planBook: State.planBook,
            images: State.images,
            imagePaths: State.imagePaths,
            compareText: State.compareText,
            compareName: State.compareName,
            meta: State.meta,
            engine: engineSnapshot(),
        };
    }

    /**
     * 引擎的进度。引擎里那份设置只留跟着书走的部分：接口地址、密钥、模型、预设方案库这些共用的不跟着进度存，
     * 也就不会出现在「导出任务进度」的文件里（这个文件常常要发给别人）
     */
    function engineSnapshot() {
        if (!State.engine) return null;
        const s = State.engine.serialize();
        return { ...s, settings: bookSettingsOf(s.settings) };
    }

    let saveTimer = null;
    function saveProgress() {
        hub.bookChanged(ctx.id);
        // 还没选小说的空书不存，免得书架上多出一张空卡片
        if (!State.text && !State.engine) return;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            dbPut(snapshot());
        }, 300);
    }

    /** 有还没写进去的进度就马上写（离开这本书、关页面前用） */
    async function flushSave() {
        if (!saveTimer) return;
        clearTimeout(saveTimer);
        saveTimer = null;
        await dbPut(snapshot());
    }

    /** 建好实例后读一次：先取设置，再把这本书存着的进度（连同它自己的设置）恢复出来 */
    let loading = null;
    /** 读只读一次；还在读的时候再调，等的是同一次（没读完就打开窗口、开始处理，会拿空设置盖掉这本书存着的） */
    function load() {
        if (!loading) {
            loading = (async () => {
                State.loaded = true;
                loadSettings();
                const snap = await dbGet();
                if (snap && (snap.text || snap.engine)) {
                    restoreSnapshot(snap);
                    State.saved = true;
                    log(`已恢复上次的任务：${State.fileName}`);
                }
            })();
        }
        return loading;
    }

    function restoreSnapshot(snap) {
        if (!snap) return;
        // 这本书自己的设置要在重建引擎之前盖上去；老版本存的进度里没有这一项，就用设置里现在的
        if (snap.settings && typeof snap.settings === 'object') State.settings = withDefaults({ ...State.settings, ...bookSettingsOf(snap.settings) });
        else if (!ctx.legacy && snap.engine && snap.engine.settings) {
            // 老版本导出的任务进度：没有单独存设置，就用引擎里记着的那份（分层用的那几项界面上照现在的显示）
            const old = bookSettingsOf(snap.engine.settings);
            for (const k of ['layerChars', 'chapterRegex', 'adPatterns', 'protagonistGuess']) delete old[k];
            State.settings = withDefaults({ ...State.settings, ...old });
        }
        State.text = snap.text || '';
        State.fileName = snap.fileName || '';
        State.tableTemplate = snap.tableTemplate || null;
        State.seedWorldbook = snap.seedWorldbook || null;
        State.seedGlossary = snap.seedGlossary || null;
        State.glossaryRemoved = Array.isArray(snap.glossaryRemoved) ? snap.glossaryRemoved : [];
        State.ledgerManual = Array.isArray(snap.ledgerManual) ? snap.ledgerManual : [];
        State.ledgerRemoved = Array.isArray(snap.ledgerRemoved) ? snap.ledgerRemoved : [];
        State.plan = window.NovelImporterPlotMap.normalizePlan(snap.plan);
        State.planBook = snap.planBook || '';
        State.images = snap.images || [];
        State.imagePaths = snap.imagePaths || null;
        State.compareText = snap.compareText || '';
        State.compareName = snap.compareName || '';
        State.meta = { ...State.meta, ...(snap.meta || {}) };
        if (snap.engine) {
            // 进度里带着的接口、密钥、模型（老版本存的，或者别人导出的）不用：这些一律用现在设置里的
            State.engine = makeEngine(bookSettingsOf(snap.engine.settings));
            State.engine.restore(snap.engine);
        } else State.engine = null;
    }

    // ============================================
    // 引擎
    // ============================================

    function makeEngine(settingsOverride) {
        const s = { ...State.settings, ...(settingsOverride || {}) };
        const engine = C.createEngine({
            settings: s,
            // 取最新的预设：导入、开关、排序后不用重建引擎
            get preset() {
                return State.settings.preset;
            },
            substitute: substituteMacros,
            // 表格模板、初始世界书分好层以后再导入也要马上生效，所以每次取最新的
            get tableTemplate() {
                return State.tableTemplate;
            },
            get seedWorldbook() {
                return State.seedWorldbook;
            },
            // 默认世界书条目在整理世界书里随时能改，导出时取最新的
            get defaultEntries() {
                return State.settings.wbDefaultEntries || [];
            },
            // 术语表在面板里随时能改，引擎每次取最新的
            get seedGlossary() {
                return State.seedGlossary;
            },
            get glossaryRemoved() {
                return State.glossaryRemoved;
            },
            // 对照原文随时能选、能换，引擎每次取最新的
            get compareSource() {
                return State.compareText;
            },
            // 既成事实账本在面板里随时能改，引擎每次取最新的
            get ledgerManual() {
                return State.ledgerManual;
            },
            get ledgerRemoved() {
                return State.ledgerRemoved;
            },
            // 剧情地图里每层的改写安排（指令、新大纲、接回、跳过……），处理时每层取最新的
            planFor: (i) => window.NovelImporterPlotMap.layerPlan(State.plan, i),
            get outputRules() {
                return State.settings.stWorldEnabled ? State.outputRules : '';
            },
            callModel,
            onEvent: onEngineEvent,
        });
        // 剧情地图预扫描认出的主角，引擎每次取最新的。要定义在引擎自己的 settings 上：引擎建的时候会把设置抄一份，定义在传进去的对象上就成了死值
        Object.defineProperty(engine.settings, 'protagonistGuess', { get: () => (State.plan && State.plan.hero) || '', set: () => {}, enumerable: true, configurable: true });
        return engine;
    }

    function onEngineEvent(type, p) {
        if (type === 'layer-start') log(`第 ${p.index + 1} 层开始`);
        else if (type === 'layer-wait') {
            log(`等 ${(p.ms / 1000).toFixed(1)} 秒再发第 ${p.index + 1} 层`);
            setStatus(`等 ${(p.ms / 1000).toFixed(1)} 秒后发第 ${p.index + 1} 层`);
        } else if (type === 'layer-retry') log(`第 ${p.index + 1} 层第 ${p.attempt + 1} 次结果不合格：${p.error}`);
        else if (type === 'layer-repair') log(`第 ${p.index + 1} 层正文没问题，只是 JSON 格式坏了（${p.error}），只让 AI 修格式，不重写正文`);
        else if (type === 'layer-repair-failed') log(`第 ${p.index + 1} 层修格式的请求失败：${p.error}`);
        else if (type === 'layer-warn') log(`第 ${p.index + 1} 层：${p.warnings.join('；')}`);
        else if (type === 'layer-failed') {
            const r = State.engine && State.engine.results[p.index];
            log(`第 ${p.index + 1} 层失败：${p.error}${r && r.tokens ? `；已用 ${tokenText(r.tokens)}` : ''}`);
        }
        else if (type === 'layer-done' && p.json) saveProgress(); // 只重新输出 JSON：结果由按钮那边写日志，这里不再报「第 N 层完成」
        else if (type === 'layer-done') {
            const r = p.result;
            const f = r.patchStats.failed.length;
            if (!State.settings.protagonistName && r.parsed.protagonist) {
                const hero = State.engine && State.engine.finalState().protagonist;
                if (hero && hero !== State.heroLogged) {
                    State.heroLogged = hero;
                    log(`AI 认出主角是「${hero}」，正文里会换成设置的称呼；认错了就在设置「主角与标签」里填上正确的主角原名`);
                }
            }
            log(
                `第 ${p.index + 1} 层完成：${r.parsed.title}${r.divergenceStart ? '（改写起点）' : r.inDivergence ? '（改写中）' : ''}` +
                    (r.patchStats.rewritten ? '，整层改写' : `，补丁 ${r.patchStats.applied} 条${f ? `，${f} 条没对上` : ''}`) +
                    (r.askedBigSummary ? '，已做大总结' : '') +
                    (r.tokens ? `；${tokenText(r.tokens)}` : ''),
            );
            saveProgress();
        } else if (type === 'review') {
            State.selected = p.index;
            saveProgress();
            if ($('nim-modal')) {
                switchTab('run');
                openDetail(true);
            } else {
                // 窗口关着，或者屏幕上是别的书：记下要去处理页，并提醒一声（提示会带上书名）
                State.tab = 'run';
                toast(`第 ${p.index + 1} 层写完了，等你审阅`, 'info');
            }
        } else if (type === 'run-blocked') {
            if (!shown()) toast(`第 ${p.index + 1} 层失败，停下了：${String(p.error || '').slice(0, 80)}`, 'warning');
        } else if (type === 'error') log(`出错：${p.error}`);
        renderAll();
        hub.bookChanged(ctx.id);
    }

    /** 正在处理时不能把引擎换掉：旧的还在后台调 API 花钱，结果却没地方放 */
    function runningBlock(what) {
        // 排队等名额的时候也算：轮到了就要开跑，这时候不能把引擎换掉
        const e = State.engine;
        // 单层的操作（按要求改、只重新输出 JSON）也算：它们回来时会把结果写进引擎，引擎换掉了就白花钱
        const editing = !!(e && e.editing && e.editing.size);
        if (!(e && e.running) && !State.queued && !editing) return false;
        toast(editing && !(e && e.running) && !State.queued ? `第 ${[...e.editing].map((x) => x + 1).join('、')} 层正在单独修改，等改完（或点「停止」）再${what}` : `正在处理中，先点「停止」再${what}`, 'warning');
        return true;
    }

    async function prepareLayers() {
        if (!State.text) return toast('请先选择小说文件', 'warning');
        if (runningBlock('重新分层')) return;
        if (State.engine && State.engine.results.some((r) => r && r.status === 'done')) {
            if (!ask('重新分层会清空已处理的结果，确定吗？')) return;
        }
        collectFields();
        State.engine = makeEngine();
        State.engine.prepare(State.text);
        State.selected = null;
        const st = State.engine.stats;
        log(`分成 ${State.engine.layers.length} 层，去掉广告行 ${st.cleanedLines} 行，重复垃圾段 ${st.repeatedLines} 段，行内水印 ${st.inlineAds} 处`);
        log(`标题按「第X${st.chapterUnit}」${st.translate ? '，识别为外文小说，会整本翻译成简体中文' : ''}${st.images ? `，正文里有 ${st.images} 处插图` : ''}`);
        if (st.emptyChapters.length) {
            const list = st.emptyChapters.slice(0, 20).join('、') + (st.emptyChapters.length > 20 ? ` 等` : '');
            log(`⚠ 有 ${st.emptyChapters.length} 章去掉垃圾内容后没有正文，原文可能被盗版站替换了，建议换个源：${list}`);
            toast(`有 ${st.emptyChapters.length} 章没有正文，详见日志`, 'warning');
        }
        saveProgress();
        renderAll();
    }

    /** 确认框：这本书没显示在屏幕上时（从书架点的开始）带上书名，免得不知道问的是哪本 */
    function ask(msg) {
        return confirm(shown() || !State.fileName ? msg : `《${baseName()}》\n${msg}`);
    }

    async function start() {
        if (State.queued) return; // 已经在排队了
        if (!State.engine) await prepareLayers();
        if (!State.engine) return;
        if (!collectFields()) return toast('有 JSON 格式不对的设置（红框）', 'error');
        if (!State.settings.apiEndpoint || !State.settings.apiModel) return toast('请先填写 API 地址和模型', 'warning');
        if (State.settings.tablesEnabled && !State.tableTemplate) {
            if (!ask('还没导入记忆表格模板，这次不填表格，继续吗？')) return;
        }
        if (!State.settings.protagonistName) log('没填主角原名：让 AI 从前面的层认出主角，认出来后正文里的主角会换成设置的称呼');
        if (State.settings.stWorldEnabled && !(await loadOutputRulesForRun())) return;
        if (State.engine.running || State.queued) return;
        if (State.engine.reviewing !== null) State.engine.accept();
        State.stopped = false;
        const e = State.engine;
        // 同时最多跑几本由书架管：有名额马上跑，没有就排队（等审阅、暂停、停止的书不占名额）
        State.queued = true;
        renderAll();
        const got = await hub.acquireRun(ctx.id, (ahead) => log(`同时在跑的小说已经到上限，排队中（前面还有 ${ahead} 本）；别的书跑完、停下或等审阅时会自动开始`));
        State.queued = false;
        if (!got || State.stopped || State.engine !== e) {
            if (got) hub.releaseRun(ctx.id);
            renderAll();
            hub.bookChanged(ctx.id);
            return;
        }
        try {
            renderAll();
            // 排队的时候用户可能点了单层的操作（重新输出 JSON、按要求改）：引擎正忙着，这次不会开跑，要说一声
            if (e.running || (e.editing && e.editing.size)) {
                log('排到了，但这本书正在做别的操作，这次没有开始；等它做完再点「继续」');
                toast('排到了，但这本书正在做别的操作，等它做完再点「继续」', 'warning');
            }
            await e.run();
        } finally {
            hub.releaseRun(ctx.id);
            hub.bookChanged(ctx.id);
        }
        if (State.engine !== e) return;
        renderAll();
        if (e.reviewing === null && e.results.every((r) => r && r.status === 'done')) {
            log('全部层已完成，可以在「导入酒馆」一键导入');
            // 正在别处打字（比如写某层的修改要求）就不抢着换页
            if (typingIn($('nim-modal')) || !shown()) toast('全部层已完成，可以去「导入酒馆」一键导入', 'success');
            if (!typingIn($('nim-modal'))) switchTab('export');
        }
    }

    /** 开始前重读酒馆世界书；读不到就问一句要不要不带着继续 */
    async function loadOutputRulesForRun() {
        try {
            await refreshStWorlds();
        } catch (e) {
            return ask(`读取酒馆世界书失败（${e.message}），这次不带输出要求继续吗？`);
        }
        if (!State.outputRules) return ask('勾选的酒馆世界书里没有可用的条目，这次不带输出要求继续吗？');
        const n = (State.stWorlds || []).filter((b) => !(State.settings.stWorldExclude || []).includes(b.name) && b.rules).length;
        log(`带上酒馆世界书 ${n} 本作为输出要求，约 ${State.outputRules.length} 字`);
        return true;
    }

    /**
     * 重 roll、按要求改、带意见重做这些单层操作不经过「开始」：
     * 刷新页面后 State.outputRules 是空的，不先读一遍酒馆世界书，输出要求就没发出去。
     */
    async function ensureOutputRules() {
        if (!State.settings.stWorldEnabled) return;
        try {
            await refreshStWorlds();
        } catch (e) {
            toast(`读取酒馆世界书失败，这次没带输出要求：${e.message}`, 'error');
        }
    }

    function stop() {
        State.stopped = true;
        if (State.queued) hub.cancelRun(ctx.id); // 还在排队：不排了
        if (State.engine) State.engine.stop();
        if (State.abort) State.abort.abort();
        for (const c of State.aborts || []) c.abort();
        log('已停止');
    }

    // ============================================
    // 导出与导入酒馆
    // ============================================

    function baseName() {
        return (State.fileName || '小说').replace(/\.(txt|epub)$/i, '');
    }

    function buildOutputs() {
        const e = State.engine;
        if (!e) throw new Error('还没有处理结果');
        // 设置里刚改的（分类的位置、顺序、递增，剧情条目设置）导出时要用上
        collectFields();
        e.settings.worldbookCategories = State.settings.worldbookCategories;
        const floors = e.renderFloors({ highlight: State.settings.importHighlight });
        if (!floors.length) throw new Error('还没有处理完的层');
        const cardName = State.meta.cardName || baseName();
        const worldName = State.meta.worldName || cardName;
        const worldbook = e.exportWorldbook();
        const persona = e.exportPersona();
        const stName = ST.currentUserName();
        const userName = stName || 'User';
        const wantName = State.settings.userMacroToName !== false;
        const chat = C.buildChatArray(floors, { charName: cardName, userName, replaceUserMacro: wantName && !!stName });
        const nameNote = wantName ? (stName ? `楼层里的 {{user}} 换成「${stName}」` : '没读到酒馆当前的用户名，楼层里的 {{user}} 没换（先在酒馆里选好用户角色再导出）') : '';
        let sumNote = '';
        if (State.settings.floorSummaryEnabled) {
            const miss = floors.filter((f) => !f.summary).map((f) => f.layer + 1);
            sumNote = `楼层摘要：${floors.length - miss.length} 层写进去了${miss.length ? `，第 ${miss.slice(0, 20).join('、')}${miss.length > 20 ? ' 等' : ''} 层本层没有摘要，没写` : ''}`;
        } else sumNote = '楼层摘要没开（设置 → 世界书 →「每层楼里也写一份摘要」）';
        return { floors, cardName, worldName, worldbook, persona, chat, nameNote, sumNote, tables: e.exportTables() };
    }

    async function genCardInfo() {
        if (!State.engine) return;
        if (State.engine.running) return toast('正在处理中，先暂停再生成简介', 'warning');
        log('正在生成角色卡简介...');
        // 点过停止后这个标记还留着，不清掉请求一发就会被当成已停止
        State.stopped = false;
        try {
            const job = State.engine.generateCardInfo();
            renderButtons();
            const info = await job;
            State.meta.description = info.description;
            State.meta.scenario = info.scenario;
            saveProgress();
            renderExport();
            log('简介已生成');
        } catch (e) {
            log(e.message === 'ABORTED' || State.stopped ? '已停止生成简介' : `生成简介失败：${e.message}`);
        }
        renderButtons();
    }

    /** 酒馆同一时间只有一个当前聊天、一份记忆表格：几本书不能同时往里写 */
    function tavernFree(what) {
        if (hub.lockTavern(ctx.id)) return true;
        toast(`另一本小说正在往酒馆里写东西，等它结束再${what}`, 'warning');
        return false;
    }

    async function importToTavern() {
        if (State.importing) return;
        if (!tavernFree('导入')) return;
        try {
            await importToTavernLocked();
        } finally {
            hub.unlockTavern(ctx.id);
        }
    }

    async function importToTavernLocked() {
        let out;
        try {
            readMetaInputs();
            out = buildOutputs();
        } catch (e) {
            return toast(e.message, 'warning');
        }
        if (out.nameNote) log(out.nameNote);
        if (out.sumNote) log(out.sumNote);
        const btn = $('nim-import');
        const box = $('nim-import-result');
        const showResult = (cls, text) => {
            box.className = `nim-alert ${cls}`;
            box.textContent = text;
            box.hidden = false;
        };
        // 接续导入：新版小说层 + 旧聊天里玩出来的楼层；世界书和酒馆里现有的合并
        let resume = null;
        if ($('nim-carry-resume')?.checked) {
            if (!Carry.source) return toast('接续导入要先在「从旧聊天搬东西」里选旧聊天并读取', 'warning');
            const sp = C.splitResumeChat(Carry.source);
            if (!sp.ok) return toast(`没法接续导入：${sp.reason}`, 'warning');
            resume = true;
        }
        // 存世界书是同名覆盖。酒馆里已经有这个名字的世界书、又不是这本小说上次导入的那本：先问清楚，
        // 不然玩家自己建的同名世界书会被整本换掉，找不回来（接续导入是合并，但也会按本书的条目去替换、删除，照样要问）
        if (State.meta.importedWorld !== out.worldName && typeof ST.listWorldbookNames === 'function') {
            btn.disabled = true;
            let names = null;
            try {
                names = await ST.listWorldbookNames();
            } catch (e) {
                names = null;
            } finally {
                btn.disabled = false;
            }
            if (names && names.includes(out.worldName)) {
                if (!ask(resume ? `酒馆里已经有一本叫「${out.worldName}」的世界书，接续导入会把这本小说的条目合并进去（同名条目换成小说这边的）。\n\n它就是这本小说以前导入的，点「确定」；是别的世界书，点「取消」，把上面的「世界书名」改一下再导入。` : `酒馆里已经有一本叫「${out.worldName}」的世界书，继续导入会把它整本换成这本小说的，原来的内容找不回来。\n\n它就是这本小说以前导入的，点「确定」；是别的世界书，点「取消」，把上面的「世界书名」改一下再导入。`)) {
                    log(`没有导入：酒馆里已有同名世界书「${out.worldName}」，先改世界书名`);
                    return;
                }
            }
        }
        btn.disabled = true;
        btn.textContent = '导入中…';
        if (!State.meta.description && State.settings.apiEndpoint) {
            toast('简介是空的，先让 AI 生成简介，再导入', 'info');
            showResult('', '简介是空的，正在让 AI 生成简介…');
            await genCardInfo();
        }
        State.importing = true;
        State.stopped = false;
        showResult('', '正在导入，请稍等…');
        try {
            // 读取预览之后在酒馆里又玩了几楼：接续导入时重新读一遍旧聊天（插图也按最新的搬）
            if (resume && Carry.from) {
                try {
                    Carry.source = await ST.getChat(Carry.from.avatar, Carry.from.charName, Carry.from.name);
                } catch (e) {
                    throw new Error(`重新读取旧聊天「${Carry.label}」失败：${e.message}`);
                }
            }
            let chatArray = applyCarry(await attachImages(out.chat, out.cardName, true), resume);
            let worldbook = out.worldbook;
            if (resume) {
                const rc = C.buildResumeChat(chatArray, Carry.source);
                if (!rc.ok) throw new Error(`没法接续导入：${rc.reason}`);
                chatArray = rc.chat;
                resume = { oldChat: Carry.source, sourceStart: rc.sourceStart, mergedStart: rc.mergedStart, count: rc.count, chatName: Carry.label };
                log(`接续导入：新版 ${rc.novelCount} 层小说（旧聊天里是 ${rc.oldNovelCount} 层），后面接上旧聊天玩出来的 ${rc.count} 楼${rc.strays ? `；旧聊天小说层中间的 ${rc.strays} 楼不是小说层，没带上` : ''}`);
                worldbook = await mergeWorldForResume(out);
            }
            const res = await ST.importAll({
                cardName: out.cardName,
                worldName: out.worldName,
                worldbook,
                resume,
                description: State.meta.description,
                scenario: State.meta.scenario,
                avatar: State.meta.avatar,
                avatarImage: State.meta.avatarImage && State.meta.avatarDirty !== false ? await (await fetch(State.meta.avatarImage)).blob() : null,
                chatArray,
                expectedTables: State.settings.tablesEnabled && State.tableTemplate ? out.tables : null,
                onStep: (s) => {
                    log(`导入：${s}`);
                    showResult('', `正在导入：${s}`);
                },
                onCard: (avatar) => {
                    State.meta.avatar = avatar;
                    saveProgress();
                },
                onWorld: (name) => {
                    State.meta.importedWorld = name;
                    // 世界书一存好就记下本书这次导出的每条的样子（只记小说这边的），下次接续导入时才分得清哪些条目是在酒馆里手改过的
                    State.meta.worldPrints = C.worldbookPrints(out.worldbook);
                    saveProgress();
                },
                onProgress: (i, n) => setStatus(`重建表格 ${i}/${n}`),
                onMode: logMemoryMode,
                shouldStop: () => State.stopped,
            });
            State.meta.avatar = res.avatar;
            if (res.avatarSet) State.meta.avatarDirty = false;
            (res.resume ? res.resume.notes : []).forEach((n) => log(`接续导入：${n}`));
            if (res.merge) logResumeMerge(res.merge);
            State.meta.lastImport = { at: Date.now(), layers: out.floors.length, tables: res.tableError ? 'error' : res.tables ? (res.tables.ok ? 'ok' : 'diff') : 'none' };
            saveProgress();
            log(`已导入：角色卡 ${res.avatar}，聊天 ${res.fileName}`);
            if (res.avatarSet) log('角色卡头像已换成选的那张');
            if (res.avatarError) {
                log(`⚠️ 角色卡头像没换成：${res.avatarError}。可以在酒馆里点角色卡头像手动换`);
                toast('头像没换成，其他都导入了', 'warning');
            }
            if (res.tableError) {
                log(`⚠️ 记忆表格没建成：${res.tableError}`);
                toast('导入完成，但记忆表格没建成', 'warning');
                showResult('warn', `⚠️ ${new Date().toLocaleTimeString()} 角色卡「${out.cardName}」、世界书「${out.worldName}」、${out.floors.length} 层楼层都已导入并打开，但记忆表格没建成：${res.tableError}。解决后点下面的「只在当前聊天重建表格」就行，不用重新导入。`);
                return;
            }
            if (res.tables) {
                if (res.tables.ok) log(`记忆表格核对通过：${res.tables.live.map((t) => `${t.name} ${t.data.length - 1} 行`).join('，')}`);
                else log(`⚠️ 记忆表格和预期不一致：${res.tables.diffs.map((d) => `${d.table}：${d.reason}`).join('；')}`);
            }
            toast('导入完成', 'success');
            const tableNote = res.tables ? (res.tables.ok ? '，记忆表格核对通过' : '，⚠️ 记忆表格和预期不一致（详情见日志）') : '';
            const resumeNote = resume ? `，后面接上了旧聊天玩出来的 ${resume.count} 楼${res.merge && res.merge.skipped.length + (res.merge.notApplied || []).length ? `（表格有 ${res.merge.skipped.length + (res.merge.notApplied || []).length} 处没对上，见日志）` : ''}` : '';
            showResult(res.tables && !res.tables.ok ? 'warn' : 'ok', `✅ ${new Date().toLocaleTimeString()} 导入完成：角色卡「${out.cardName}」、世界书「${out.worldName}」、${out.floors.length} 层楼层${resumeNote}${tableNote}。酒馆里已经打开这张卡的聊天`);
        } catch (e) {
            log(`导入失败：${e.message}`);
            toast(`导入失败：${e.message}`, 'error');
            showResult('danger', `❌ 导入失败：${e.message}`);
        } finally {
            State.importing = false;
            btn.disabled = false;
            btn.textContent = '一键导入酒馆';
            renderExportSum();
            renderAvatar();
            renderLastImport();
            setStatus('');
        }
    }

    /** 重建时用的是哪个记忆表格插件；另一个版本也开着时会临时关掉 */
    function logMemoryMode(m) {
        log(`重建表格用的是${m.label}${m.paused.length ? `；${m.paused.join('、')}也开着，重建期间临时关掉，结束后恢复` : ''}`);
    }

    /** 接续导入：读酒馆里现有的同名世界书，和新导出的合并；新版和酒馆里都改过的条目问一次用哪版 */
    async function mergeWorldForResume(out) {
        let live = {};
        try {
            const names = typeof ST.listWorldbookNames === 'function' ? await ST.listWorldbookNames() : null;
            if (!names || names.includes(out.worldName)) {
                const got = typeof ST.loadWorldbookEntriesStrict === 'function' ? await ST.loadWorldbookEntriesStrict(out.worldName) : await ST.loadWorldbookEntries(out.worldName);
                // 名单里有这本却没读到：当成空的合并会把整本盖掉，宁可不导入
                if (got === null && names) throw new Error('酒馆没返回内容');
                live = got || {};
            }
        } catch (e) {
            throw new Error(`读不到酒馆里的世界书「${out.worldName}」，为了不盖掉你玩的时候加的条目，先不导入：${e.message}`);
        }
        const categories = [...new Set(Object.values(out.worldbook.entries || {}).map((e) => String(e.comment || '').split(' - ')[0]).filter(Boolean))];
        const opts = { prints: State.meta.worldPrints, categories };
        let m = C.mergeResumeWorldbook(out.worldbook, live, opts);
        if (m.conflicts.length) {
            const list = m.conflicts.slice(0, 15).join('、') + (m.conflicts.length > 15 ? ` 等 ${m.conflicts.length} 条` : '');
            if (!ask(`这些世界书条目酒馆里的和小说这边的都改过（或者是你玩的时候加的、和小说新加的条目同名）：\n${list}\n\n点「确定」用小说这边的新版，点「取消」保留酒馆里你改的。`)) {
                m = C.mergeResumeWorldbook(out.worldbook, live, { ...opts, keepLive: new Set(m.conflicts) });
            }
        }
        if (m.unsure.length) {
            const list = m.unsure.slice(0, 15).join('、') + (m.unsure.length > 15 ? ` 等 ${m.unsure.length} 条` : '');
            if (!ask(`酒馆的世界书里有这些条目，小说这边现在没有：\n${list}\n\n这是第一次接续导入，分不清它们是这本小说以前导出、后来在小说里删掉的，还是你玩的时候按同样格式加的。\n点「确定」去掉它们，点「取消」全部保留。`)) {
                m = C.mergeResumeWorldbook(out.worldbook, live, { ...opts, keepUnsure: true, keepLive: new Set(m.conflicts.filter((n) => m.keptEdited.includes(n))) });
            }
        }
        const prints = State.meta.worldPrints && Object.keys(State.meta.worldPrints).length;
        log(`接续导入的世界书：${Object.keys(m.worldbook.entries).length} 条${m.kept.length ? `；保留酒馆里多出来的 ${m.kept.length} 条（${m.kept.slice(0, 10).join('、')}${m.kept.length > 10 ? ' 等' : ''}）` : ''}${m.keptEdited.length ? `；${m.keptEdited.length} 条用酒馆里你改过的` : ''}${m.dropped.length ? `；小说这边已经没有的 ${m.dropped.length} 条去掉了（${m.dropped.slice(0, 10).join('、')}${m.dropped.length > 10 ? ' 等' : ''}）` : ''}${prints ? '' : '。这是第一次接续：以前没记下导出时的样子，分不出哪些条目在酒馆里手改过，同名条目一律用小说这边的新版'}`);
        return m.worldbook;
    }

    function logResumeMerge(m) {
        const st = m.stats || {};
        log(`玩出来的楼层逐层接上了表格：重放 ${st.floors || 0} 层，执行 ${st.commands || 0} 条填表指令${st.remapped ? `，${st.remapped} 条按内容改了行号` : ''}${m.patched ? `，补上 ${m.patched} 处不是填表指令做的改动（分步填表、大总结、手动改的）` : ''}`);
        const notApplied = m.notApplied || [];
        const notOn = m.notOn || [];
        const lost = m.lost || [];
        if (lost.length) {
            log(`${lost.length} 处旧聊天表格里的变化，在新表格里认不出对应哪一行，请看一眼表格对不对（填表指令本身没有跳过）：`);
            lost.slice(0, 30).forEach((t) => log(`　${t}`));
            if (lost.length > 30) log(`　…另外 ${lost.length - 30} 处`);
        }
        if (notApplied.length) {
            log(`⚠️ ${notApplied.length} 处旧聊天里不是填表指令做的改动要补，但新表格里没找到位置，没补上：`);
            notApplied.slice(0, 30).forEach((t) => log(`　${t}`));
        }
        if (notOn.length) {
            log(`${notOn.length} 处旧聊天表格里的变化默认没补（这层 AI 的填表指令在新表格上做出来的结果和旧聊天不同，以重放结果为准）：`);
            notOn.slice(0, 30).forEach((t) => log(`　${t}`));
        }
        if (m.skipped.length) {
            log(`⚠️ ${m.skipped.length} 条填表指令在新表格里找不到对应的行，跳过了：`);
            m.skipped.slice(0, 50).forEach((t) => log(`　${t}`));
            if (m.skipped.length > 50) log(`　…另外 ${m.skipped.length - 50} 条`);
        }
        if (m.skipped.length || notApplied.length) toast(`表格接上了，有 ${m.skipped.length + notApplied.length} 处没对上（见日志）`, 'warning');
    }

    async function rebuildOnly() {
        if (!tavernFree('重建表格')) return;
        try {
            const out = buildOutputs();
            if (typeof ST.resumePending === 'function' && ST.resumePending()) {
                log('当前聊天是接续导入的：先重建小说层的表格，再把玩出来的楼层逐层接上...');
                const r = await ST.rebuildResumeTables(out.tables, { onProgress: (i, n) => setStatus(`重建表格 ${i}/${n}`), onMode: logMemoryMode });
                log(r.tables.ok ? '小说部分的记忆表格核对通过' : `⚠️ 小说部分不一致：${r.tables.diffs.map((d) => `${d.table}：${d.reason}`).join('；')}`);
                logResumeMerge(r.merge);
                return;
            }
            const info = typeof ST.resumeInfo === 'function' ? ST.resumeInfo() : null;
            if (info && ((typeof ST.resumeDone === 'function' && ST.resumeDone()) || info.mode === 'v2')) {
                log('当前聊天是接续导入的，玩出来的楼层的表格已经交给记忆表格 v2 处理过了：再从头重建会把它们按原来的行号重跑一遍，补上的改动和改过的行号都会丢，所以没重建。要重来，请回到小说重新接续导入（选原来那个旧聊天）');
                toast('这个聊天是接续导入的，没重建（原因见日志）', 'warning');
                return;
            }
            if (info && info.mode === 'none') {
                log('当前聊天是接续导入的，导入时没建表格，玩出来的楼层还是旧聊天的表格：直接重建会把它们按原来的行号重跑、盖掉旧表格，所以没重建。要表格，请打开表格设置后回到小说重新接续导入（选原来那个旧聊天）');
                toast('这个聊天是接续导入的，没重建（原因见日志）', 'warning');
                return;
            }
            if (info && info.mode === 'replay') {
                if (!ask('当前聊天是接续导入的（表格是从头重放的）：会先重建小说层并核对，再按原来的行号重放玩出来的楼层的填表指令，行号可能错位、分步填表的改动会丢。继续吗？')) return;
                log('先重建小说层的表格，再从头重放玩出来的楼层...');
                const r = await ST.rebuildReplayTables(out.tables, info.mergedStart, { onProgress: (i, n) => setStatus(`重建表格 ${i}/${n}`), onMode: logMemoryMode });
                log(r.ok ? '小说部分的记忆表格核对通过' : `⚠️ 小说部分不一致：${r.diffs.map((d) => `${d.table}：${d.reason}`).join('；')}`);
                return;
            }
            log('开始在当前聊天重建表格...');
            const r = await ST.rebuildTables({ expected: out.tables, onProgress: (i, n) => setStatus(`重建表格 ${i}/${n}`), onMode: logMemoryMode });
            log(r.ok ? '记忆表格核对通过' : `⚠️ 不一致：${r.diffs.map((d) => `${d.table}：${d.reason}`).join('；')}`);
        } catch (e) {
            log(`重建失败：${e.message}`);
        } finally {
            hub.unlockTavern(ctx.id);
            setStatus('');
        }
    }

    async function writePersona() {
        if (!tavernFree('写入人设')) return;
        try {
            const out = buildOutputs();
            if (!out.persona.description) return toast('世界书里还没有主角条目', 'warning');
            if (!confirm('会覆盖当前用户人设的描述，确定吗？')) return;
            await ST.writePersonaDescription(out.persona.description);
            log('已写入当前用户人设');
        } catch (e) {
            toast(e.message, 'error');
        } finally {
            hub.unlockTavern(ctx.id);
        }
    }

    function exportFile(kind) {
        let out;
        try {
            readMetaInputs();
            out = buildOutputs();
        } catch (e) {
            return toast(e.message, 'warning');
        }
        const n = out.cardName;
        if ((kind === 'chat' || kind === 'world') && $('nim-carry-resume')?.checked) log('注意：下载的是普通版本，不带旧聊天里玩出来的楼层，世界书也没和酒馆里的合并；接续导入只能用「一键导入酒馆」');
        if (kind === 'chat' && out.nameNote) log(out.nameNote);
        if (kind === 'chat' && out.sumNote) log(out.sumNote);
        if (kind === 'chat') saveExport(attachImages(out.chat, n, false).then((chat) => C.chatToJsonl(applyCarry(chat, false))), `${n}.jsonl`, 'application/jsonl');
        else if (kind === 'world') saveExport(JSON.stringify(out.worldbook, null, 2), `${out.worldName}.json`);
        else if (kind === 'card')
            saveExport(
                JSON.stringify(
                    C.buildCharacterCard({ name: n, description: State.meta.description, scenario: State.meta.scenario, worldName: out.worldName, worldbook: out.worldbook }),
                    null,
                    2,
                ),
                `${n}.card.json`,
            );
        else if (kind === 'persona') saveExport(out.persona.description, `${n}-用户人设.txt`, 'text/plain');
        else if (kind === 'tables') saveExport(JSON.stringify(out.tables, null, 2), `${n}-表格.json`);
        else if (kind === 'glossary') saveExport(JSON.stringify(State.engine.finalState().glossary || [], null, 2), `${n}-术语表.json`);
        else if (kind === 'txt') {
            const txt = out.floors
                .map((f) => `${f.heading || f.title}\n\n${f.body.replace(C.IMAGE_MARKER_RE, '[插图$1]')}`)
                .join('\n\n');
            saveExport(txt, `${n}-改写.txt`, 'text/plain');
        }
    }

    function exportConfig() {
        collectFields();
        const s = { ...State.settings };
        // 密钥不进文件：配置文件常常要发给别人
        delete s.apiKey;
        delete s.mapScanKey;
        // 配置不分小说，放进主文件夹下的「配置」文件夹
        saveExport(JSON.stringify(s, null, 2), '小说导入改写-配置.json', 'application/json', '配置');
    }

    async function importConfig(file) {
        try {
            const j = JSON.parse(await readFileText(file));
            // 选错文件（世界书、预设、任务进度都是 .json）不能照单全收：那样等于把所有设置恢复成默认
            const d = defaultSettings();
            const kind = (v) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
            const picked = {};
            let known = 0;
            if (j && typeof j === 'object' && !Array.isArray(j)) {
                for (const k of Object.keys(j)) {
                    if (!(k in d)) {
                        // 老版本的消息链、已经做过的一次性转换的记号照旧收下，其余不认识的不要
                        if (k === 'messageChain' || k === 'speakerRuleDropped') picked[k] = j[k];
                        continue;
                    }
                    // 类型对不上的（比如该是列表的给了一段字）不要，用现在的
                    if (d[k] !== null && d[k] !== undefined && kind(j[k]) !== kind(d[k])) continue;
                    picked[k] = j[k];
                    known += 1;
                }
            }
            if (known < 5) throw new Error('这不是「导出配置」存下来的文件（世界书、预设、任务进度要到各自的地方导入）');
            if (!ask('导入配置会把现在的设置（改写要求、预设、世界书分类、接口地址和模型等）换成文件里的，文件里没有的项保持现在的。确定吗？')) return;
            // 密钥：文件里没带（导出时特意去掉的）就留着现在的
            for (const k of ['apiKey', 'mapScanKey']) if (!picked[k]) delete picked[k];
            // 主角原名这几项说的是某一本书：这本书已经填了的不动，免得拿别的书的主角名来换这本的正文
            for (const k of NEW_BOOK_RESET) if (JSON.stringify(State.settings[k]) !== JSON.stringify(d[k])) delete picked[k];
            const base = { ...State.settings };
            // 老版本导出的配置：消息链要转成预设、旧默认改写要求里的那两行要删，这两步按文件里的内容重新做
            if (picked.messageChain && !picked.preset) delete base.preset;
            if (typeof picked.rewritePrompt === 'string' && !picked.speakerRuleDropped) delete base.speakerRuleDropped;
            State.settings = withDefaults({ ...base, ...picked });
            saveSettings();
            fillFields();
            renderModelPickers();
            renderPreset();
            renderCategories();
            fillMapFields();
            toast('配置已导入', 'success');
        } catch (e) {
            toast(`配置导入失败：${e.message}`, 'error');
        }
    }

    async function exportTask() {
        const dir = await hasExportTarget();
        const name = dir ? `${baseName()}-任务-${stamp()}.json` : `${baseName()}-任务.json`;
        await saveExport(Promise.resolve().then(() => JSON.stringify(snapshot())), name);
    }

    async function importTask(file) {
        // 这本已经有小说了：导入的进度放进一本新书里，不盖掉这本
        if (State.text || State.engine) return hub.addBook(file);
        if (runningBlock('导入任务进度')) return;
        try {
            const snap = JSON.parse(await readFileText(file));
            if (!snap || typeof snap !== 'object' || (!snap.text && !snap.engine)) throw new Error('这不是导出的任务进度文件');
            if (runningBlock('导入任务进度')) return;
            restoreSnapshot(snap);
            State.selected = State.engine && State.engine.reviewing !== null ? State.engine.reviewing : null;
            fillFields(); // 进度文件里带着这本书自己的设置
            renderPreset();
            renderCategories();
            fillMapFields();
            renderExport();
            saveProgress();
            renderAll();
            toast('任务已恢复', 'success');
        } catch (e) {
            toast(`任务导入失败：${e.message}`, 'error');
        }
    }


    // ============================================
    // 插图（EPUB）
    // ============================================

    const UPLOAD_FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];

    /** 和柏宝绘、聊天记录导出插件同一个哈希：extra.bbiImage 按它找图 */
    function bbiPromptHash(text) {
        let h1 = 0xdeadbeef;
        let h2 = 0x41c6ce57;
        for (let i = 0; i < text.length; i++) {
            const ch = text.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
    }

    /** 酒馆收不了的格式（主要是 SVG）先画成 PNG */
    async function toUploadable(img) {
        const ext = (img.mime.split('/')[1] || '').replace('svg+xml', 'svg');
        if (UPLOAD_FORMATS.includes(ext)) return { data: img.data, format: ext === 'jpeg' ? 'jpg' : ext };
        const el = new Image();
        el.src = `data:${img.mime};base64,${img.data}`;
        await el.decode();
        const cv = document.createElement('canvas');
        cv.width = el.naturalWidth || 1000;
        cv.height = el.naturalHeight || 1400;
        cv.getContext('2d').drawImage(el, 0, 0, cv.width, cv.height);
        return { data: cv.toDataURL('image/png').split(',')[1], format: 'png' };
    }

    /**
     * 把楼层里的〔插图N〕换成插图。upload 为 true 时先把用到的图传到酒馆（user/images/角色卡名/）。
     * 柏宝绘格式：正文写 <bbi_image>插图N</bbi_image>，路径记在 extra.bbiImage["0"][哈希] 里，
     * 聊天记录导出插件按同样的规则找到图片打进 EPUB。
     */
    async function attachImages(chat, cardName, upload) {
        const mode = State.settings.imageMode || 'bbi';
        const re = () => new RegExp(C.IMAGE_MARKER_RE.source, 'g');
        const used = new Set();
        for (const m of chat.slice(1)) for (const x of m.mes.matchAll(re())) used.add(Number(x[1]));
        if (!used.size) return chat;
        if (!State.imagePaths || State.imagePaths.card !== cardName) State.imagePaths = { card: cardName, map: {} };
        const paths = State.imagePaths.map;
        const byId = new Map((State.images || []).map((im) => [im.id, im]));
        if (upload && mode !== 'off') {
            const todo = [...used].filter((id) => !paths[id] && byId.has(id));
            let k = 0;
            for (const id of todo) {
                setStatus(`上传插图 ${++k}/${todo.length}`);
                try {
                    const u = await toUploadable(byId.get(id));
                    paths[id] = await ST.uploadImage(cardName, `${baseName()}-插图${id}`, u.data, u.format);
                } catch (e) {
                    log(`插图 ${id} 上传失败：${e.message}`);
                }
            }
            if (todo.length) log(`已上传插图 ${Object.keys(paths).length} 张`);
            saveProgress();
        }
        return chat.map((m, i) => {
            if (i === 0 || !re().test(m.mes)) return m;
            let seq = 0;
            const bucket = {};
            const mes = m.mes
                .replace(new RegExp(`\\n?${C.IMAGE_MARKER_RE.source}\\n?`, 'g'), (all, id) => {
                    const path = paths[id];
                    if (mode === 'off' || !path) return '\n';
                    if (mode === 'img') return `\n<img src="${path}" alt="插图${id}">\n`;
                    const tag = `<bbi_image>插图${id}</bbi_image>`;
                    const h = bbiPromptHash(tag);
                    (bucket[h] = bucket[h] || []).push({ path, slotSeq: seq++, status: 'success', createdAt: Date.now() });
                    return `\n${tag}\n`;
                })
                .replace(/\n{3,}/g, '\n\n');
            const extra = { ...(m.extra || {}) };
            if (Object.keys(bucket).length) extra.bbiImage = { 0: bucket };
            return { ...m, mes, swipes: [mes], extra };
        });
    }

    // ============================================
    // 从旧聊天搬柏宝绘插图
    // ============================================

    // manual：手动选的插图位置 {key: 放在哪段后面的原文}，换了旧聊天就清掉
    const Carry = { source: null, label: '', listed: false, manual: {}, pickKey: '', from: null };

    function carryInfo(text) {
        const el = $('nim-carry-info');
        if (el) el.textContent = text;
        const b = $('nim-carry-badge');
        if (b) b.textContent = Carry.source ? `开着：已选 ${Carry.label}` : '没开。改了剧情重新导入时用';
    }

    function fillCarryChars() {
        const sel = $('nim-carry-char');
        if (!sel) return;
        let chars = [];
        try {
            chars = ST.listCharacters();
        } catch (e) {
            /* 不在酒馆里 */
        }
        const cur = sel.value || State.meta.avatar || '';
        sel.innerHTML = `<option value="">选一张角色卡</option>` + chars.map((c) => `<option value="${esc(c.avatar)}">${esc(c.name)}</option>`).join('');
        if (chars.some((c) => c.avatar === cur)) sel.value = cur;
        Carry.listed = true;
        fillCarryChats();
    }

    async function fillCarryChats() {
        const sel = $('nim-carry-chat');
        const avatar = $('nim-carry-char')?.value;
        if (!sel) return;
        if (!avatar) {
            sel.innerHTML = '<option value="">先选角色卡</option>';
            return;
        }
        sel.innerHTML = '<option value="">读取中…</option>';
        try {
            const list = await ST.listChats(avatar);
            sel.innerHTML = list.length ? list.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}${c.count ? `（${c.count} 楼）` : ''}</option>`).join('') : '<option value="">这张卡没有聊天</option>';
        } catch (e) {
            sel.innerHTML = '<option value="">读取失败</option>';
            carryInfo(e.message);
        }
    }

    /** 用当前处理结果试搬一次，告诉用户能搬多少 */
    function previewCarry() {
        if (!Carry.source) return;
        try {
            const out = buildOutputs();
            const r = C.carryBbiImages(out.chat, Carry.source, { changed: $('nim-carry-changed')?.checked !== false, manual: Carry.manual, resume: !!$('nim-carry-resume')?.checked });
            const st = r.stats;
            const cardNote = st.cardAvatars || st.cardNotes ? `记忆表格 v2 资料卡的 ${st.cardAvatars} 个人物头像${st.cardNotes ? `、${st.cardNotes} 项置顶/标签/备注` : ''}也会搬过去。` : '';
            carryInfo((st.tags ? `能搬 ${st.layers} 层、${st.images} 张图（${st.tags} 个插图位）：${st.exact} 个原样放回，${st.approx} 个按大概位置放${st.manual ? `（${st.manual} 个是你手动选的）` : ''}${st.dropped ? `，${st.dropped} 个对不上不搬` : ''}。导入或下载聊天时自动带上。` : `「${Carry.label}」里没找到能对上的柏宝绘插图。`) + cardNote);
            Carry.lastStats = st;
            const sp = C.splitResumeChat(Carry.source);
            if ($('nim-carry-resume')?.checked) carryInfo(`${$('nim-carry-info').textContent} 接续导入：${sp.ok ? `旧聊天里认出 ${sp.novelCount} 层小说，后面玩出来的 ${sp.played.length} 楼会接在新版 ${out.floors.length} 层后面${sp.strays ? `；夹在小说层中间的 ${sp.strays} 楼（不是小说层）会丢掉` : ''}。` : sp.reason}`);
            const vb = $('nim-carry-view');
            if (vb) {
                vb.hidden = !(st.approx || st.dropped);
                vb.textContent = `看/改按大概位置放的 ${st.approx} 个${st.dropped ? `、没搬的 ${st.dropped} 个` : ''}`;
            }
        } catch (e) {
            carryInfo(`已读取「${Carry.label}」，处理结果还没好，导入时再搬：${e.message}`);
        }
    }

    /** 按大概位置放的插图：原来夹在哪两段之间，现在放在哪两段之间；点「改位置」自己选放在哪段后面 */
    function openCarryView() {
        const st = Carry.lastStats;
        if (!st || !(st.approxList.length || st.droppedList.length)) return toast('没有按大概位置放的插图', 'info');
        const cut = (t, n = 60) => esc(String(t || '').length > n ? `${String(t).slice(0, n)}…` : String(t || ''));
        const where = (x) => `${x.layer !== null ? `第 ${x.layer + 1} 层` : `第 ${x.floor + 1} 楼`}${x.images > 1 ? ` · ${x.images} 张` : ''}`;
        const between = (a, b) => `<div class="nim-carry-q">${a ? `「${cut(a)}」` : '（这层开头）'}</div><div class="nim-carry-pin">🖼 插图</div><div class="nim-carry-q">${b ? `「${cut(b)}」` : '（这层结尾）'}</div>`;
        // 选行列表：每段一行，点哪段插图就放在哪段后面；当前位置高亮，没放的按原来的比例找差不多的那段
        const picker = (x) => {
            const near = x.pos !== undefined ? x.pos : Math.min(x.choices.length - 1, Math.max(-1, Math.round((x.percent / 100) * x.choices.length) - 1));
            const row = (i, text) => `<button type="button" class="nim-carry-line${i === x.pos ? ' cur' : ''}${i === near ? ' near' : ''}" data-carry-put="${i}">${i === x.pos ? '<span class="nim-carry-pin">🖼 现在在这段后面</span>' : ''}${text}</button>`;
            return `<div class="nim-carry-pick" data-carry-near="${near}">
                <div class="nim-muted">点一段，插图就放在那段后面。原来夹在「${cut(x.oldBefore, 30) || '这层开头'}」和「${cut(x.oldAfter, 30) || '这层结尾'}」之间。</div>
                <div class="nim-row nim-mt">${x.manual ? '<button type="button" class="nim-btn sm ghost" data-carry-auto>恢复按大概位置</button>' : ''}<button type="button" class="nim-btn sm ghost" data-carry-pick="">收起</button></div>
                <div class="nim-carry-lines">${row(-1, '<span class="nim-muted">（放到这层开头）</span>')}${x.choices.map((t, i) => row(i, cut(t, 80))).join('')}</div>
            </div>`;
        };
        const item = (x, body) => {
            const open = Carry.pickKey === x.key;
            const btn = x.choices && x.choices.length ? `<button type="button" class="nim-btn sm ghost" data-carry-pick="${open ? '' : esc(x.key)}">${open ? '收起' : '改位置'}</button>` : '';
            return `<div class="nim-carry-item" data-carry-key="${esc(x.key)}"><div class="nim-row"><div class="nim-sub" style="flex:1">${where(x)} · 原来在这层约 ${x.percent}% 处${x.manual ? ' · <b>手动选的</b>' : ''}</div>${btn}</div>${body}${open ? picker(x) : ''}</div>`;
        };
        const rows = st.approxList.map((x) => item(x, `<div class="nim-carry-cols"><div><div class="nim-muted">原来</div>${between(x.oldBefore, x.oldAfter)}</div><div><div class="nim-muted">现在</div>${between(x.newBefore, x.newAfter)}</div></div>`)).join('');
        const dropped = st.droppedList.length
            ? `<div class="nim-sub nim-mt">没搬的 ${st.droppedList.length} 个（没勾「改过的段落也按大概位置搬」，也可以点「改位置」手动放）</div>` + st.droppedList.map((x) => item(x, between(x.oldBefore, x.oldAfter))).join('')
            : '';
        const body = $('nim-wbt-body');
        const keep = body ? [body.scrollTop, body.parentElement && body.parentElement.scrollTop] : null;
        openWbt('按大概位置放的柏宝绘插图', `<div class="nim-muted">这些插图原来前后的段落改过了，找不到原位置，按它在这层里的大概比例放。左边是原来夹在哪两段之间，右边是现在放的位置。放错了点「改位置」自己选放在哪段后面（会自动跳到原来差不多的位置）；也可以导入后在酒馆里用柏宝绘挪，或者取消勾选「改过的段落也按大概位置搬」不搬这些。</div>${rows}${dropped}`);
        if (keep && body) {
            body.scrollTop = keep[0];
            if (body.parentElement && keep[1] != null) body.parentElement.scrollTop = keep[1];
        }
        const pick = body && body.querySelector('.nim-carry-pick');
        if (pick && Carry.scrollPick) {
            Carry.scrollPick = false;
            const list = pick.querySelector('.nim-carry-lines');
            const near = list && list.querySelector('.nim-carry-line.near');
            if (near) list.scrollTop = Math.max(0, near.offsetTop - list.offsetTop - list.clientHeight / 2 + near.offsetHeight / 2);
            pick.closest('.nim-carry-item')?.scrollIntoView({ block: 'nearest' });
        }
    }

    /** 弹窗里「改位置」「点一段放这里」「恢复按大概位置」 */
    function onCarryViewClick(t) {
        const toggle = t.closest('[data-carry-pick]');
        if (toggle) {
            Carry.pickKey = toggle.dataset.carryPick;
            Carry.scrollPick = !!Carry.pickKey;
            openCarryView();
            return true;
        }
        const put = t.closest('[data-carry-put]');
        const auto = t.closest('[data-carry-auto]');
        if (!put && !auto) return false;
        const key = t.closest('[data-carry-key]')?.dataset.carryKey;
        const x = Carry.lastStats && [...Carry.lastStats.approxList, ...Carry.lastStats.droppedList].find((v) => v.key === key);
        if (!x) return true;
        if (auto) delete Carry.manual[key];
        else {
            const i = Number(put.dataset.carryPut);
            Carry.manual[key] = i < 0 ? '' : x.choices[i];
        }
        Carry.pickKey = '';
        previewCarry();
        openCarryView();
        toast(auto ? '恢复按大概位置放' : '插图位置改好了，导入或下载聊天时按这个放', 'success');
        return true;
    }

    async function loadCarry() {
        const avatar = $('nim-carry-char')?.value;
        const name = $('nim-carry-chat')?.value;
        if (!avatar || !name) return toast('先选旧角色卡和聊天', 'warning');
        const ch = ST.listCharacters().find((c) => c.avatar === avatar);
        carryInfo('读取中…');
        try {
            Carry.source = await ST.getChat(avatar, ch ? ch.name : '', name);
            Carry.from = { avatar, charName: ch ? ch.name : '', name };
            Carry.manual = {};
            Carry.pickKey = '';
            Carry.label = name;
            previewCarry();
        } catch (e) {
            Carry.source = null;
            Carry.from = null;
            carryInfo(`读取失败：${e.message}`);
        }
    }

    async function loadCarryFile(file) {
        try {
            const arr = C.parseChatJsonl(await readFileText(file));
            if (!arr.length) throw new Error('文件里没有聊天');
            Carry.source = arr;
            Carry.from = null;
            Carry.manual = {};
            Carry.pickKey = '';
            Carry.label = file.name;
            previewCarry();
        } catch (e) {
            carryInfo(`读取失败：${e.message}`);
        }
    }

    /** @param {boolean} resume 后面会不会把玩出来的楼层接上（下载的聊天不接，所以是 false） */
    function applyCarry(chat, resume) {
        if (!Carry.source) return chat;
        const r = C.carryBbiImages(chat, Carry.source, { changed: $('nim-carry-changed')?.checked !== false, manual: Carry.manual, resume: !!resume });
        const st = r.stats;
        if (st.charBase || st.charOps) log(`从「${Carry.label}」搬了柏宝绘的本聊天角色：${st.charBase ? '手动角色库' : ''}${st.charBase && st.charOps ? '，' : ''}${st.charOps ? `${st.charFloors} 层楼里的 ${st.charOps} 条建档/外貌变化` : ''}`);
        if (st.cardAvatars || st.cardNotes) log(`从「${Carry.label}」搬了记忆表格 v2 资料卡的 ${st.cardAvatars} 个人物头像${st.cardNotes ? `、${st.cardNotes} 项置顶/标签/备注` : ''}（按人物名对应，改了名的要重新选）`);
        log(st.tags ? `从「${Carry.label}」搬了 ${st.layers} 层、${st.images} 张柏宝绘插图：${st.exact} 个原样放回，${st.approx} 个按大概位置放${st.manual ? `（${st.manual} 个是你手动选的）` : ''}${st.dropped ? `，${st.dropped} 个对不上没搬` : ''}` : `「${Carry.label}」里没有能对上的柏宝绘插图`);
        return r.chat;
    }

    /** 先用酒馆自带的 JSZip（不用联网），没有再走 CDN */
    async function loadJSZip() {
        if (window.JSZip) return window.JSZip;
        try {
            await import('/lib/jszip.min.js');
            if (window.JSZip) return window.JSZip;
        } catch (e) {
            /* 老版本酒馆没有，走 CDN */
        }
        await new Promise((resolve, reject) => {
            const sc = document.createElement('script');
            sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
            sc.onload = resolve;
            sc.onerror = () => reject(new Error('JSZip 加载失败'));
            document.head.appendChild(sc);
        });
        return window.JSZip;
    }

    function resolvePath(base, href) {
        const parts = (base + decodeURIComponent(href.split('#')[0])).split('/');
        const out = [];
        for (const p of parts) {
            if (p === '..') out.pop();
            else if (p !== '.' && p !== '') out.push(p);
        }
        return out.join('/');
    }

    /** 读 EPUB：按书脊顺序取正文，插图在原位置留〔插图N〕，图片数据另存 */
    async function parseEpubWithImages(buf) {
        const JSZip = await loadJSZip();
        const zip = await JSZip.loadAsync(buf);
        const xml = (t) => new DOMParser().parseFromString(t, 'application/xml');
        const container = zip.file('META-INF/container.xml');
        if (!container) throw new Error('不是有效的 EPUB');
        const opfPath = xml(await container.async('string')).querySelector('rootfile')?.getAttribute('full-path');
        const opfFile = opfPath && zip.file(opfPath);
        if (!opfFile) throw new Error('不是有效的 EPUB');
        const opf = xml(await opfFile.async('string'));
        const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
        const manifest = {};
        opf.querySelectorAll('manifest > item, manifest item').forEach((it) => {
            manifest[it.getAttribute('id')] = { href: it.getAttribute('href'), type: it.getAttribute('media-type') || '' };
        });
        const title = (opf.querySelector('metadata title') || opf.getElementsByTagName('dc:title')[0])?.textContent?.trim() || '';
        const images = [];
        const seen = new Map(); // zip 路径 -> id，同一张图多次出现只存一份
        const texts = [];
        const toc = await readEpubToc(zip, opf, base, manifest, xml);
        let tocAdded = 0;
        for (const ref of opf.querySelectorAll('spine itemref')) {
            const item = manifest[ref.getAttribute('idref')];
            if (!item || !/html/.test(item.type)) continue;
            const path = resolvePath(base, item.href);
            const file = zip.file(path);
            if (!file) continue;
            const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
            const doc = new DOMParser().parseFromString(await file.async('string'), 'text/html');
            if (!doc.body) continue;
            doc.querySelectorAll('script, style').forEach((el) => el.remove());
            for (const el of [...doc.body.querySelectorAll('img, image')]) {
                const src = el.getAttribute('src') || el.getAttribute('href') || el.getAttribute('xlink:href') || '';
                const zp = src && !/^(data|https?):/i.test(src) ? resolvePath(dir, src) : '';
                const zf = zp && zip.file(zp);
                let marker = '';
                if (zf) {
                    let id = seen.get(zp);
                    if (!id) {
                        id = images.length + 1;
                        const ext = (zp.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || 'png';
                        const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp' }[ext] || 'image/png';
                        images.push({ id, name: zp.split('/').pop(), mime, data: await zf.async('base64') });
                        seen.set(zp, id);
                    }
                    marker = `\n〔插图${id}〕\n`;
                }
                // <svg><image/></svg> 整个换掉
                const host = el.tagName.toLowerCase() === 'image' && el.closest('svg') ? el.closest('svg') : el;
                host.replaceWith(doc.createTextNode(marker));
            }
            tocAdded += insertTocTitles(doc, toc.get(path));
            doc.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
            doc.querySelectorAll('p, div, h1, h2, h3, h4, h5, h6, li, tr, blockquote, section, article').forEach((el) => el.append('\n'));
            const text = (doc.body.textContent || '')
                .replace(/[ \t]+/g, ' ')
                .replace(/ ?\n ?/g, '\n')
                .replace(/\n{2,}/g, '\n')
                .trim();
            if (text) texts.push(text);
        }
        return { title, text: texts.join('\n'), images, tocAdded };
    }

    /** 读 EPUB 目录（EPUB3 的 nav 或 EPUB2 的 toc.ncx）：zip 路径 -> [{ frag, title }] */
    async function readEpubToc(zip, opf, base, manifest, xml) {
        const map = new Map();
        const add = (dir, href, label) => {
            const title = String(label || '').replace(/\s+/g, ' ').trim();
            if (!href || !title || /^(data|https?|mailto):/i.test(href)) return;
            const path = resolvePath(dir, href);
            const frag = href.includes('#') ? decodeURIComponent(href.slice(href.indexOf('#') + 1)) : '';
            if (!map.has(path)) map.set(path, []);
            const arr = map.get(path);
            if (!arr.some((e) => e.frag === frag && e.title === title)) arr.push({ frag, title });
        };
        const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
        try {
            const navItem = [...opf.querySelectorAll('manifest item')].find((it) => /(^|\s)nav(\s|$)/.test(it.getAttribute('properties') || ''));
            if (navItem) {
                const p = resolvePath(base, navItem.getAttribute('href'));
                const f = zip.file(p);
                if (f) {
                    const doc = new DOMParser().parseFromString(await f.async('string'), 'text/html');
                    const navs = [...doc.querySelectorAll('nav')];
                    const tocNav = navs.find((n) => /toc/.test(n.getAttribute('epub:type') || n.getAttribute('type') || '')) || navs[0];
                    if (tocNav) tocNav.querySelectorAll('a[href]').forEach((a) => add(dirOf(p), a.getAttribute('href'), a.textContent));
                }
            }
            if (!map.size) {
                const tocId = opf.querySelector('spine')?.getAttribute('toc');
                const ncx = (tocId && manifest[tocId]) || Object.values(manifest).find((m) => /dtbncx/.test(m.type));
                const p = ncx && resolvePath(base, ncx.href);
                const f = p && zip.file(p);
                if (f) {
                    const doc = xml(await f.async('string'));
                    [...doc.getElementsByTagName('navPoint')].forEach((np) => {
                        const label = [...np.children].find((c) => c.localName === 'navLabel');
                        const content = [...np.children].find((c) => c.localName === 'content');
                        add(dirOf(p), content && content.getAttribute('src'), label && label.textContent);
                    });
                }
            }
        } catch (e) {
            console.warn('[NovelImporter] 读 EPUB 目录失败', e);
        }
        return map;
    }

    /** 正文里没有目录标题时，把标题插到章节开头（或目录指向的锚点前），返回插了几个 */
    function insertTocTitles(doc, entries) {
        if (!entries || !entries.length || !doc.body) return 0;
        const norm = (t) => String(t || '').replace(/[\s\u3000]+/g, '');
        let n = 0;
        for (const { frag, title } of entries) {
            const key = norm(title);
            if (!key) continue;
            let at = frag ? doc.getElementById(frag) : null;
            if (frag && !at) continue;
            // 锚点本身或其后面一小段里已经有这个标题就不插
            const head = at ? norm(at.textContent).slice(0, key.length + 40) : norm(doc.body.textContent).slice(0, key.length + 200);
            if (head.includes(key)) continue;
            const p = doc.createElement('p');
            p.textContent = title;
            if (at && at !== doc.body) at.parentNode.insertBefore(p, at);
            else doc.body.insertBefore(p, doc.body.firstChild);
            n += 1;
        }
        return n;
    }

    // ============================================
    // 文件导入
    // ============================================

    /** 读一个 TXT / EPUB；多卷合并的（file.volumes）按顺序逐卷读完接成一本，插图编号顺延 */
    async function readNovelSource(file) {
        const readOne = async (f) => {
            if (/\.epub$/i.test(f.name)) {
                const r = await parseEpubWithImages(await f.arrayBuffer());
                return { text: r.text, images: r.images || [], tocAdded: r.tocAdded || 0 };
            }
            return { text: await decodeTxt(f), images: [], tocAdded: 0 };
        };
        if (!file.volumes) {
            if (/\.epub$/i.test(file.name)) setStatus('正在读取 EPUB...');
            return readOne(file);
        }
        const parts = [];
        for (let i = 0; i < file.volumes.length; i++) {
            const f = file.volumes[i];
            setStatus(`正在读取第 ${i + 1}/${file.volumes.length} 卷：${f.name}`);
            try {
                parts.push(await readOne(f));
            } catch (e) {
                throw new Error(`${f.name}：${e.message}`);
            }
        }
        const merged = C.mergeVolumeTexts(parts);
        return { ...merged, tocAdded: parts.reduce((a, p) => a + p.tocAdded, 0), volumes: file.volumes.map((f, i) => ({ name: f.name, chars: String(parts[i].text || '').length })) };
    }

    async function onNovelFile(file) {
        // 这本已经处理过：不再清空它，新选的小说放进一本新书里，两本各管各的
        // （正在跑或排队的也一样：以前要先停下才能换，现在直接另开一本）
        const had = State.engine ? State.engine.results.filter((r) => r && r.status === 'done').length : 0;
        if (had || isBusy()) return hub.addBook(file);
        // 选成了导出的任务进度（文件名可能被手机改得不以 .json 结尾）：按任务进度导入，别当正文读
        if (await isTaskFile(file)) return importTask(file);
        let text;
        let images = [];
        let vols = null;
        try {
            const r = await readNovelSource(file);
            text = r.text;
            images = r.images;
            vols = r.volumes || null;
            if (r.tocAdded) toast(`EPUB 正文里没有章节标题，已按目录补上 ${r.tocAdded} 个`, 'info');
        } catch (e) {
            setStatus('');
            return toast(`读取失败：${e.message}`, 'error');
        }
        setStatus('');
        if (runningBlock('换小说')) return;
        // 读成功了才换掉上一本的插图
        State.images = images;
        State.imagePaths = null;
        // 换了一本书：剧情地图和既成事实是上一本的，清掉；同一本重新导入就保留
        const book = PM.hashText(text);
        if (State.planBook !== book) resetBookPlan();
        State.planBook = book;
        State.text = text;
        State.fileName = file.name;
        State.engine = null;
        State.meta = { cardName: baseName(), worldName: baseName(), avatar: '', description: '', scenario: '', avatarImage: '', avatarDirty: true, lastImport: null };
        renderExport();
        if (vols) log(`已把 ${vols.length} 卷按顺序合成一本：${vols.map((v, i) => `${i + 1}. ${v.name}（${v.chars} 字）`).join('；')}`);
        log(`已读取 ${file.name}，${text.length} 字${State.images.length ? `，插图 ${State.images.length} 张` : ''}`);
        await prepareLayers();
    }

    /** 小说更新：读新版本，只把新增部分分层接在后面，已有的层和结果不动 */
    async function onNovelUpdate(file, opts = {}) {
        const e = State.engine;
        if (!e || !e.layers.length) return onNovelFile(file);
        if (e.running) return toast('正在处理中，先暂停再导入新版本', 'warning');
        let text;
        let images = null;
        try {
            const r = await readNovelSource(file);
            text = r.text;
            images = /\.epub$/i.test(file.name) || file.volumes ? r.images : null;
            if (r.tocAdded) toast(`EPUB 正文里没有章节标题，已按目录补上 ${r.tocAdded} 个`, 'info');
        } catch (err) {
            setStatus('');
            return toast(`读取失败：${err.message}`, 'error');
        }
        setStatus('');
        collectFields();
        // 只有新章节的文件：接在旧全文后面一起清洗，重复垃圾段按全书算；有重叠的旧章节会自动跳过
        if (opts.onlyNew) {
            if (!State.text) return toast('找不到原来的小说全文，用「导入完整新版本」', 'warning');
            if (images && images.length) {
                const off = Math.max(0, ...(State.images || []).map((im) => Number(im.id) || 0));
                text = text.replace(/〔插图(\d+)〕/g, (_, n) => `〔插图${Number(n) + off}〕`);
                images = (State.images || []).concat(images.map((im) => ({ ...im, id: Number(im.id) + off })));
            }
            text = `${State.text}\n${text}`;
        }
        let res;
        try {
            res = e.appendText(text);
        } catch (err) {
            log(`导入新版本失败：${err.message}`);
            return toast(err.message, 'error');
        }
        if (!res.added) return toast('新版本里没有新增的内容', 'info');
        State.text = text;
        State.planBook = PM.hashText(text);
        if (images) State.images = images;
        log(`已读取新版本 ${file.name}：新增 ${res.added} 层（第 ${res.from + 1} 到 ${res.from + res.added} 层），前面 ${res.from} 层不动。点「开始」接着处理新的层`);
        toast(`新增 ${res.added} 层`, 'success');
        saveProgress();
        renderAll();
    }

    function applyTemplate(tpl, messageTemplate, source) {
        if (runningBlock('换表格模板')) return;
        State.tableTemplate = tpl;
        const withNotes = tpl.tables.filter((t) => t.note || t.insertNode || t.updateNode || t.deleteNode).length;
        if (messageTemplate) {
            State.settings.tableMessageTemplate = messageTemplate;
            saveSettings();
            fillFields();
            renderModelPickers();
        }
        const msg = `${source}：${tpl.tables.length} 张表，${withNotes} 张有填写说明${messageTemplate ? '，已读取消息模板' : '，没有消息模板'}`;
        log(`${msg}（${tpl.tables.map((t) => t.name).join('、')}）`);
        toast(msg, withNotes ? 'success' : 'warning');
        // 还没开始跑的话，用新模板重建引擎
        if (State.engine && !State.engine.results.some((r) => r && r.status === 'done')) {
            State.engine = makeEngine(State.engine.settings);
            State.engine.prepare(State.text);
        }
        saveProgress();
        renderAll();
    }

    async function onTemplateFile(file) {
        try {
            const json = JSON.parse(await readFileText(file));
            applyTemplate(C.parseTableTemplate(json), (json && typeof json.message_template === 'string' && json.message_template) || '', '已导入表格模板');
        } catch (e) {
            toast(e.message, 'error');
        }
    }

    /** 从插件读：表名和列取当前聊天里的表，填写说明和消息模板取插件设置 */
    function templateFromPlugin() {
        const live = ST.readPluginTables();
        if (!live || !live.length) return toast('没读到记忆插件的表格：请先打开一个有表格的聊天', 'warning');
        const notes = ST.readPluginTemplateNotes();
        const list = live.map((t) => ({ tableName: t.name, columns: t.data[0] || [], ...(notes[t.name] || {}) }));
        const mode = ST.memoryMode();
        applyTemplate(C.parseTableTemplate(list), ST.readMessageTemplate(), `已从${mode ? mode.label : '记忆插件'}读取`);
    }

    async function onWorldbookFile(file) {
        if (runningBlock('换初始世界书')) return;
        try {
            State.seedWorldbook = C.importWorldbook(JSON.parse(await readFileText(file)));
            const n = Object.values(State.seedWorldbook).reduce((a, x) => a + Object.keys(x).length, 0);
            log(`已读入初始世界书 ${n} 条，处理时会在此基础上更新`);
            saveProgress();
            renderAll();
        } catch (e) {
            toast(`世界书读取失败：${e.message}`, 'error');
        }
    }

    function setSeedGlossary(list, source) {
        if (runningBlock('换术语表')) return;
        State.seedGlossary = C.normalizeGlossary(list);
        log(`${source}：术语 ${State.seedGlossary.length} 条`);
        toast(`术语表 ${State.seedGlossary.length} 条`, 'success');
        if (State.engine) State.engine = rebuildEngineKeepResults();
        saveProgress();
        renderAll();
    }

    /** 换了初始术语表或世界书后，已跑完的层保留，后面的层用新的 */
    function rebuildEngineKeepResults() {
        const snap = State.engine.serialize();
        const e = makeEngine(snap.settings);
        e.restore(snap);
        return e;
    }

    function glossaryFromTranslator() {
        try {
            const s = JSON.parse(localStorage.getItem('novelTranslateSettings') || '{}');
            if (!Array.isArray(s.glossary) || !s.glossary.length) return toast('小说翻译模块里还没有术语表', 'warning');
            setSeedGlossary(s.glossary, '已从小说翻译模块读取');
        } catch (e) {
            toast(`读取失败：${e.message}`, 'error');
        }
    }

    // ============================================
    // 对照原文（小说是中文译文时，另选外文原文校对）
    // ============================================

    async function onCompareFile(file) {
        if (runningBlock('换对照原文')) return;
        let text;
        try {
            const r = await readNovelSource(file);
            text = String(r.text || '').replace(/^〔插图\d+〕$/gm, '');
            if (r.tocAdded) toast(`原文 EPUB 正文里没有章节标题，已按目录补上 ${r.tocAdded} 个`, 'info');
        } catch (e) {
            setStatus('');
            return toast(`读取失败：${e.message}`, 'error');
        }
        setStatus('');
        if (!text.trim()) return toast('文件是空的', 'warning');
        State.compareText = text;
        State.compareName = file.name;
        log(`已读取对照原文 ${file.name}，${text.length} 字。之后每层会带上对应的原文章节，让 AI 对照着校对译文`);
        afterCompareChange();
    }

    function clearCompare() {
        if (!State.compareText) return;
        if (runningBlock('清除对照原文')) return;
        State.compareText = '';
        State.compareName = '';
        log('已清除对照原文，之后的层不再校对译文');
        afterCompareChange();
    }

    /** 对照原文时一章不拆：没处理过就直接按整章重新分层；处理过的提示一下，已处理的层不动 */
    function afterCompareChange() {
        const e = State.engine;
        const done = e ? e.results.filter((r) => r && r.status === 'done').length : 0;
        if (State.text && !done) prepareLayers();
        else {
            if (done) toast(`已经处理了 ${done} 层，没有重新分层；后面的层会${State.compareText ? '带上原文校对' : '不再校对'}。想按整章重新分层，到设置「分层与清洗」点「按当前设置重新分层」`, 'info');
            saveProgress();
            renderAll();
        }
        const ci = State.compareText && State.engine ? State.engine.compareInfo() : null;
        if (ci) {
            log(`对照原文：原文 ${ci.sourceChapters} 章，对上 ${ci.pairs.length} 章${ci.onlySource.length ? `；原文多出 ${ci.onlySource.length} 章（${ci.onlySource.slice(0, 5).join('、')}${ci.onlySource.length > 5 ? ' 等' : ''}）` : ''}${ci.onlyTarget.length ? `；译文 ${ci.onlyTarget.length} 章没找到原文（${ci.onlyTarget.slice(0, 5).join('、')}${ci.onlyTarget.length > 5 ? ' 等' : ''}），这几章不校对` : ''}`);
            const hint = chapterRuleHint(ci);
            if (hint) {
                log(`对照原文：${hint}`);
                toast('章节没对齐好，点「看章节对齐」看原因', 'warning');
            }
        }
    }

    /** 两边认出的章数差太多、或者有一章大得离谱：多半是章节标题规则没对上，告诉用户改哪里 */
    function chapterRuleHint(ci) {
        const big = ci.pairs.concat().sort((a, b) => b.targetChars - a.targetChars)[0];
        const layerChars = Number(State.settings.layerChars) || 15000;
        if (ci.chapters < ci.sourceChapters * 0.5)
            return `译文只认出 ${ci.chapters} 章，原文 ${ci.sourceChapters} 章：译文的章节标题多半没认出来，到设置「分层与清洗」改「章节标题正则」（比如标题是「197. 标题」就要能认这种写法），改完点「按当前设置重新分层」`;
        if (ci.sourceChapters < ci.chapters * 0.5)
            return `原文只认出 ${ci.sourceChapters} 章，译文 ${ci.chapters} 章：原文的章节标题多半没认出来，到设置「翻译、标题与插图」改「对照原文的章节标题规则」`;
        if (big && big.targetChars > layerChars * 3)
            return `「${big.target}」这一章有 ${big.targetChars} 字，多半是后面的章节标题没认出来，到设置「分层与清洗」改「章节标题正则」`;
        return '';
    }

    /** 看每一章怎么对上的，借用「整理世界书」那个弹层显示 */
    function openCompareView() {
        if (!State.compareText) return toast('先导入对照原文', 'warning');
        if (!State.engine) return toast('先选小说', 'warning');
        const ci = State.engine.compareInfo();
        if (!ci) return toast('还没分层', 'warning');
        const odd = ci.pairs.filter((x) => x.odd).length;
        const warn = [
            chapterRuleHint(ci) ? `<div class="nim-warn-line">⚠️ ${esc(chapterRuleHint(ci))}</div>` : '',
            ci.onlyTarget.length ? `<div class="nim-warn-line">⚠️ 译文这几章没找到原文，不校对：${esc(ci.onlyTarget.join('、'))}</div>` : '',
            ci.onlySource.length ? `<div class="nim-warn-line">⚠️ 原文多出这几章：${esc(ci.onlySource.join('、'))}</div>` : '',
            odd ? `<div class="nim-warn-line">⚠️ 标黄的 ${odd} 章字数比例和全书差很多，可能漏译了一大段，或者两边对错了章</div>` : '',
        ].join('');
        const rows = ci.pairs
            .map((x) => `<div class="nim-cmp-row ${x.odd ? 'odd' : ''}"><span>${esc(x.source)}</span><span>${esc(x.target)}</span><span class="nim-muted">${x.sourceChars} → ${x.targetChars}</span></div>`)
            .join('');
        openWbt('对照原文的章节对齐', `<div class="nim-muted">原文 ${ci.sourceChapters} 章，译文 ${ci.chapters} 章，对上 ${ci.pairs.length} 章。左边原文、右边译文、最后是两边字数。对错了就到设置「翻译、标题与插图」改「对照原文的章节标题规则」，或到「分层与清洗」改章节标题正则。</div>${warn}<div class="nim-cmp-list">${rows}</div>`);
    }

    async function onGlossaryFile(file) {
        try {
            const t = await readFileText(file);
            let list;
            try {
                const j = JSON.parse(t);
                list = Array.isArray(j) ? j : j.glossary || [];
            } catch (e) {
                list = C.parseGlossaryLines(t);
            }
            setSeedGlossary(list, `已导入 ${file.name}`);
        } catch (e) {
            toast(`术语表读取失败：${e.message}`, 'error');
        }
    }

    async function onPresetFile(file) {
        try {
            const p = C.parseSTPreset(JSON.parse(await readFileText(file)));
            State.settings.preset = { name: file.name.replace(/\.json$/i, ''), entries: p.entries, squash: p.squash };
            storePresetInLibrary(State.settings.preset);
            // 预设里带的温度、最大输出是所有小说共用的设置：和现在的不一样时先问，不悄悄换掉
            const changes = [];
            if (p.params.temperature != null && Number(p.params.temperature) !== Number(State.settings.temperature)) changes.push(['temperature', p.params.temperature, `温度 ${State.settings.temperature} → ${p.params.temperature}`]);
            if (p.params.maxTokens && Number(p.params.maxTokens) !== Number(State.settings.maxTokens)) changes.push(['maxTokens', p.params.maxTokens, `最大输出 ${State.settings.maxTokens || '不限'} → ${p.params.maxTokens}`]);
            let paramNote = '';
            if (changes.length) {
                if (ask(`这个预设里带着采样参数：${changes.map((x) => x[2]).join('，')}。\n\n要一起换成预设里的吗？这两项所有小说共用。点「取消」只导入条目，参数保持现在的。`)) {
                    for (const [k, v] of changes) State.settings[k] = v;
                    paramNote = `参数已换成预设里的（${changes.map((x) => x[2]).join('，')}）`;
                } else paramNote = '预设里带的温度、最大输出没有用，保持现在的';
            }
            saveSettings();
            fillFields();
            renderModelPickers();
            presetUi.selecting = false;
            presetUi.selected.clear();
            renderPreset();
            const notes = [
                `已导入 ${p.promptCount} 个条目（启用 ${p.enabledCount}）`,
                p.skipped ? `酒馆条目列表里没放的 ${p.skipped} 个条目不导入（酒馆里也不发送）` : '',
                p.droppedMarkers ? `角色卡、世界书等占位 ${p.droppedMarkers} 个不导入` : '',
                p.hadChatHistory ? '' : '预设里没有聊天记录，本层提示词放在了末尾',
                paramNote,
            ].filter(Boolean);
            log(`预设 ${State.settings.preset.name}：${notes.join('；')}`);
            toast(notes.join('；'), 'success');
        } catch (e) {
            toast(`导入预设失败：${e.message}`, 'error');
        }
    }

    // ============================================
    // 预设方案：存几套预设，按模型切换
    // ============================================

    const DEFAULT_PRESET_KEY = '__default__';

    function presetLibrary() {
        return Array.isArray(State.settings.presetLibrary) ? State.settings.presetLibrary : [];
    }

    /** 同名的覆盖，没有就加在最后 */
    function storePresetInLibrary(preset, name = preset.name) {
        const lib = presetLibrary().filter((x) => x.name !== name);
        lib.push({ name: name || '未命名预设', preset: JSON.parse(JSON.stringify({ ...preset, name: name || preset.name })) });
        State.settings.presetLibrary = lib;
        saveSettings();
        renderPresetLibrary();
    }

    function renderPresetLibrary() {
        const sel = $('nim-preset-lib');
        if (!sel) return;
        const cur = State.settings.preset && State.settings.preset.name;
        sel.innerHTML =
            `<option value="${DEFAULT_PRESET_KEY}">插件默认</option>` +
            presetLibrary()
                .map((x, k) => `<option value="${k}" ${x.name === cur ? 'selected' : ''}>${esc(x.name)}</option>`)
                .join('');
    }

    function usePresetFromLibrary() {
        const v = $('nim-preset-lib').value;
        const p = v === DEFAULT_PRESET_KEY ? C.presetDefaults() : presetLibrary()[Number(v)] && presetLibrary()[Number(v)].preset;
        if (!p) return;
        State.settings.preset = C.normalizePreset(JSON.parse(JSON.stringify(p)));
        saveSettings();
        presetUi.selecting = false;
        presetUi.selected.clear();
        renderPreset();
        log(`预设切换到「${State.settings.preset.name || '插件默认'}」`);
        if ($('nim-preset-fold')) $('nim-preset-fold').open = false;
        toast(`已切换到「${State.settings.preset.name || '插件默认'}」，后面的层按它发`, 'success');
    }

    function savePresetToLibrary() {
        const cur = State.settings.preset || {};
        const input = $('nim-preset-name-input');
        const name = ((input && input.value) || cur.name || '').trim() || `预设方案 ${presetLibrary().length + 1}`;
        storePresetInLibrary(cur, name);
        State.settings.preset = { ...cur, name };
        saveSettings();
        renderPreset();
        toast(`已存成方案「${name}」`, 'success');
    }

    function deletePresetFromLibrary() {
        const v = $('nim-preset-lib').value;
        if (v === DEFAULT_PRESET_KEY) return toast('插件默认不能删', 'info');
        const x = presetLibrary()[Number(v)];
        if (!x || !confirm(`删掉方案「${x.name}」？当前正在用的预设不受影响。`)) return;
        State.settings.presetLibrary = presetLibrary().filter((_, k) => k !== Number(v));
        saveSettings();
        renderPresetLibrary();
    }

    /** 预设条目里的 {{char}}/{{user}} 等宏交给酒馆展开 */
    function substituteMacros(text) {
        try {
            const c = window.SillyTavern && window.SillyTavern.getContext();
            if (c && typeof c.substituteParams === 'function') return c.substituteParams(text);
        } catch (e) {
            /* 不在酒馆里就原样发 */
        }
        return text;
    }

    // ============================================
    // 预设面板：条目开关、按住抓手拖动排序、编辑、多选删除（和柏宝绘的重型提示词一样）
    // ============================================

    const ROLE_LABEL = { system: '系统', user: '用户', assistant: 'AI' };
    const presetUi = { selecting: false, selected: new Set(), dragId: null, editing: null };

    function presetEntries() {
        return State.settings.preset.entries;
    }

    function presetRow(e) {
        const slot = e.id === C.PRESET_SLOT_ID;
        const picked = presetUi.selected.has(e.id);
        const cls = ['nim-pr', slot ? 'is-slot' : '', !slot && !e.enabled ? 'is-off' : '', presetUi.dragId === e.id ? 'is-dragging' : '', picked ? 'is-picked' : ''].join(' ');
        let lead;
        if (slot) lead = '<span class="nim-pr-pin" title="固定条目：每层的提示词放在这里">📌</span>';
        else if (presetUi.selecting) lead = `<input type="checkbox" class="nim-pr-check" data-pick="${esc(e.id)}" ${picked ? 'checked' : ''} title="选择">`;
        else lead = `<label class="nim-pr-toggle" title="${e.enabled ? '关闭此条目' : '启用此条目'}"><input type="checkbox" data-toggle="${esc(e.id)}" ${e.enabled ? 'checked' : ''}><span class="nim-switch"></span></label>`;
        const tags = slot ? '' : `<span class="nim-pr-tag">${ROLE_LABEL[e.role]}</span><span class="nim-pr-tag ${e.position === 'depth' ? 'is-depth' : ''}">${e.position === 'depth' ? `深度 ${e.depth}` : '相对'}</span>`;
        const handle = `<span class="nim-pr-handle" data-drag="${esc(e.id)}" title="按住拖动排序"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg></span>`;
        return `<li class="${cls}" data-id="${esc(e.id)}">${handle}${lead}<button class="nim-pr-open" data-open="${esc(e.id)}" ${slot ? 'disabled' : ''}><span class="nim-pr-name">${esc(e.name)}</span>${tags}</button></li>`;
    }

    function renderPreset() {
        const box = $('nim-preset');
        if (!box) return;
        const p = State.settings.preset;
        const real = p.entries.filter((e) => e.id !== C.PRESET_SLOT_ID);
        const selectable = real.map((e) => e.id);
        const allPicked = selectable.length && selectable.every((id) => presetUi.selected.has(id));
        $('nim-preset-name').innerHTML = `${esc(p.name || '未导入预设')}${real.length ? ` <span class="nim-muted">已启用 ${real.filter((e) => e.enabled).length}/${real.length}</span>` : ''}`;
        $('nim-preset-list').innerHTML = p.entries.map((e) => presetRow(e)).join('');
        $('nim-preset-actions').innerHTML = presetUi.selecting
            ? `<button class="nim-btn sm" data-act="all">${allPicked ? '全不选' : '全选'}</button><button class="nim-btn sm danger-ghost" data-act="del" ${presetUi.selected.size ? '' : 'disabled'}>删除选中（${presetUi.selected.size}）</button><button class="nim-btn sm" data-act="done">完成</button>`
            : `<button class="nim-btn sm" data-act="add">新建条目</button>${selectable.length ? '<button class="nim-btn sm" data-act="select">多选删除</button>' : ''}${real.length ? '<button class="nim-btn sm danger-ghost" data-act="clear">清空预设</button>' : ''}`;
        $('nim-preset-squash').checked = !!p.squash;
        renderPresetLibrary();
    }

    function findPresetEntry(id) {
        const p = State.settings.preset;
        return p.entries.find((e) => e.id === id) || null;
    }

    function presetChanged() {
        saveSettings();
        renderPreset();
    }

    function bindPreset() {
        const box = $('nim-preset');
        if (!box) return;
        box.addEventListener('change', (ev) => {
            const t = ev.target;
            if (t.dataset.toggle) {
                const e = findPresetEntry(t.dataset.toggle);
                if (e) e.enabled = t.checked;
                presetChanged();
            } else if (t.dataset.pick) {
                if (t.checked) presetUi.selected.add(t.dataset.pick);
                else presetUi.selected.delete(t.dataset.pick);
                renderPreset();
            } else if (t.id === 'nim-preset-squash') {
                State.settings.preset.squash = t.checked;
                presetChanged();
            }
        });
        box.addEventListener('click', async (ev) => {
            const t = ev.target.closest('button');
            if (!t) return;
            const p = State.settings.preset;
            if (t.dataset.open) {
                if (presetUi.selecting) {
                    const id = t.dataset.open;
                    if (presetUi.selected.has(id)) presetUi.selected.delete(id);
                    else presetUi.selected.add(id);
                    renderPreset();
                } else openPresetEdit(t.dataset.open);
            } else if (t.dataset.act === 'add') {
                const e = { id: `nim-custom-${Date.now().toString(36)}`, name: '新条目', role: 'system', content: '', enabled: true, position: 'relative', depth: 4, order: 100 };
                p.entries.push(e);
                presetChanged();
                openPresetEdit(e.id);
            } else if (t.dataset.act === 'select') {
                presetUi.selecting = true;
                presetUi.selected.clear();
                renderPreset();
            } else if (t.dataset.act === 'done') {
                presetUi.selecting = false;
                presetUi.selected.clear();
                renderPreset();
            } else if (t.dataset.act === 'all') {
                const ids = p.entries.filter((e) => e.id !== C.PRESET_SLOT_ID).map((e) => e.id);
                const all = ids.every((id) => presetUi.selected.has(id));
                presetUi.selected.clear();
                if (!all) ids.forEach((id) => presetUi.selected.add(id));
                renderPreset();
            } else if (t.dataset.act === 'del') {
                if (!confirm(`删除选中的 ${presetUi.selected.size} 个条目？删除后要重新导入预设才能找回。`)) return;
                p.entries = p.entries.filter((e) => e.id === C.PRESET_SLOT_ID || !presetUi.selected.has(e.id));
                presetUi.selecting = false;
                presetUi.selected.clear();
                presetChanged();
            } else if (t.dataset.act === 'clear') {
                if (!confirm('清空后所有条目都会删除，需要时重新导入。')) return;
                State.settings.preset = C.presetDefaults();
                presetChanged();
            }
        });
        // 拖动用 Pointer Events：手机上触摸不会触发 HTML5 的 dragstart。抓手设了 touch-action:none，按住上下滑就能换位
        const list = $('nim-preset-list');
        list.addEventListener('pointerdown', (ev) => {
            const h = ev.target.closest('[data-drag]');
            if (!h || ev.button !== 0 || presetUi.selecting) return;
            ev.preventDefault();
            presetUi.dragId = h.dataset.drag;
            h.setPointerCapture(ev.pointerId);
            list.querySelector(`li[data-id="${CSS.escape(presetUi.dragId)}"]`)?.classList.add('is-dragging');
        });
        list.addEventListener('pointermove', (ev) => {
            if (!presetUi.dragId) return;
            const entries = presetEntries();
            const from = entries.findIndex((e) => e.id === presetUi.dragId);
            if (from < 0) return;
            const rows = [...list.children];
            let to = from;
            // 越过相邻行的中线才换位，免得在交界处来回抖
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i].getBoundingClientRect();
                const mid = r.top + r.height / 2;
                if (i < from && ev.clientY < mid) {
                    to = i;
                    break;
                }
                if (i > from && ev.clientY > mid) to = i;
            }
            if (to === from) return;
            const [moved] = entries.splice(from, 1);
            entries.splice(to, 0, moved);
            const row = rows[from];
            if (to > from) rows[to].after(row);
            else rows[to].before(row);
        });
        const end = () => {
            if (!presetUi.dragId) return;
            presetUi.dragId = null;
            presetChanged();
        };
        list.addEventListener('pointerup', end);
        list.addEventListener('pointercancel', end);
    }

    function openPresetEdit(id) {
        const e = findPresetEntry(id);
        if (!e || e.id === C.PRESET_SLOT_ID) return;
        presetUi.editing = id;
        $('nim-pe-name').value = e.name;
        $('nim-pe-role').value = e.role;
        $('nim-pe-pos').value = e.position;
        $('nim-pe-depth').value = e.depth;
        $('nim-pe-order').value = e.order;
        $('nim-pe-content').value = e.content;
        $('nim-pe-depthrow').hidden = e.position !== 'depth';
        $('nim-pe').hidden = false;
    }

    function closePresetEdit(save) {
        const e = presetUi.editing && findPresetEntry(presetUi.editing);
        if (save && e) {
            e.name = $('nim-pe-name').value.trim() || e.name;
            e.role = $('nim-pe-role').value;
            e.position = $('nim-pe-pos').value === 'depth' ? 'depth' : 'relative';
            e.depth = Math.max(0, Math.floor(Number($('nim-pe-depth').value)) || 0);
            e.order = Math.floor(Number($('nim-pe-order').value)) || 0;
            e.content = $('nim-pe-content').value;
        }
        presetUi.editing = null;
        $('nim-pe').hidden = true;
        presetChanged();
    }

    function removePresetEditing() {
        const id = presetUi.editing;
        const p = State.settings.preset;
        p.entries = p.entries.filter((e) => e.id !== id);
        presetUi.editing = null;
        $('nim-pe').hidden = true;
        presetChanged();
    }

    // ============================================
    // 世界书分类：和「TXT转世界书」的自定义提取分类同一套字段和操作
    // ============================================

    const catUi = { editing: null };
    function categories() {
        return State.settings.worldbookCategories;
    }

    function renderCategories() {
        const el = $('nim-cats');
        if (!el) return;
        const list = categories();
        el.innerHTML = list.length
            ? list
                  .map((c, i) => {
                      const hasDefault = C.DEFAULT_WORLDBOOK_CATEGORIES.some((d) => d.name === c.name);
                      return `<li class="nim-pr ${c.enabled ? '' : 'is-off'}">
                        <label class="nim-pr-toggle" title="${c.enabled ? '不提取这一类' : '提取这一类'}"><input type="checkbox" data-cat-on="${i}" ${c.enabled ? 'checked' : ''}><span class="nim-switch"></span></label>
                        <button class="nim-pr-open" data-cat-edit="${i}"><span class="nim-pr-name">${esc(c.name)}</span>${c.isBuiltin ? '<span class="nim-pr-tag">内置</span>' : ''}${c.constant ? '<span class="nim-pr-tag is-depth">常驻</span>' : ''}</button>
                        <button class="nim-icon-btn sm" data-cat-reset="${i}" title="重置为默认" ${hasDefault ? '' : 'disabled'}>↺</button>
                        <button class="nim-icon-btn sm" data-cat-del="${i}" title="删除" ${c.isBuiltin ? 'disabled' : ''}>✕</button>
                      </li>`;
                  })
                  .join('')
            : '<li class="nim-empty">暂无分类</li>';
    }

    function catsChanged() {
        saveSettings();
        // 恢复的任务里引擎带的是当时的设置副本，分类改了要同步过去，导出才按新的位置、顺序走
        if (State.engine) State.engine.settings.worldbookCategories = State.settings.worldbookCategories;
        renderCategories();
    }

    function openCatEdit(index) {
        const c = index === null ? C.normalizeCategory({ name: '' }) : categories()[index];
        catUi.editing = index;
        $('nim-ce-title').textContent = index === null ? '添加分类' : '编辑分类';
        $('nim-ce-name').value = c.name;
        $('nim-ce-example').value = index === null ? '' : c.entryExample;
        $('nim-ce-keywords').value = index === null ? '' : c.keywordsExample.join(', ');
        $('nim-ce-guide').value = index === null ? '' : c.contentGuide;
        $('nim-ce-pos').value = String(c.defaultPosition);
        $('nim-ce-depth').value = c.defaultDepth;
        $('nim-ce-order').value = c.defaultOrder;
        $('nim-ce-inc').checked = c.autoIncrementOrder;
        $('nim-ce-constant').checked = c.constant;
        $('nim-ce').hidden = false;
        $('nim-ce-name').focus({ preventScroll: true });
    }

    /** 世界书条目的「分类 - 名字」拆开：按第一个「 - 」（两边带空格）拆，分类名、条目名里有连字符也不会拆错 */
    function splitWbComment(comment) {
        const s = String(comment || '');
        const k = s.indexOf(' - ');
        return k < 0 ? { cat: '', name: s } : { cat: s.slice(0, k), name: s.slice(k + 3) };
    }

    /** 输入框里的整数；空着或不是数字才用默认值（0 照用） */
    function intOr(v, dflt) {
        const n = parseInt(v, 10);
        return Number.isFinite(n) ? n : dflt;
    }

    function saveCatEdit() {
        const name = $('nim-ce-name').value.trim();
        if (!name) return toast('请输入分类名称', 'warning');
        const list = categories();
        const i = catUi.editing;
        if (list.some((c, k) => c.name === name && k !== i)) return toast('这个分类名称已经有了', 'warning');
        const old = i === null ? null : list[i];
        const cat = C.normalizeCategory({
            name,
            enabled: old ? old.enabled : true,
            isBuiltin: old ? old.isBuiltin : false,
            entryExample: $('nim-ce-example').value.trim() || `${name}名称`,
            keywordsExample: $('nim-ce-keywords').value,
            contentGuide: $('nim-ce-guide').value.trim() || `基于原文的${name}描述`,
            defaultPosition: parseInt($('nim-ce-pos').value, 10) || 0,
            // 填 0 是有意义的（深度 0、顺序 0），不能当成没填
            defaultDepth: intOr($('nim-ce-depth').value, 4),
            defaultOrder: intOr($('nim-ce-order').value, 100),
            autoIncrementOrder: $('nim-ce-inc').checked,
            constant: $('nim-ce-constant').checked,
        });
        if (i === null) list.push(cat);
        else list[i] = cat;
        $('nim-ce').hidden = true;
        catsChanged();
    }

    /** 读「TXT转世界书」存在浏览器里的自定义提取分类 */
    async function categoriesFromTxtToWorldbook() {
        try {
            if (indexedDB.databases) {
                const dbs = await indexedDB.databases();
                if (!dbs.some((d) => d.name === 'TxtToWorldbookDB')) return toast('还没在「TXT转世界书」里设置过分类', 'warning');
            }
            const db = await new Promise((res, rej) => {
                const r = indexedDB.open('TxtToWorldbookDB');
                r.onsuccess = () => res(r.result);
                r.onerror = () => rej(r.error);
            });
            const value = await new Promise((res) => {
                if (!db.objectStoreNames.contains('categories')) return res(null);
                const r = db.transaction(['categories'], 'readonly').objectStore('categories').get('customCategories');
                r.onsuccess = () => res(r.result ? r.result.value : null);
                r.onerror = () => res(null);
            });
            db.close();
            if (!Array.isArray(value) || !value.length) return toast('还没在「TXT转世界书」里设置过分类', 'warning');
            // 已有分类的「常驻」设置保留
            const constants = new Map(categories().map((c) => [c.name, c.constant]));
            State.settings.worldbookCategories = C.normalizeCategories(value).map((c) => ({ ...c, constant: constants.get(c.name) || false }));
            catsChanged();
            toast(`已读取 ${value.length} 个分类`, 'success');
        } catch (e) {
            toast(`读取失败：${e.message}`, 'error');
        }
    }

    function bindCategories() {
        const el = $('nim-cats');
        if (!el) return;
        el.addEventListener('change', (ev) => {
            const i = ev.target.dataset.catOn;
            if (i === undefined) return;
            categories()[Number(i)].enabled = ev.target.checked;
            catsChanged();
        });
        el.addEventListener('click', (ev) => {
            const b = ev.target.closest('button');
            if (!b) return;
            const list = categories();
            if (b.dataset.catEdit !== undefined) openCatEdit(Number(b.dataset.catEdit));
            else if (b.dataset.catReset !== undefined) {
                const i = Number(b.dataset.catReset);
                const d = C.DEFAULT_WORLDBOOK_CATEGORIES.find((x) => x.name === list[i].name);
                if (!d || !confirm(`把「${list[i].name}」重置为默认配置？`)) return;
                list[i] = C.normalizeCategory(JSON.parse(JSON.stringify(d)));
                catsChanged();
            } else if (b.dataset.catDel !== undefined) {
                const i = Number(b.dataset.catDel);
                if (list[i].isBuiltin || !confirm(`删除分类「${list[i].name}」？`)) return;
                list.splice(i, 1);
                catsChanged();
            }
        });
        $('nim-cat-add').addEventListener('click', () => openCatEdit(null));
        $('nim-cat-ttw').addEventListener('click', categoriesFromTxtToWorldbook);
        $('nim-cat-reset').addEventListener('click', () => {
            if (!confirm('把分类恢复成默认？自己加的分类会删掉。')) return;
            State.settings.worldbookCategories = C.normalizeCategories(JSON.parse(JSON.stringify(C.DEFAULT_WORLDBOOK_CATEGORIES)));
            catsChanged();
        });
        $('nim-ce-pos').addEventListener('change', () => ($('nim-ce-depthrow').style.opacity = $('nim-ce-pos').value === '4' ? '1' : '.5'));
        $('nim-ce').addEventListener('click', (ev) => {
            const b = ev.target.closest('[data-ce]');
            if (!b) return;
            if (b.dataset.ce === 'save') saveCatEdit();
            else $('nim-ce').hidden = true;
        });
    }

    function categoriesHtml() {
        return `<div class="nim-sub">提取分类</div>
          <div class="nim-muted">打开的分类每层都会提取。点分类名编辑条目名示例、关键词示例和内容提取指南，和「TXT转世界书」的自定义提取分类一样。</div>
          <ul id="nim-cats" class="nim-pr-list"></ul>
          <div class="nim-row"><button id="nim-cat-add" class="nim-btn sm">添加分类</button><button id="nim-cat-ttw" class="nim-btn sm">从 TXT转世界书 读取分类</button><button id="nim-cat-reset" class="nim-btn sm ghost">恢复默认分类</button></div>`;
    }

    function catEditHtml() {
        return `<div id="nim-ce" class="nim-sheet" hidden><div class="nim-sheet-box" role="dialog" aria-label="编辑分类">
          <div class="nim-sheet-head"><b id="nim-ce-title">编辑分类</b><button class="nim-icon-btn" data-ce="cancel" title="关闭">✕</button></div>
          <div class="nim-sheet-body">
            <div class="nim-field"><label for="nim-ce-name">分类名称 *</label><input id="nim-ce-name" class="nim-input" placeholder="如：道具、玩法"></div>
            <div class="nim-field"><label for="nim-ce-example">条目名称示例</label><input id="nim-ce-example" class="nim-input" placeholder="如：道具名称"></div>
            <div class="nim-field"><label for="nim-ce-keywords">关键词示例 <span class="nim-hint">· 逗号分隔</span></label><input id="nim-ce-keywords" class="nim-input" placeholder="如：道具名, 别名"></div>
            <div class="nim-field"><label for="nim-ce-guide">内容提取指南</label><textarea id="nim-ce-guide" class="nim-input nim-textarea" rows="5" placeholder="描述 AI 应该提取哪些信息..."></textarea></div>
            <div class="nim-sub">导出时的默认配置</div>
            <div class="nim-grid">
              <div class="nim-field"><label for="nim-ce-pos">位置</label><select id="nim-ce-pos" class="nim-input">${POS_OPTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
              <div class="nim-field" id="nim-ce-depthrow"><label for="nim-ce-depth">深度 <span class="nim-hint">· 位置选自定义深度时有效</span></label><input id="nim-ce-depth" class="nim-input" type="number" min="0" max="999"></div>
              <div class="nim-field"><label for="nim-ce-order">起始顺序</label><input id="nim-ce-order" class="nim-input" type="number" min="0" max="9999"></div>
            </div>
            <label class="nim-check"><input type="checkbox" id="nim-ce-inc"><span class="nim-switch"></span><span>顺序自动递增<span class="nim-hint">同分类的条目从起始值开始 100、101、102…</span></span></label>
            <label class="nim-check"><input type="checkbox" id="nim-ce-constant"><span class="nim-switch"></span><span>常驻（蓝灯）<span class="nim-hint">不用关键词触发，一直发送</span></span></label>
          </div>
          <div class="nim-sheet-foot"><span class="nim-grow-sp"></span><button class="nim-btn" data-ce="cancel">取消</button><button class="nim-btn primary" data-ce="save">保存</button></div>
        </div></div>`;
    }

    // ============================================
    // 酒馆里开着的世界书：当作输出要求发给 AI
    // ============================================

    /** 重新读一遍酒馆现在开着的世界书，按勾选拼成输出要求 */
    async function refreshStWorlds() {
        const books = await ST.listActiveWorldbooks();
        const list = [];
        for (const b of books) {
            try {
                const entries = await ST.loadWorldbookEntries(b.name);
                list.push({ ...b, entries, items: C.outputRuleItems(entries) });
            } catch (e) {
                list.push({ ...b, entries: {}, items: [], error: e.message });
            }
        }
        State.stWorlds = list;
        updateOutputRules();
        renderStWorlds();
        return list;
    }

    const entryKey = (book, it) => `${book}::${it.key}`;

    function updateOutputRules() {
        const ex = new Set(State.settings.stWorldExclude || []);
        const skip = new Set(State.settings.stWorldEntryExclude || []);
        for (const b of State.stWorlds || []) {
            b.rules = C.buildOutputRules([{ name: b.name, entries: b.entries }], { skip });
            b.on = (b.items || []).filter((it) => !skip.has(entryKey(b.name, it))).length;
        }
        State.outputRules = (State.stWorlds || [])
            .filter((b) => !ex.has(b.name) && b.rules)
            .map((b) => b.rules)
            .join('\n\n');
    }

    function renderStWorlds() {
        const box = $('nim-stwb-list');
        if (!box) return;
        const list = State.stWorlds;
        if (!list) {
            box.innerHTML = '<div class="nim-muted">还没读取，点上面的按钮看看现在开着哪些世界书。</div>';
            return;
        }
        if (!list.length) {
            box.innerHTML = '<div class="nim-muted">酒馆里现在没有开着的世界书（全局、角色、聊天、人设都没绑）。</div>';
            return;
        }
        const ex = new Set(State.settings.stWorldExclude || []);
        const skip = new Set(State.settings.stWorldEntryExclude || []);
        const open = State.stwbOpen || (State.stwbOpen = new Set());
        const picked = list.filter((b) => !ex.has(b.name));
        box.innerHTML =
            list
                .map((b) => {
                    const items = b.items || [];
                    const info = b.error ? `读取失败：${esc(b.error)}` : `发 ${b.on} / ${items.length} 个条目，约 ${b.rules.length} 字`;
                    const entries = items
                        .map(
                            (it) =>
                                `<label class="nim-check nim-stwb-entry"><input type="checkbox" data-stwb-entry="${esc(entryKey(b.name, it))}" ${skip.has(entryKey(b.name, it)) ? '' : 'checked'}><span class="nim-switch"></span><span>${esc(it.title || '（没有标题）')}<span class="nim-hint">${esc(it.content.slice(0, 60))}${it.content.length > 60 ? '…' : ''}</span></span></label>`,
                        )
                        .join('');
                    return `<div class="nim-stwb-book">
                      <label class="nim-check"><input type="checkbox" data-stwb="${esc(b.name)}" ${ex.has(b.name) ? '' : 'checked'}><span class="nim-switch"></span><span>${esc(b.name)} <span class="nim-pr-tag">${b.source}</span><span class="nim-hint">${info}</span></span></label>
                      ${
                          items.length
                              ? `<details class="nim-fold" data-stwb-fold="${esc(b.name)}" ${open.has(b.name) ? 'open' : ''}><summary>逐条开关</summary>
                          <div class="nim-row"><button class="nim-btn ghost sm" data-stwb-all="${esc(b.name)}" data-on="1">全开</button><button class="nim-btn ghost sm" data-stwb-all="${esc(b.name)}" data-on="0">全关</button></div>
                          ${entries}</details>`
                              : ''
                      }
                    </div>`;
                })
                .join('') +
            `<div class="nim-muted">勾选的 ${picked.length} 本合计约 ${State.outputRules.length} 字，每层都会带上。这里的开关只管发不发给 AI，不改酒馆里的条目。点「开始」时会重新读一遍，在酒馆里改了世界书不用再点读取。</div>`;
    }

    function setEntrySkip(keys, on) {
        const skip = new Set(State.settings.stWorldEntryExclude || []);
        for (const k of keys) on ? skip.delete(k) : skip.add(k);
        State.settings.stWorldEntryExclude = [...skip];
        saveSettings();
        updateOutputRules();
        renderStWorlds();
    }

    function bindStWorlds() {
        const box = $('nim-stwb');
        if (!box) return;
        box.addEventListener('change', (ev) => {
            const d = ev.target.dataset || {};
            if (d.stwbEntry !== undefined) return setEntrySkip([d.stwbEntry], ev.target.checked);
            const name = d.stwb;
            if (name === undefined) return;
            const ex = new Set(State.settings.stWorldExclude || []);
            if (ev.target.checked) ex.delete(name);
            else ex.add(name);
            State.settings.stWorldExclude = [...ex];
            saveSettings();
            updateOutputRules();
            renderStWorlds();
        });
        box.addEventListener('click', (ev) => {
            const btn = ev.target.closest && ev.target.closest('[data-stwb-all]');
            if (!btn) return;
            ev.preventDefault();
            const b = (State.stWorlds || []).find((x) => x.name === btn.dataset.stwbAll);
            if (b) setEntrySkip((b.items || []).map((it) => entryKey(b.name, it)), btn.dataset.on === '1');
        });
        // 记住展开了哪本，重绘后保持展开
        box.addEventListener(
            'toggle',
            (ev) => {
                const name = ev.target.dataset && ev.target.dataset.stwbFold;
                if (name === undefined) return;
                const open = State.stwbOpen || (State.stwbOpen = new Set());
                ev.target.open ? open.add(name) : open.delete(name);
            },
            true,
        );
        $('nim-stwb-refresh').addEventListener('click', async () => {
            try {
                const list = await refreshStWorlds();
                toast(list.length ? `读到 ${list.length} 本开着的世界书` : '酒馆里没有开着的世界书', list.length ? 'success' : 'warning');
            } catch (e) {
                toast(`读取酒馆世界书失败：${e.message}`, 'error');
            }
        });
    }

    function stWorldsHtml() {
        return `<div id="nim-stwb">
          <div class="nim-muted">适合放写作规则、文风、输出格式这类要求的世界书。勾选的世界书里没关掉的条目会按顺序整理成「输出要求」，放进每层的提示词里，AI 写正文时照着做。</div>
          <div class="nim-row"><button id="nim-stwb-refresh" class="nim-btn sm">读取酒馆已开的世界书</button></div>
          <div id="nim-stwb-list"></div>
        </div>`;
    }

    function presetHtml() {
        return `<div id="nim-preset">
          <div class="nim-sub">预设方案（按模型切换）</div>
          <div class="nim-row"><select id="nim-preset-lib" class="nim-input nim-grow"></select><button id="nim-preset-use" class="nim-btn sm">切换到这个</button></div>
          <div class="nim-muted">导入的预设会自动存成方案。「插件默认」是本模块自带的预设，随时能切回。切换后，还没处理的层按新预设发。</div>
          <div class="nim-pr-bar"><div id="nim-preset-name" class="nim-pr-title"></div><label class="nim-btn primary sm">导入预设<input type="file" id="nim-preset-file" accept=".json,application/json" hidden></label></div>
          <details class="nim-fold nim-subfold" id="nim-preset-fold"><summary>预设条目（点开编辑）</summary>
          <div class="nim-muted">支持酒馆导出的聊天补全预设 JSON，顺序和开关和酒馆里一样。角色卡、世界书、示例对话等占位条目不导入；📌 是每层的提示词（小说正文和任务），相当于预设里「聊天记录」的位置。按住左边的抓手上下拖动调整顺序，点条目名编辑。</div>
          <ul id="nim-preset-list" class="nim-pr-list"></ul>
          <div id="nim-preset-actions" class="nim-row"></div>
          <label class="nim-check"><input type="checkbox" id="nim-preset-squash"><span class="nim-switch"></span><span>合并相邻的系统消息<span class="nim-hint">和酒馆的「压缩系统消息」一样</span></span></label>
          </details>
          <div class="nim-row"><input id="nim-preset-name-input" class="nim-input nim-grow" placeholder="方案名，比如「Claude 用」「Gemini 用」"><button id="nim-preset-save" class="nim-btn sm">把当前预设存成方案</button><button id="nim-preset-libdel" class="nim-btn sm danger-ghost">删掉选中的方案</button></div>
        </div>`;
    }

    // ============================================
    // 清掉的内容：分层时删掉的广告行、行内水印、重复垃圾段、空章，给用户核对
    // ============================================

    function openCleanLog() {
        const e = State.engine;
        const lg = e && e.stats && e.stats.cleanLog;
        if (!lg) return toast(e && e.layers.length ? '这份任务是旧版本分的层，点「按当前设置重新分层」后才能看清掉的内容' : '先选择小说并分层，才有清掉的内容', 'warning');
        const empty = (e.stats.emptyChapters || []).map((t) => ({ text: t }));
        const chap = (c) => (c ? `<div class="nim-cl-chap">${esc(c)}</div>` : '');
        // 「保留」按钮：段落文字放在数组里按下标取，免得引号之类的进属性出问题
        clUi.items = [];
        const keepBtn = (text) => {
            clUi.items.push(text);
            const on = isCleanKept(text);
            return `<button class="nim-btn sm ${on ? 'is-on' : ''}" data-keep="${clUi.items.length - 1}">${on ? '已保留' : '保留'}</button>`;
        };
        // 一模一样的广告行合成一条，记次数
        const adMap = new Map();
        for (const a of lg.ads) {
            let g = adMap.get(a.text);
            if (!g) adMap.set(a.text, (g = { text: a.text, chapter: a.chapter, count: 0, prevMap: new Map() }));
            g.count++;
            if (a.prev) g.prevMap.set(a.prev, (g.prevMap.get(a.prev) || 0) + 1);
        }
        const ads = [...adMap.values()].map((g) => ({ ...g, prevs: [...g.prevMap.entries()] }));
        const group = (title, list, row, note) =>
            `<details class="nim-cl-group" ${list.length ? '' : 'disabled'}><summary>${title}<span class="nim-muted">${list.length ? '' : '无'}</span></summary>${note ? `<div class="nim-muted">${note}</div>` : ''}<ul class="nim-cl-list">${list.map(row).join('')}</ul>${list.length >= 3000 ? '<div class="nim-muted">太多了，只列出前 3000 条</div>' : ''}</details>`;
        $('nim-cl-body').innerHTML =
            `<div class="nim-muted">分层时清掉的内容都在这里，按类别展开看。删错的点「保留」，然后点下面的「重新分层」就不会再删；保留的段落在设置「分层与清洗」里能看到和撤销。</div>` +
            group(
                `广告行（${lg.ads.length} 行，${ads.length} 种${lg.ads.some((a) => a.prev) ? `，连带上一行 ${lg.ads.filter((a) => a.prev).length} 行` : ''}）`,
                ads,
                (a) =>
                    `<li>${chap(a.chapter)}${a.prevs.map(([t, n]) => `<div class="nim-cl-line"><div class="nim-cl-prev">连带删掉：${esc(t)}${n > 1 ? `（${n} 处）` : ''}</div>${keepBtn(t)}</div>`).join('')}<div class="nim-cl-line"><div><div>${esc(a.text)}</div>${a.count > 1 ? `<div class="nim-cl-prev">一模一样的删了 ${a.count} 处，章节是第一次出现的位置</div>` : ''}</div>${keepBtn(a.text)}</div></li>`,
                '一模一样的行合成一条，点一次「保留」全部生效。「连带删掉」是广告上面那行没有句末标点的短行，可以在设置里关掉「同时删掉广告行上面那行短标题」。',
            ) +
            group(
                `行内水印（${lg.inline.length} 处）`,
                lg.inline,
                (a) => {
                    // 水印前后各带 30 个字，看得出删的是哪儿
                    const at = Math.max(0, a.line.indexOf(a.text));
                    const before = a.line.slice(Math.max(0, at - 30), at);
                    const after = a.line.slice(at + a.text.length, at + a.text.length + 30);
                    return `<li>${chap(a.chapter)}<div>${at > 30 ? '…' : ''}${esc(before)}<mark class="nim-cl-mark">${esc(a.text)}</mark>${esc(after)}${at + a.text.length + 30 < a.line.length ? '…' : ''}</div></li>`;
                },
            ) +
            group(
                `重复垃圾段（${lg.repeated.length} 种，共 ${e.stats.repeatedLines} 段）`,
                lg.repeated,
                (a) =>
                    `<li>${chap(a.chapter)}<div class="nim-cl-line"><div><div>${esc(a.text)}</div><div class="nim-cl-prev">${a.reason === 'chapter' ? '这一章大半是垃圾段，剩下的零星几行一起删' : '全书重复出现'}，删了 ${a.count} 处</div></div>${keepBtn(a.text)}</div></li>`,
                '同一段只列一次，章节是第一次出现的位置。不该删的点「保留」，再点下面的「重新分层」。',
            ) +
            group(`没有正文的章（${empty.length} 章）`, empty, (a) => `<li><div>${esc(a.text)}</div></li>`, '这些章去掉垃圾内容后没有正文，原文可能被盗版站替换了，建议换个源。');
        renderCleanFoot();
        $('nim-cl').hidden = false;
    }

    const clUi = { items: [], changed: false };

    function cleanKeepKey(t) {
        return String(t || '').replace(/[\s\u3000]/g, '');
    }

    function isCleanKept(t) {
        const k = cleanKeepKey(t);
        return (State.settings.cleanKeep || []).some((x) => cleanKeepKey(x) === k);
    }

    function toggleCleanKeep(text) {
        const k = cleanKeepKey(text);
        const list = State.settings.cleanKeep || [];
        State.settings.cleanKeep = isCleanKept(text) ? list.filter((x) => cleanKeepKey(x) !== k) : list.concat([text]);
        clUi.changed = true;
        saveSettings();
        fillFields();
        renderModelPickers();
    }

    function renderCleanFoot() {
        $('nim-cl-relayer').hidden = !clUi.changed;
    }
    // ============================================
    // 术语表：看、搜、改、删、加（和小说翻译模块的术语表一样，分页显示）
    // ============================================

    const GLOSS_PAGE = 50;
    const glossUi = { list: [], opened: [], page: 0, q: '' };

    function currentGlossary() {
        const e = State.engine;
        try {
            if (e && e.layers.length) return e.finalState().glossary || [];
        } catch (err) {
            /* 退回初始表 */
        }
        return C.normalizeGlossary(State.seedGlossary);
    }

    function openGlossary() {
        glossUi.list = currentGlossary().map((t) => ({ ...t }));
        glossUi.opened = glossUi.list.map((t) => t.source);
        glossUi.page = 0;
        glossUi.q = '';
        $('nim-gl-search').value = '';
        renderGlossaryEdit();
        $('nim-gl').hidden = false;
    }

    function renderGlossaryEdit() {
        const q = glossUi.q.trim().toLowerCase();
        const rows = glossUi.list.map((t, i) => ({ t, i })).filter(({ t }) => !q || [t.source, t.target, t.note].some((v) => String(v || '').toLowerCase().includes(q)));
        const pages = Math.max(1, Math.ceil(rows.length / GLOSS_PAGE));
        glossUi.page = Math.min(Math.max(0, glossUi.page), pages - 1);
        const slice = rows.slice(glossUi.page * GLOSS_PAGE, (glossUi.page + 1) * GLOSS_PAGE);
        $('nim-gl-count').textContent = `共 ${glossUi.list.length} 条${q ? `，搜到 ${rows.length} 条` : ''}`;
        $('nim-gl-list').innerHTML = slice.length
            ? slice
                  .map(
                      ({ t, i }) => `<li class="nim-gl-row">
                <input class="nim-input" data-gl="${i}" data-f="source" value="${esc(t.source)}" placeholder="原文">
                <span class="nim-gl-arrow">→</span>
                <input class="nim-input" data-gl="${i}" data-f="target" value="${esc(t.target)}" placeholder="译名">
                <button class="nim-icon-btn sm" data-gl-del="${i}" title="删除">✕</button>
                <input class="nim-input nim-gl-note" data-gl="${i}" data-f="note" value="${esc(t.note || '')}" placeholder="说明（可选）">
              </li>`,
                  )
                  .join('')
            : `<li class="nim-empty">${glossUi.list.length ? '没有匹配的术语' : '还没有术语。翻译外文小说时会自动积累，也可以手动添加。'}</li>`;
        $('nim-gl-pager').innerHTML =
            pages > 1
                ? `<button class="nim-btn sm" data-gl-page="-1" ${glossUi.page ? '' : 'disabled'}>上一页</button><span class="nim-muted">${glossUi.page + 1} / ${pages}</span><button class="nim-btn sm" data-gl-page="1" ${glossUi.page < pages - 1 ? '' : 'disabled'}>下一页</button>`
                : '';
    }

    /** 完成：存成初始术语表（优先于 AI 报的），删掉的词记下来，之后 AI 再报也不收 */
    function saveGlossaryEdit() {
        const list = C.normalizeGlossary(glossUi.list);
        const keep = new Set(list.map((t) => t.source));
        const gone = glossUi.opened.filter((src) => !keep.has(src));
        State.glossaryRemoved = [...new Set([...(State.glossaryRemoved || []).filter((src) => !keep.has(src)), ...gone])];
        State.seedGlossary = list;
        $('nim-gl').hidden = true;
        log(`术语表已保存：${list.length} 条${gone.length ? `，删掉 ${gone.length} 条` : ''}`);
        toast(`术语表已保存（${list.length} 条），后面的层按新的来`, 'success');
        saveProgress();
        renderAll();
    }

    function bindGlossaryEdit() {
        const box = $('nim-gl');
        box.addEventListener('input', (ev) => {
            const i = ev.target.dataset.gl;
            if (i !== undefined && glossUi.list[i]) glossUi.list[i][ev.target.dataset.f] = ev.target.value;
            else if (ev.target.id === 'nim-gl-search') {
                glossUi.q = ev.target.value;
                glossUi.page = 0;
                renderGlossaryEdit();
            }
        });
        box.addEventListener('click', (ev) => {
            const b = ev.target.closest('button');
            if (ev.target === box) return ($('nim-gl').hidden = true);
            if (!b) return;
            if (b.dataset.glDel !== undefined) {
                glossUi.list.splice(Number(b.dataset.glDel), 1);
                renderGlossaryEdit();
            } else if (b.dataset.glPage) {
                glossUi.page += Number(b.dataset.glPage);
                renderGlossaryEdit();
            } else if (b.dataset.gl === 'add') {
                glossUi.list.unshift({ source: '', target: '', note: '' });
                glossUi.q = '';
                glossUi.page = 0;
                $('nim-gl-search').value = '';
                renderGlossaryEdit();
                box.querySelector('[data-gl="0"][data-f="source"]')?.focus({ preventScroll: true });
            } else if (b.dataset.gl === 'clear') {
                if (confirm('清空术语表？删掉的词之后 AI 再报也不会收。')) {
                    glossUi.list = [];
                    renderGlossaryEdit();
                }
            } else if (b.dataset.gl === 'save') saveGlossaryEdit();
            else if (b.dataset.gl === 'cancel') $('nim-gl').hidden = true;
        });
    }

    function glossaryHtml() {
        return `<div id="nim-gl" class="nim-sheet" hidden><div class="nim-sheet-box" role="dialog" aria-label="术语表">
          <div class="nim-sheet-head"><b>术语表 <span id="nim-gl-count" class="nim-muted"></span></b><button class="nim-icon-btn" data-gl="cancel" title="关闭">✕</button></div>
          <div class="nim-sheet-body">
            <div class="nim-muted">术语表只发给 AI 参考，不会出现在正文里。这里改的优先于 AI 报的；删掉的词，之后 AI 再报也不会收。已经翻好的层不会变，后面的层按新的来。</div>
            <input id="nim-gl-search" class="nim-input" placeholder="搜索原文、译名、说明">
            <div class="nim-row"><button class="nim-btn sm" data-gl="add">添加术语</button><button class="nim-btn sm danger-ghost" data-gl="clear">清空</button></div>
            <ul id="nim-gl-list" class="nim-gl-list"></ul>
            <div id="nim-gl-pager" class="nim-row nim-gl-pager"></div>
          </div>
          <div class="nim-sheet-foot"><span class="nim-grow-sp"></span><button class="nim-btn" data-gl="cancel">取消</button><button class="nim-btn primary" data-gl="save">保存</button></div>
        </div></div>`;
    }

    // ============================================
    // 主角称呼清单：哪些称呼会换成 {{user}}，逐个删、加、恢复
    // ============================================

    const aliasUi = { mine: [], off: [], opened: [] };

    /** AI 在已处理的层里报过的称呼：称呼 → 最早出现的层（从 0 数） */
    function aiReportedAliases() {
        const map = new Map();
        const e = State.engine;
        if (!e) return map;
        e.results.forEach((r, i) => {
            const list = (r && r.parsed && r.parsed.aliases) || [];
            for (const a of list) {
                const t = String(a || '').trim();
                if (t && !map.has(t)) map.set(t, i);
            }
        });
        return map;
    }

    /** 按给定的「你填的」和「不换的」算出清单：会换的、不换的、因为是通用称谓没收的 */
    function aliasView(mine, off) {
        const s = { ...State.settings, protagonistAliases: mine, aliasBlacklist: off };
        const e = State.engine;
        let name = s.protagonistName || '';
        if (!name && e) {
            try {
                name = C.protagonistOf(s, e.finalState()) || '';
            } catch (err) {
                /* 认不出来就当没有 */
            }
        }
        const target = C.aliasTargetOf(s);
        const ai = aiReportedAliases();
        const active = C.mergeAliases(mine, [...ai.keys()], { blacklist: off, protagonistName: name, keep: mine, target }).filter((a) => a !== target);
        const st = { aliases: active, protagonist: name };
        const mode = s.aliasReplaceBy || 'mixed';
        const rows = active.map((a) => ({
            alias: a,
            isName: a === name,
            from: a === name ? '主角原名' : mine.includes(a) ? '你填的' : ai.has(a) ? `AI 在第 ${ai.get(a) + 1} 层认出` : 'AI 认出',
            by: mode === 'ai' ? 'AI 看语境换' : mode === 'text' ? '程序直接换' : C.isAmbiguousAlias(a, s, st) ? 'AI 看语境换' : '程序直接换',
        }));
        const offSet = new Set(off);
        const generic = [...ai.keys()].filter((a) => !offSet.has(a) && !active.includes(a) && a !== target && a !== name && C.isGenericTitle(a, mine));
        return { name, target, rows, generic };
    }

    /** 概览那一行用的数字 */
    function aliasCounts() {
        const v = aliasView(State.settings.protagonistAliases || [], State.settings.aliasBlacklist || []);
        return { on: v.rows.length, off: (State.settings.aliasBlacklist || []).length, target: v.target };
    }

    function openAliases() {
        if (!collectFields()) return toast('有设置项格式不对，先改好再打开', 'error');
        aliasUi.mine = [...(State.settings.protagonistAliases || [])];
        aliasUi.off = [...(State.settings.aliasBlacklist || [])];
        aliasUi.opened = [...aliasUi.off];
        $('nim-al-add').value = '';
        renderAliasEdit();
        $('nim-al').hidden = false;
    }

    function renderAliasEdit() {
        const v = aliasView(aliasUi.mine, aliasUi.off);
        $('nim-al-count').textContent = `会换 ${v.rows.length} 个${aliasUi.off.length ? `，不换 ${aliasUi.off.length} 个` : ''}`;
        $('nim-al-target').textContent = v.target;
        $('nim-al-list').innerHTML = v.rows.length
            ? v.rows
                  .map(
                      (r) => `<li class="nim-al-row"><div class="nim-al-main"><b>${esc(r.alias)}</b><span class="nim-muted">${esc(r.from)} · ${esc(r.by)}</span></div>${
                          r.isName ? '<span class="nim-muted nim-al-fixed">在设置里改</span>' : `<button class="nim-btn sm danger-ghost" data-al-del="${esc(r.alias)}">不换这个</button>`
                      }</li>`,
                  )
                  .join('')
            : `<li class="nim-empty">还没有称呼。${State.engine ? '' : '开始处理后，'}AI 每处理一层会把认出来的主角称呼加到这里，也可以在下面手动加。</li>`;
        $('nim-al-off-box').hidden = !aliasUi.off.length;
        $('nim-al-off').innerHTML = aliasUi.off.map((a) => `<li class="nim-al-row off"><div class="nim-al-main"><b>${esc(a)}</b><span class="nim-muted">照原样保留，AI 再报也不收</span></div><button class="nim-btn sm" data-al-back="${esc(a)}">恢复替换</button></li>`).join('');
        $('nim-al-gen-box').hidden = !v.generic.length;
        $('nim-al-gen').innerHTML = v.generic.map((a) => `<button class="nim-chip" data-al-force="${esc(a)}" title="点一下改成也要换">${esc(a)}</button>`).join('');
    }

    function aliasEditOp(kind, a) {
        const t = String(a || '').trim();
        if (!t) return;
        const drop = (list) => list.filter((x) => x !== t);
        if (kind === 'del') {
            aliasUi.mine = drop(aliasUi.mine);
            aliasUi.off = [...drop(aliasUi.off), t];
        } else {
            // 恢复、手动加、通用称谓也要换：都放进「你填的」，这样身份称谓也照你说的换
            aliasUi.off = drop(aliasUi.off);
            aliasUi.mine = [...drop(aliasUi.mine), t];
        }
        renderAliasEdit();
    }

    function saveAliasEdit() {
        const pending = $('nim-al-add').value.trim();
        if (pending) aliasEditOp('add', pending);
        const gone = aliasUi.off.filter((a) => !aliasUi.opened.includes(a));
        State.settings.protagonistAliases = [...aliasUi.mine];
        State.settings.aliasBlacklist = [...aliasUi.off];
        fillFields();
        collectFields();
        $('nim-al').hidden = true;
        const e = State.engine;
        // 已经处理过的层里，AI 可能已经把这些称呼写成 {{user}} 了，那部分不会自己变回去：把原文里有这些称呼的层列出来
        let hit = [];
        if (gone.length && e) {
            hit = e.layers
                .map((l, i) => i)
                .filter((i) => e.results[i] && e.results[i].status === 'done' && (e.layers[i].paras || []).some((p) => gone.some((a) => String((p && p.text) || p || '').includes(a))));
        }
        log(`主角称呼清单已保存：会换 ${aliasView(aliasUi.mine, aliasUi.off).rows.length} 个${gone.length ? `，新增不换 ${gone.map((a) => `「${a}」`).join('、')}` : ''}${hit.length ? `；已处理的层里原文出现过它们的有第 ${hit.slice(0, 30).map((i) => i + 1).join('、')}${hit.length > 30 ? ' 等' : ''} 层（共 ${hit.length} 层），这些层里 AI 已经写成替换名的地方要重做该层才会变回来` : ''}`);
        toast(hit.length ? `已保存。后面的层和程序替换马上按新的来；已处理的 ${hit.length} 层里 AI 已经换掉的地方要重做才变回来，层号见日志` : '称呼清单已保存，后面的层和导出按新的来', hit.length ? 'warning' : 'success');
        renderAll();
    }

    function bindAliasEdit() {
        const box = $('nim-al');
        if (!box) return;
        box.addEventListener('click', (ev) => {
            if (ev.target === box) return (box.hidden = true);
            const b = ev.target.closest('button');
            if (!b) return;
            if (b.dataset.alDel !== undefined) aliasEditOp('del', b.dataset.alDel);
            else if (b.dataset.alBack !== undefined) aliasEditOp('add', b.dataset.alBack);
            else if (b.dataset.alForce !== undefined) aliasEditOp('add', b.dataset.alForce);
            else if (b.dataset.al === 'add') {
                aliasEditOp('add', $('nim-al-add').value);
                $('nim-al-add').value = '';
            } else if (b.dataset.al === 'save') saveAliasEdit();
            else if (b.dataset.al === 'cancel') box.hidden = true;
        });
        box.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' && ev.target.id === 'nim-al-add') {
                ev.preventDefault();
                aliasEditOp('add', ev.target.value);
                ev.target.value = '';
            }
        });
    }

    function aliasHtml() {
        return `<div id="nim-al" class="nim-sheet" hidden><div class="nim-sheet-box" role="dialog" aria-label="主角称呼清单">
          <div class="nim-sheet-head"><b>主角称呼 <span id="nim-al-count" class="nim-muted"></span></b><button class="nim-icon-btn" data-al="cancel" title="关闭">✕</button></div>
          <div class="nim-sheet-body">
            <div class="nim-muted">这本书里，下面这些称呼指主角时会换成 <b id="nim-al-target"></b>。不想换的点「不换这个」：之后的层不再换它，AI 再报也不收，程序导出时也不换。已经处理过的层里 AI 已经写进正文的替换不会自己变回去，要重做那一层。</div>
            <ul id="nim-al-list" class="nim-gl-list"></ul>
            <div class="nim-row nim-al-addrow"><input id="nim-al-add" class="nim-input" placeholder="手动加一个要换的称呼" enterkeyhint="done"><button class="nim-btn sm" data-al="add">添加</button></div>
            <div id="nim-al-off-box" hidden><div class="nim-sub">不换的称呼</div><ul id="nim-al-off" class="nim-gl-list"></ul></div>
            <div id="nim-al-gen-box" hidden><div class="nim-sub">AI 报过、但属于通用称谓所以本来就不换的</div><div class="nim-muted">「主人」「少爷」「师兄」这类谁都能被这么叫。确实想换的点一下。</div><div id="nim-al-gen" class="nim-row nim-al-gen"></div></div>
          </div>
          <div class="nim-sheet-foot"><span class="nim-grow-sp"></span><button class="nim-btn" data-al="cancel">取消</button><button class="nim-btn primary" data-al="save">保存</button></div>
        </div></div>`;
    }

    // ============================================
    // 和原文不同的事实（剧情改写的账本）：看、改、删、加
    // ============================================

    const ledgerUi = { list: [], opened: [] };

    /** 账本的行：AI 在改写层报的事实（来自已处理的层）+ 用户手动加的（含还没生效的） */
    function currentLedgerRows() {
        const e = State.engine;
        let ai = [];
        try {
            if (e && e.layers.length) ai = ((e.finalState().divergence || {}).facts || []).filter((f) => !f.manual);
        } catch (err) {
            /* 还没分层 */
        }
        return [
            ...ai.map((f) => ({ text: f.text, from: f.layer + 1, ai: true, orig: f.text })),
            ...(State.ledgerManual || []).map((m) => ({ text: m.text, from: Number(m.from) || 0, ai: false })),
        ];
    }

    function nextLayerIndex() {
        const e = State.engine;
        if (!e) return 0;
        let n = 0;
        while (n < e.results.length && e.results[n] && e.results[n].status === 'done') n++;
        return n;
    }

    function openLedger() {
        ledgerUi.list = currentLedgerRows();
        ledgerUi.opened = ledgerUi.list.filter((r) => r.ai).map((r) => r.orig);
        renderLedgerEdit();
        $('nim-lg').hidden = false;
    }

    function renderLedgerEdit() {
        $('nim-lg-count').textContent = `共 ${ledgerUi.list.length} 条`;
        $('nim-lg-list').innerHTML = ledgerUi.list.length
            ? ledgerUi.list
                  .map(
                      (r, i) => `<li class="nim-lg-row">
                <textarea class="nim-input" rows="2" data-lg="${i}" data-f="text" placeholder="比如：林晚没有被送走，仍留在宗门">${esc(r.text)}</textarea>
                <div class="nim-row">
                  <span class="nim-muted">${r.ai ? `AI 在第 ${r.from} 层记下，第 ${r.from + 1} 层起生效` : '手动 · 从第'}</span>
                  ${r.ai ? '' : `<input class="nim-input nim-lg-from" type="number" min="1" data-lg="${i}" data-f="from" value="${r.from + 1}"><span class="nim-muted">层起生效</span>`}
                  <span class="nim-grow-sp"></span>
                  <button class="nim-icon-btn sm" data-lg-del="${i}" title="删除">✕</button>
                </div>
              </li>`,
                  )
                  .join('')
            : `<li class="nim-empty">还没有事实。剧情改写的层会让 AI 记下和原文不同的事实，也可以手动添加。</li>`;
    }

    /** 保存：AI 的事实删掉或改过的，原句记进 ledgerRemoved（之后 AI 再报也不收），改过的变成手动事实 */
    function saveLedgerEdit() {
        const rows = ledgerUi.list.map((r) => ({ ...r, text: String(r.text || '').trim() })).filter((r) => r.text);
        const keptAi = new Set(rows.filter((r) => r.ai && r.text === r.orig).map((r) => r.orig));
        const gone = ledgerUi.opened.filter((t) => !keptAi.has(t));
        const manual = rows
            .filter((r) => !r.ai || r.text !== r.orig)
            .map((r) => ({ from: Math.max(0, r.ai ? r.from : Number(r.from) || 0), text: r.text }));
        State.ledgerRemoved = [...new Set([...(State.ledgerRemoved || []).filter((t) => !keptAi.has(t)), ...gone])];
        State.ledgerManual = manual;
        $('nim-lg').hidden = true;
        log(`事实账本已保存：${rows.length} 条${gone.length ? `，删掉或改掉 AI 记的 ${gone.length} 条` : ''}`);
        toast('事实账本已保存，后面的层按新的来', 'success');
        saveProgress();
        renderAll();
    }

    function bindLedgerEdit() {
        const box = $('nim-lg');
        box.addEventListener('input', (ev) => {
            const i = ev.target.dataset.lg;
            if (i === undefined || !ledgerUi.list[i]) return;
            // 界面上的层号从 1 开始，存的从 0 开始
            if (ev.target.dataset.f === 'from') ledgerUi.list[i].from = Math.max(0, (parseInt(ev.target.value, 10) || 1) - 1);
            else ledgerUi.list[i].text = ev.target.value;
        });
        box.addEventListener('click', (ev) => {
            const b = ev.target.closest('button');
            if (ev.target === box) return ($('nim-lg').hidden = true);
            if (!b) return;
            if (b.dataset.lgDel !== undefined) {
                ledgerUi.list.splice(Number(b.dataset.lgDel), 1);
                renderLedgerEdit();
            } else if (b.dataset.lg === 'add') {
                ledgerUi.list.unshift({ text: '', from: nextLayerIndex(), ai: false });
                renderLedgerEdit();
                box.querySelector('[data-lg="0"][data-f="text"]')?.focus({ preventScroll: true });
            } else if (b.dataset.lg === 'save') saveLedgerEdit();
            else if (b.dataset.lg === 'cancel') $('nim-lg').hidden = true;
        });
    }

    function ledgerHtml() {
        return `<div id="nim-lg" class="nim-sheet" hidden><div class="nim-sheet-box" role="dialog" aria-label="和原文不同的事实">
          <div class="nim-sheet-head"><b>和原文不同的事实 <span id="nim-lg-count" class="nim-muted"></span></b><button class="nim-icon-btn" data-lg="cancel" title="关闭">✕</button></div>
          <div class="nim-sheet-body">
            <div class="nim-muted">剧情改写后成立的、和原文不一样的事实。每层都会全部发给 AI，接回原文后也照样遵守；后面原文和这些事实冲突时，那一层会自动改写。这里改的优先于 AI 记的，删掉的 AI 再报也不收。已经处理好的层不会变，后面的层按新的来。</div>
            <div class="nim-row"><button class="nim-btn sm" data-lg="add">添加事实</button></div>
            <ul id="nim-lg-list" class="nim-gl-list"></ul>
          </div>
          <div class="nim-sheet-foot"><span class="nim-grow-sp"></span><button class="nim-btn" data-lg="cancel">取消</button><button class="nim-btn primary" data-lg="save">保存</button></div>
        </div></div>`;
    }

    // ============================================
    // 剧情地图：正式改写前先摸清每层讲了什么，再定怎么改
    // ============================================

    const PM = window.NovelImporterPlotMap;
    const mapUi = { stats: null, statsKey: '', openVol: new Set([0]), openLayer: null, filter: 'all', char: '', brief: false, suggChanged: false, editOpen: false, scan: null, busy: '', busyCtl: null, live: new Map(), liveDone: new Set() };

    function mapEngine() {
        const e = State.engine;
        return e && e.layers && e.layers.length ? e : null;
    }

    function savePlan() {
        saveProgress();
    }

    /** 换书时清空剧情地图（含正在跑的扫描）和既成事实 */
    function resetBookPlan() {
        if (mapUi.scan) mapUi.scan.ctl.abort();
        State.plan = PM.normalizePlan(null);
        State.ledgerManual = [];
        State.ledgerRemoved = [];
        Object.assign(mapUi, { stats: null, statsKey: '', openVol: new Set([0]), openLayer: null, char: '' });
        mapUi.live.clear();
        fillMapFields();
    }

    function mapNames() {
        return PM.parseNameList(State.plan.names);
    }

    function chapterTest() {
        const re = C.safeRegex(State.settings.chapterRegex || C.DEFAULT_CHAPTER_REGEX);
        return (t) => C.isChapterTitle(t, re);
    }

    /** 免费统计按人物名单、关键词、分层缓存；有变化才重算 */
    function mapStats() {
        const e = mapEngine();
        if (!e) return null;
        const key = [e.layers.length, e.layers[0].paras.length, State.plan.names, State.plan.keywords, State.settings.chapterRegex].join('|');
        if (mapUi.statsKey !== key) {
            mapUi.stats = PM.analyze(e.layers, { names: mapNames(), keywords: PM.parseWordList(State.plan.keywords), isChapterTitle: chapterTest() });
            mapUi.statsKey = key;
        }
        return mapUi.stats;
    }

    function ledgerFacts() {
        try {
            return (State.engine.finalState().divergence || {}).facts || [];
        } catch (err) {
            return [];
        }
    }

    /** 剧情地图里展开第 i 层并滚过去；被筛选藏住了就先清掉筛选 */
    function scrollParentOf(el) {
        for (let p = el.parentElement; p; p = p.parentElement) {
            const o = getComputedStyle(p).overflowY;
            if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p;
        }
        return document.scrollingElement || document.documentElement;
    }

    /** anchor：{dir, top} 点「上一层 / 下一层」时，让新层的同一个按钮停在手指原来的位置 */
    function revealMapLayer(i, anchor = null) {
        mapUi.openVol.add(volOf(i));
        mapUi.openLayer = i;
        renderMap();
        let row = document.querySelector(`#nim-map [data-map-row="${i}"]`);
        if (!row) {
            mapUi.filter = 'all';
            mapUi.char = '';
            renderMap();
            row = document.querySelector(`#nim-map [data-map-row="${i}"]`);
        }
        if (!row) return;
        requestAnimationFrame(() => {
            row.scrollIntoView({ block: 'start' });
            const btn = anchor && row.querySelector(`.nim-map-nav [data-dir="${anchor.dir}"]`);
            if (btn) {
                const box = scrollParentOf(row);
                const boxTop = box === document.scrollingElement || box === document.documentElement ? 0 : box.getBoundingClientRect().top;
                // 按钮挪回原位；这样会把这层开头顶出屏幕的话，还是从这层开头看
                const delta = btn.getBoundingClientRect().top - anchor.top;
                if (row.getBoundingClientRect().top - delta >= boxTop) box.scrollTop += delta;
            }
            row.classList.remove('nim-flash');
            void row.offsetWidth;
            row.classList.add('nim-flash');
        });
    }

    function volOf(i) {
        return Math.floor(i / State.plan.volumeSize);
    }

    /** 一层的标签：统计、扫描、规划、处理进度 */
    function mapChips(i, row, lp, conflicts) {
        const e = State.engine;
        const r = e.results[i];
        const out = [];
        if (r && r.status === 'done') out.push(`<span class="nim-tag">${r.skipped ? '已跳过' : '已处理'}</span>`);
        if (lp.bookmark) out.push('<span class="nim-tag orange">★ 书签</span>');
        if (lp.todo) out.push('<span class="nim-tag orange">待决定</span>');
        if (PM.hasRewritePlan(lp)) out.push('<span class="nim-tag violet">改写</span>');
        if (lp.resume) out.push('<span class="nim-tag violet">接回</span>');
        if (lp.skip) out.push('<span class="nim-tag">跳过</span>');
        if (lp.scanError) out.push('<span class="nim-tag red">上次扫描失败</span>');
        if (PM.scanNotChinese(lp.scan)) out.push('<span class="nim-tag orange">总结没翻成中文</span>');
        if (lp.scan && lp.scan.toxic.length) out.push(`<span class="nim-tag red">雷点 ${esc(lp.scan.toxic.map((t) => t.rule).join('、'))}</span>`);
        if (row && row.hot) out.push(`<span class="nim-tag red">关键词 ${row.keywordTotal}</span>`);
        if (conflicts[i]) out.push('<span class="nim-tag orange">可能和事实冲突</span>');
        if (row && row.newNames.length) out.push(`<span class="nim-tag blue">新：${esc(row.newNames.join('、'))}</span>`);
        if (row && row.odd.length) out.push(`<span class="nim-tag orange">${row.odd.map((c) => (c.flag === 'short' ? '短章' : '长章')).join(' ')}</span>`);
        if (row) out.push(`<span class="nim-tag">${row.pace}</span>`);
        if (lp.scan) for (const t of lp.scan.tags) out.push(`<span class="nim-tag">${esc(t)}</span>`);
        return out.join('');
    }

    function mapMatches(i, row, lp, conflicts) {
        const f = mapUi.filter;
        if (mapUi.char) {
            const n = (row && row.names[mapUi.char]) || 0;
            const inScan = lp.scan && lp.scan.characters.includes(mapUi.char);
            if (!n && !inScan) return false;
        }
        if (f === 'all') return true;
        if (f === 'toxic') return !!((lp.scan && lp.scan.toxic.length) || (row && row.hot));
        if (f === 'plan') return PM.hasRewritePlan(lp) || lp.resume || lp.skip;
        if (f === 'mark') return lp.bookmark || lp.todo;
        if (f === 'conflict') return !!conflicts[i];
        if (f === 'new') return !!(row && row.newNames.length);
        if (f === 'unscanned') return !lp.scan || !!lp.scanError;
        return true;
    }

    function layerTitle(i, row, lp) {
        const r = State.engine.results[i];
        if (lp.scan && lp.scan.oneLine) return lp.scan.oneLine;
        if (r && r.status === 'done' && r.parsed && r.parsed.title && !r.skipped) return r.parsed.title;
        if (row && row.chapters.length) return row.chapters.slice(0, 2).join(' / ') + (row.chapters.length > 2 ? ` 等 ${row.chapters.length} 章` : '');
        return '（无章节标题）';
    }

    function topNames(row, n = 4) {
        return Object.entries((row && row.names) || {})
            .sort((a, b) => b[1] - a[1])
            .slice(0, n)
            .map(([k, v]) => `${esc(k)} ${v}`)
            .join(' · ');
    }

    function renderMap() {
        renderScanState(); // 里面会画底栏，也刷新「重扫没翻成中文」按钮
        const box = $('nim-map');
        if (!box) return;
        const e = mapEngine();
        const strip = $('nim-map-strip');
        if (!e) {
            if (strip) strip.innerHTML = '';
            box.innerHTML = '<div class="nim-empty">先在「总览」页选一本小说，分好层以后这里会显示全书的剧情地图。</div>';
            return;
        }
        if (strip) strip.innerHTML = stripHtml(e, State.plan);
        const stats = mapStats();
        const plan = State.plan;
        const conflicts = PM.conflictHints(stats.rows, ledgerFacts(), mapNames());
        const n = e.layers.length;
        const vols = Math.ceil(n / plan.volumeSize);
        const scanned = e.layers.filter((l) => PM.layerPlan(plan, l.index).scan).length;
        // 还没扫过：把「预扫描」那张卡片摊开；扫过了就收着，把地方让给地图
        const tools = $('nim-sec-map-tools');
        if (tools && !tools.dataset.init) {
            tools.dataset.init = '1';
            tools.open = scanned === 0;
        }
        const planned = Object.keys(plan.layers).filter((k) => {
            const lp = PM.layerPlan(plan, k);
            return PM.hasRewritePlan(lp) || lp.resume || lp.skip;
        }).length;

        // C9 卷纲卡片（手机上横着滑）
        const cards = [];
        for (let v = 0; v < vols; v++) {
            const from = v * plan.volumeSize;
            const to = Math.min(n, from + plan.volumeSize) - 1;
            let tox = 0;
            let hot = 0;
            let pl = 0;
            const lines = [];
            for (let i = from; i <= to; i++) {
                const lp = PM.layerPlan(plan, i);
                if (lp.scan && lp.scan.toxic.length) tox++;
                if (stats.rows[i] && stats.rows[i].hot) hot++;
                if (PM.hasRewritePlan(lp)) pl++;
                if (lp.scan && lp.scan.oneLine && lines.length < 3) lines.push(lp.scan.oneLine);
            }
            cards.push(`<button class="nim-vol-card ${mapUi.openVol.has(v) ? 'on' : ''}" data-map-vol="${v}">
                <b>第 ${v + 1} 卷</b><span class="nim-muted">第 ${from + 1}–${to + 1} 层</span>
                <span class="nim-vol-lines">${lines.length ? lines.map(esc).join('；') : '还没扫描'}</span>
                <span>${tox ? `<span class="nim-tag red">雷点 ${tox}</span>` : ''}${hot ? `<span class="nim-tag red">关键词 ${hot}</span>` : ''}${pl ? `<span class="nim-tag violet">改写 ${pl}</span>` : ''}</span>
              </button>`);
        }

        const filters = [
            ['all', '全部'],
            ['toxic', '雷点和关键词'],
            ['plan', '有改写安排'],
            ['mark', '书签和待决定'],
            ['conflict', '可能冲突'],
            ['new', '新角色'],
            ['unscanned', '没扫或失败'],
        ];
        const names = mapNames();
        let body = '';
        for (let v = 0; v < vols; v++) {
            const from = v * plan.volumeSize;
            const to = Math.min(n, from + plan.volumeSize) - 1;
            const open = mapUi.openVol.has(v) || mapUi.filter !== 'all' || mapUi.char || mapUi.brief;
            let rows = '';
            if (open) {
                for (let i = from; i <= to; i++) {
                    const row = stats.rows[i];
                    const lp = PM.layerPlan(plan, i);
                    if (!mapMatches(i, row, lp, conflicts)) continue;
                    rows += `<li class="nim-map-row ${mapUi.openLayer === i ? 'open' : ''}" data-map-row="${i}">
                        <button class="nim-map-head" data-map-act="toggle" data-i="${i}">
                          <span class="nim-map-no">${i + 1}</span>
                          <span class="nim-map-main"><span class="nim-map-title">${esc(layerTitle(i, row, lp))}</span><span class="nim-map-chips">${mapChips(i, row, lp, conflicts)}</span>${row && Object.keys(row.names).length ? `<span class="nim-muted">${topNames(row)}</span>` : ''}</span>
                        </button>
                        ${mapUi.brief && mapUi.openLayer !== i && lp.scan && lp.scan.summary ? `<div class="nim-map-brief" data-map-act="toggle" data-i="${i}">${esc(lp.scan.summary)}</div>` : ''}
                        ${mapUi.openLayer === i ? layerDetailHtml(i, row, lp, conflicts) : ''}
                      </li>`;
                }
                if (!rows) continue;
            }
            body += `<section class="nim-map-vol"><button class="nim-map-volhead" data-map-vol="${v}"><b>${open ? '▾' : '▸'} 第 ${v + 1} 卷</b><span class="nim-muted">第 ${from + 1}–${to + 1} 层</span></button>${open ? `<ul class="nim-map-list">${rows}</ul>` : ''}</section>`;
        }

        const ov = plan.overall;
        const overallHtml = ov
            ? `<div class="nim-sub">整体改写方案</div><div class="nim-map-overall">
                ${ov.request ? `<div class="nim-muted">你的要求：${esc(ov.request)}</div>` : ''}
                ${ov.fromLayer ? `<div class="nim-muted">范围：只从第 ${ov.fromLayer + 1} 层开始出改写点</div>` : ''}
                ${ov.idea ? `<div>${esc(ov.idea)}</div>` : ''}
                ${ov.facts && ov.facts.length ? `<div class="nim-sub">新设定（全书生效）</div><ul>${ov.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
                <div class="nim-row">${ov.facts && ov.facts.length ? `<button class="nim-btn sm ${ov.applied ? '' : 'primary'}" data-map-act="overall-facts" ${ov.applied ? 'disabled' : ''}>${ov.applied ? '新设定已加进事实账本' : '把新设定加进事实账本'}</button>` : ''}${ov.applied ? '<button class="nim-btn sm" data-map-act="ledger-open">看事实账本</button>' : ''}<button class="nim-btn sm ghost" data-map-act="overall-drop">不要这个方案</button><button class="nim-btn sm ghost" data-map-act="clear-instr">清空各层改写指令</button></div>
                ${ov.rounds && ov.rounds.length ? `<details class="nim-fold nim-subfold"><summary>已按你的意见改了 ${ov.rounds.length} 轮</summary><ol>${ov.rounds.map((f) => `<li>${esc(f)}</li>`).join('')}</ol></details>` : ''}
                <div class="nim-field nim-mt"><label>对这个方案的意见（AI 按意见接着改）</label>
                  <textarea id="nim-map-overall-fb" class="nim-input nim-textarea" rows="3" placeholder="比如：沙耶香和主角的关系保留主仆，但要是她自愿的；第 3 层的改法太突兀，换个过渡">${esc(mapUi.overallFb || '')}</textarea>
                  <div class="nim-row"><button class="nim-btn sm" data-map-act="overall-revise">按意见改方案</button><span class="nim-muted">改写点会换成新的一版；再采用时，上一版写进各层的改写指令会先撤掉</span></div></div>
              </div>`
            : '';
        // 按意见改过方案：和上一版对比，改过的、新增的换颜色
        const diff = ov && ov.diff && ov.diff.marks ? ov.diff : null;
        const markOf = (s) => (diff && diff.marks[PM.pointKey(s)]) || null;
        const resumeText = (s) => (s.resume !== null && s.resume !== undefined ? ` → 第 ${s.resume + 1} 层接回` : '');
        const diffBar = diff
            ? (() => {
                  const live = plan.suggestions.map(markOf);
                  const ch = live.filter((m) => m && m.kind === 'changed').length;
                  const nw = live.filter((m) => m && m.kind === 'new').length;
                  const same = plan.suggestions.length - ch - nw;
                  const rm = diff.removed || [];
                  return `<div class="nim-sugg-diff"><span>这一版对比上一版：<span class="nim-tag orange">改过 ${ch}</span> <span class="nim-tag blue">新增 ${nw}</span> <span class="nim-tag">没变 ${same}</span>${rm.length ? ` <span class="nim-tag red">去掉 ${rm.length}</span>` : ''}</span>${ch + nw ? `<button class="nim-chip ${mapUi.suggChanged ? 'on' : ''}" data-map-act="sugg-changed">只看改过和新增的</button>` : ''}
                    ${rm.length ? `<details class="nim-fold nim-subfold"><summary>上一版有、这一版去掉的 ${rm.length} 条</summary><ul>${rm.map((o) => `<li>第 ${o.layer + 1} 层${resumeText(o)}：${esc(o.change)}</li>`).join('')}</ul></details>` : ''}</div>`;
              })()
            : '';
        const sg = plan.suggestions.length
            ? `<div class="nim-sub">AI 提议的改写点（${plan.suggestions.length} 条）<button class="nim-btn xs" data-map-act="sugg-all">全部采用</button> <button class="nim-btn xs ghost" data-map-act="sugg-none">全部不采用</button></div>${diffBar}<ul class="nim-map-sugg">${plan.suggestions
                  .map((s, k) => {
                      const m = markOf(s);
                      const kind = m ? m.kind : '';
                      if (mapUi.suggChanged && kind !== 'changed' && kind !== 'new') return '';
                      const tag = kind === 'changed' ? ' <span class="nim-tag orange">改过</span>' : kind === 'new' ? ' <span class="nim-tag blue">新增</span>' : '';
                      const was =
                          kind === 'changed' && m.old
                              ? `<details class="nim-sugg-old"><summary>上一版怎么写的</summary>${resumeText(m.old) !== resumeText(s) ? `<div class="nim-muted">接回：${m.old.resume !== null && m.old.resume !== undefined ? `第 ${m.old.resume + 1} 层` : '不接回'}</div>` : ''}${String(m.old.reason || '') !== String(s.reason || '') ? `<div class="nim-muted">${esc(m.old.reason)}</div>` : ''}<div>${esc(m.old.change)}</div></details>`
                              : '';
                      return `<li class="${kind === 'changed' || kind === 'new' ? `nim-sugg-${kind}` : ''}"><b>第 ${s.layer + 1} 层${resumeText(s)}</b>${tag}<div class="nim-muted">${esc(s.reason)}</div><div>${esc(s.change)}</div>${was}
                        <div class="nim-row"><button class="nim-btn sm" data-map-act="sugg-take" data-k="${k}">采用</button><button class="nim-btn sm ghost" data-map-act="sugg-go" data-k="${k}">看这层</button><button class="nim-btn sm ghost" data-map-act="sugg-drop" data-k="${k}">不要</button></div>
                        ${ov ? `<textarea class="nim-input nim-textarea nim-sugg-fb" rows="2" data-point-fb="${esc(PM.pointKey(s))}" placeholder="这层的改法哪里不行、想怎么改（不填就是没意见）">${esc((ov.pointFb || {})[PM.pointKey(s)] || '')}</textarea>` : ''}</li>`;
                  })
                  .join('')}</ul>${ov ? `<div class="nim-row nim-sugg-foot"><button class="nim-btn primary" data-map-act="overall-revise">按意见改方案</button><span class="nim-muted" id="nim-fb-count">${fbCountText()}</span></div>` : ''}`
            : '';

        box.innerHTML = `
          <div class="nim-map-summary">共 ${n} 层 · 已扫描 ${scanned} 层 · 有改写安排 ${planned} 层${ledgerFacts().length ? ` · 账本 ${ledgerFacts().length} 条事实` : ''}${heroLine()}</div>
          <div class="nim-vol-cards">${cards.join('')}</div>
          ${overallHtml}
          ${sg}
          ${scanned ? '<div class="nim-row"><button class="nim-btn sm" data-map-act="digest-copy">复制全书原剧情</button><button class="nim-btn sm ghost" data-map-act="digest-file">导出为文件</button><span class="nim-muted">预扫描的每层剧情，拿去单独问 AI</span></div>' : ''}
          <div class="nim-row nim-map-filters"><button class="nim-chip ${mapUi.brief ? 'on' : ''}" data-map-act="brief">只看大纲</button>${filters.map(([k, t]) => `<button class="nim-chip ${mapUi.filter === k ? 'on' : ''}" data-map-filter="${k}">${t}</button>`).join('')}
            <select id="nim-map-char" class="nim-input nim-map-char"><option value="">所有人物</option>${names.map((x) => `<option ${mapUi.char === x.name ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>
          ${body || '<div class="nim-empty">这个筛选下没有层</div>'}`;
        renderMapStatsBox();
    }

    /** 全书一眼看完：一层一格，颜色是状态，点一格跳到那层 */
    function stripHtml(e, plan) {
        const n = e.layers.length;
        const results = (State.engine && State.engine.results) || [];
        const count = { plan: 0, tox: 0, done: 0, todo: 0 };
        let cells = '';
        for (let i = 0; i < n; i++) {
            const lp = PM.layerPlan(plan, i);
            const r = results[i];
            const k = PM.hasRewritePlan(lp) || lp.resume || lp.skip ? 'plan' : lp.scan && lp.scan.toxic && lp.scan.toxic.length ? 'tox' : r && r.status === 'done' ? 'done' : 'todo';
            count[k]++;
            cells += `<button class="nim-cell ${k}${mapUi.openLayer === i ? ' cur' : ''}" data-map-cell="${i}" title="第 ${i + 1} 层" aria-label="第 ${i + 1} 层"></button>`;
        }
        const lg = (k, t) => `<span class="nim-strip-lg"><i class="nim-cell ${k}"></i>${t} ${count[k]}</span>`;
        return `<div class="nim-strip-box"><div class="nim-strip-head"><b>全书一眼看完</b><span class="nim-muted">一格一层，点一格跳过去</span></div><div class="nim-strip${n > 400 ? ' dense' : ''}">${cells}</div><div class="nim-strip-legend">${lg('done', '已处理')}${lg('todo', '没处理')}${lg('tox', '雷点')}${lg('plan', '有安排')}</div></div>`;
    }

    function layerDetailHtml(i, row, lp, conflicts) {
        const e = State.engine;
        const r = e.results[i];
        const s = lp.scan;
        const after = r && r.status === 'done' && !r.skipped ? r.parsed.summary : '';
        const pairs = Object.entries((row && row.pairs) || {})
            .sort((a, b) => b[1] - a[1])
            .slice(0, 6)
            .map(([k, v]) => `${esc(k.replace('|', ' + '))} ${v}`)
            .join(' · ');
        // 有安排就默认展开改写工具，没有就收起，免得往下滑好久才到下一层
        const planBits = [lp.instruction && '指令', lp.outline && '新大纲', lp.outlines.length && '候选大纲', lp.insert && '插入', lp.note && '备注', lp.bookmark && '书签', lp.todo && '待决定', lp.resume && '接回', lp.condense && '压缩', lp.skip && '跳过'].filter(Boolean);
        const editOpen = mapUi.editOpen || planBits.length > 0;
        const tpl = mapTemplates().map((t, k) => `<option value="${k}">${esc(t.length > 30 ? t.slice(0, 30) + '…' : t)}</option>`).join('');
        const outlines = lp.outlines.length
            ? `<div class="nim-sub">候选新大纲（选一个）</div>${lp.outlines
                  .map(
                      (o, k) => `<div class="nim-map-outline"><b>${esc(o.name || `方案 ${k + 1}`)}</b>${Object.entries(o.layers)
                          .map(([li, t]) => `<div><span class="nim-muted">第 ${Number(li) + 1} 层：</span>${esc(t)}</div>`)
                          .join('')}<button class="nim-btn sm" data-map-act="outline-pick" data-i="${i}" data-k="${k}">用这个方案</button></div>`,
                  )
                  .join('')}`
            : '';
        return `<div class="nim-map-detail">
            ${row && row.chapters.length ? `<div class="nim-muted">章节：${esc(row.chapters.join(' / '))}</div>` : ''}
            ${row && row.odd.length ? `<div class="nim-muted">长度异常：${row.odd.map((c) => `${esc(c.title)} ${c.chars} 字（${c.flag === 'short' ? '偏短' : '偏长'}）`).join('；')}</div>` : ''}
            ${row ? `<div class="nim-muted">出场：${topNames(row, 10) || '（名单里的人物都没出场）'}${pairs ? `<br>同场：${pairs}` : ''}<br>关键词：${Object.entries(row.keywords).map(([k, v]) => `${esc(k)} ${v}`).join(' · ') || '无'} · 对话 ${row.dialogue}% · 节奏 ${row.pace}</div>` : ''}
            ${conflicts[i] ? `<div class="nim-alert warn">后面原文又写到账本里的人：${conflicts[i].map((c) => `${esc(c.names.join('、'))}（${esc(c.fact)}）`).join('；')}。处理这层时会按账本改，留意看。</div>` : ''}
            ${lp.scanError ? `<div class="nim-alert warn">上次扫描失败：${esc(lp.scanError)}${s ? '。下面是更早一次扫描的结果。' : ''}</div>` : ''}
            ${s ? `<div class="nim-sub">原剧情（预扫描）</div><div>${esc(s.summary || s.oneLine)}</div>${s.relations.length ? `<div class="nim-muted">关系变化：${s.relations.map((x) => `${esc(x.a)}${x.b ? ' 和 ' + esc(x.b) : ''} ${esc(x.change)}`).join('；')}</div>` : ''}${s.toxic.length ? `<div class="nim-alert warn">${s.toxic.map((t) => `${esc(t.rule)}${t.who ? `（${esc(t.who)}）` : ''}：${esc(t.evidence)}`).join('<br>')}</div>` : ''}` : '<div class="nim-muted">还没预扫描。</div>'}
            ${after ? `<div class="nim-sub">改写后（已处理）</div><div>${esc(after)}</div>` : ''}
            <div class="nim-row">
              <button class="nim-btn sm" data-map-act="source" data-i="${i}">看原文</button>
              <button class="nim-btn sm" data-map-act="scan-one" data-i="${i}">${s ? '重新扫描这层' : '扫描这层'}</button>
              ${lp.scanError ? `<button class="nim-btn sm" data-map-act="scan-one-preset" data-i="${i}">套预设重扫这层</button>` : ''}
              <button class="nim-btn sm" data-map-act="goto-run" data-i="${i}">去处理页</button>
            </div>
            <details class="nim-fold nim-subfold nim-map-edit" ${editOpen ? 'open' : ''}><summary>改写安排${planBits.length ? `（${planBits.join('、')}）` : '（书签、改写指令、新大纲、插入剧情、备注）'}</summary>
            <div class="nim-row">
              <label class="nim-check"><input type="checkbox" data-map-flag="bookmark" data-i="${i}" ${lp.bookmark ? 'checked' : ''}><span class="nim-switch"></span><span>书签</span></label>
              <label class="nim-check"><input type="checkbox" data-map-flag="todo" data-i="${i}" ${lp.todo ? 'checked' : ''}><span class="nim-switch"></span><span>待决定</span></label>
              <label class="nim-check"><input type="checkbox" data-map-flag="resume" data-i="${i}" ${lp.resume ? 'checked' : ''}><span class="nim-switch"></span><span>从这层接回原文</span></label>
              <label class="nim-check"><input type="checkbox" data-map-flag="condense" data-i="${i}" ${lp.condense ? 'checked' : ''}><span class="nim-switch"></span><span>水章压缩</span></label>
              <label class="nim-check"><input type="checkbox" data-map-flag="skip" data-i="${i}" ${lp.skip ? 'checked' : ''}><span class="nim-switch"></span><span>跳过这层</span></label>
            </div>
            <div class="nim-field"><label>这层的改写指令 <select class="nim-input nim-map-tpl" data-map-tpl="${i}"><option value="">套用模板…</option>${tpl}</select></label>
              <textarea class="nim-input nim-textarea" rows="3" data-map-text="instruction" data-i="${i}" placeholder="比如：这里女主没被送走，改成男主出手拦下">${esc(lp.instruction)}</textarea></div>
            <div class="nim-field"><label>新大纲（定下来以后改写按它写）</label>
              <textarea class="nim-input nim-textarea" rows="3" data-map-text="outline" data-i="${i}" placeholder="可以自己写，也可以按指令让 AI 出">${esc(lp.outline)}</textarea>
              <div class="nim-row"><button class="nim-btn sm" data-map-act="outline" data-i="${i}">按指令出新大纲</button><span class="nim-muted">到下一个「接回原文」的层为止，方案数在上面设置</span></div></div>
            ${outlines}
            <div class="nim-field"><label>在这层后面插一段自创剧情</label>
              <textarea class="nim-input nim-textarea" rows="2" data-map-text="insert" data-i="${i}" placeholder="比如：加一段男主和女主月下谈心">${esc(lp.insert)}</textarea></div>
            <div class="nim-field"><label>备注</label><input class="nim-input" data-map-text="note" data-i="${i}" value="${esc(lp.note)}"></div>
            </details>
            <div class="nim-row nim-map-nav">
              <button class="nim-btn sm ghost" data-map-act="nav" data-dir="prev" data-i="${i - 1}" ${i > 0 ? '' : 'disabled'}>↑ 上一层</button>
              <button class="nim-btn sm ghost" data-map-act="toggle" data-i="${i}">收起</button>
              <button class="nim-btn sm ghost" data-map-act="nav" data-dir="next" data-i="${i + 1}" ${i + 1 < e.layers.length ? '' : 'disabled'}>下一层 ↓</button>
            </div>
          </div>`;
    }

    function renderMapStatsBox() {
        const box = $('nim-map-stats');
        if (!box) return;
        const stats = mapStats();
        if (!stats) return (box.innerHTML = '');
        const plan = State.plan;
        const names = stats.names.slice(0, 12);
        const vols = Math.ceil(stats.rows.length / plan.volumeSize);
        // A2 出场热力图：人物 × 卷
        const grid = names.length
            ? (() => {
                  const cells = names.map((nm) => {
                      const per = [];
                      for (let v = 0; v < vols; v++) {
                          let c = 0;
                          for (let i = v * plan.volumeSize; i < Math.min(stats.rows.length, (v + 1) * plan.volumeSize); i++) c += stats.rows[i].names[nm] || 0;
                          per.push(c);
                      }
                      return per;
                  });
                  const max = Math.max(1, ...cells.flat());
                  return `<div class="nim-heat-wrap"><table class="nim-heat"><tr><th></th>${Array.from({ length: vols }, (_, v) => `<th>${v + 1}</th>`).join('')}</tr>${names
                      .map((nm, a) => `<tr><th>${esc(nm)}</th>${cells[a].map((c) => `<td style="--h:${(c / max).toFixed(2)}" title="${c}">${c || ''}</td>`).join('')}</tr>`)
                      .join('')}</table></div><div class="nim-muted">每格是这个人物在这一卷出现的次数，颜色越深越多；看哪段消失、哪段集中出场。</div>`;
              })()
            : '<div class="nim-muted">先填人物名单（或点「从原文猜人名」），这里会显示每个人在各卷的出场次数。</div>';
        const pairs = stats.pairs.slice(0, 12).map((p) => `${esc(p.a)} + ${esc(p.b)} ${p.count}`).join(' · ');
        const odd = stats.chapters.filter((c) => c.flag);
        box.innerHTML = `${grid}
          ${pairs ? `<div class="nim-sub">人名共现（同一段里一起出现的次数）</div><div class="nim-muted">${pairs}</div>` : ''}
          <div class="nim-sub">章节</div><div class="nim-muted">共 ${stats.chapters.length} 章，中位数 ${Math.round(stats.medianChapter)} 字；偏短 ${odd.filter((c) => c.flag === 'short').length} 章，偏长 ${odd.filter((c) => c.flag === 'long').length} 章（在地图里标出）</div>`;
    }

    function mapTemplates() {
        const t = State.settings.mapTemplates;
        return Array.isArray(t) && t.length ? t : PM.DEFAULT_TEMPLATES;
    }

    function setPlanField(i, patch) {
        State.plan = PM.setLayerPlan(State.plan, i, patch);
        savePlan();
    }

    function guessNamesIntoList() {
        const e = mapEngine();
        if (!e) return toast('先选一本小说', 'warning');
        const have = new Set(mapNames().flatMap((n) => n.aliases));
        // 世界书里的角色名也收进来
        let wbNames = [];
        try {
            const wb = e.finalState().worldbook || {};
            wbNames = Object.keys(wb['角色'] || wb['人物'] || {});
        } catch (err) {
            /* 没有 */
        }
        const guessed = PM.guessNames(e.layers).map((x) => x.name);
        const add = [...new Set([...wbNames, ...guessed])].filter((x) => x && !have.has(x) && x !== '{{user}}');
        if (!add.length) return toast('没有猜到新的人名', 'info');
        State.plan = { ...State.plan, names: [State.plan.names.trim(), ...add].filter(Boolean).join('\n') };
        $('nim-map-names').value = State.plan.names;
        savePlan();
        renderMap();
        toast(`加了 ${add.length} 个名字，删掉猜错的就行`, 'success');
    }

    /** 把预扫描出的人物收进人物名单（已有的叫法不重复加），返回加了几个 */
    function addNamesFromScan(manual = false) {
        const e = mapEngine();
        if (!e) return 0;
        const scans = e.layers.map((l) => PM.layerPlan(State.plan, l.index).scan).filter(Boolean);
        const hero = [C.protagonistOf(State.settings, null), State.plan.hero, '{{user}}', '主角', '我'];
        const r = PM.mergeScanNames(State.plan.names, scans, hero);
        if (!r.added && !r.extended) {
            if (manual) toast(scans.length ? '扫描结果里的人物都已经在名单里了' : '还没有扫描结果', 'info');
            return 0;
        }
        State.plan = { ...State.plan, names: r.text };
        if ($('nim-map-names')) $('nim-map-names').value = State.plan.names;
        savePlan();
        if (manual) {
            renderMap();
            toast(`${r.added ? `加了 ${r.added} 个人。` : ''}${r.extended ? `${r.extended} 个人补上了原文写法。` : ''}同一个人的不同叫法可以合成一行，用 / 隔开`, 'success');
        }
        return r.added;
    }

    // --------- 预扫描（B1 G5 C5，F1 F2 F3 F6）---------

    function scanModelInfo() {
        const s = State.settings;
        return {
            endpoint: (s.mapScanEndpoint || '').trim() || s.apiEndpoint,
            key: (s.mapScanKey || '').trim() || s.apiKey,
            model: (s.mapScanModel || '').trim() || s.apiModel,
        };
    }

    let sideUsageOk = true;

    /** 预扫描、提议、出大纲用的请求：流式，onChunk(delta, full) 拿实时输出；不占主流程的停止按钮，超时按多久没收到新数据算 */
    /** 剧情地图请求的输出上限：设置里「最大输出 tokens」更大就用设置的，免得整体方案、提议这些长输出被截断 */
    function sideMaxTokens(def) {
        return Math.max(def, Number(State.settings.maxTokens) || 0);
    }

    async function callSideAPI(prompt, { signal, maxTokens = 2000, onChunk, messages } = {}) {
        const m = scanModelInfo();
        const h = { 'Content-Type': 'application/json' };
        if (m.key) h.Authorization = `Bearer ${m.key}`;
        const timeout = Number(State.settings.apiTimeout) || 300000;
        const kept = KeepAlive.acquire();
        try {
            return await callSideAPIWith(m, h, timeout, prompt, { signal, maxTokens, onChunk, messages });
        } finally {
            if (kept) KeepAlive.release();
        }
    }

    async function callSideAPIWith(m, h, timeout, prompt, { signal, maxTokens, onChunk, messages }) {
        let last;
        for (let k = 0; k < 3; k++) {
            if (signal && signal.aborted) throw new Error('ABORTED');
            const body = { model: m.model || 'gpt-4o-mini', messages: messages || [{ role: 'user', content: prompt }], temperature: 0.3, stream: true, max_tokens: maxTokens };
            if (sideUsageOk) body.stream_options = { include_usage: true };
            const ctl = new AbortController();
            const onAbort = () => ctl.abort();
            if (signal) signal.addEventListener('abort', onAbort);
            const bg = bgUsable();
            let timer = bg ? null : setTimeout(() => ctl.abort(), timeout);
            const tick = () => {
                if (bg) return;
                clearTimeout(timer);
                timer = setTimeout(() => ctl.abort(), timeout);
            };
            try {
                const init = { method: 'POST', headers: h, body: JSON.stringify(body) };
                let resp;
                try {
                    resp = bg ? await bgFetch(chatUrl(m.endpoint), init, timeout, ctl.signal) : await fetch(chatUrl(m.endpoint), { ...init, signal: ctl.signal });
                } catch (e) {
                    // 独立线程起不来：这次不算，改回页面里收再发一遍
                    if (e.bgUnavailable) {
                        k--;
                        continue;
                    }
                    throw e;
                }
                if (!resp.ok) {
                    const t = await resp.text().catch(() => '');
                    if (sideUsageOk && resp.status === 400 && /stream_options|include_usage/i.test(t)) {
                        sideUsageOk = false;
                        k--;
                        continue;
                    }
                    const err = new Error(`API 返回 ${resp.status}：${t.slice(0, 200)}`);
                    err.retryable = RETRYABLE.has(resp.status);
                    throw err;
                }
                const ct = resp.headers.get('content-type') || '';
                if (!ct.includes('event-stream') || !resp.body) {
                    const data = await resp.json();
                    const text = data?.choices?.[0]?.message?.content || '';
                    if (onChunk) onChunk(text, text);
                    return { text, usage: data.usage || null };
                }
                let usage = null;
                const text = await readSSE(resp, { onDelta: onChunk, onUsage: (u) => (usage = u), onTick: tick });
                return { text, usage };
            } catch (e) {
                if (signal && signal.aborted) throw new Error('ABORTED');
                if (e.name === 'AbortError') last = new Error(`响应中断：太久没有收到新数据${stallNote(e)}`);
                else {
                    last = e;
                    if (e.retryable === false) throw e;
                }
                // 后面还要再试才等；最后一次失败了马上报出来，不白等几秒
                if (k < 2) await sleep(2 ** k * 1500);
            } finally {
                clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
                // 提前用了已收全的内容时，连接可能还挂着：关掉
                if (!ctl.signal.aborted) ctl.abort();
            }
        }
        throw last;
    }

    /** 剧情地图的实时输出：同时扫几层就显示几段，只留最近 6 段 */
    let mapLiveRaf = 0;
    function mapLive(key, full, reset = false, done = false) {
        if (reset) {
            mapUi.live.clear();
            mapUi.liveDone = new Set();
        }
        if (key) {
            // 不挪顺序：同一层一直待在原位，免得几层同时输出时上下乱跳
            mapUi.live.set(key, full);
            if (done) mapUi.liveDone.add(key);
            else mapUi.liveDone.delete(key);
            // 只留最近 6 段，先删已经扫完的
            while (mapUi.live.size > 6) {
                const old = [...mapUi.live.keys()].find((k) => mapUi.liveDone.has(k)) || mapUi.live.keys().next().value;
                mapUi.live.delete(old);
                mapUi.liveDone.delete(old);
            }
        }
        if (mapLiveRaf) return;
        mapLiveRaf = requestAnimationFrame(() => {
            mapLiveRaf = 0;
            const el = $('nim-map-live');
            if (!el) return;
            const box = $('nim-map-live-box');
            if (mapUi.live.size && box && !box.open) box.open = true;
            el.innerHTML = [...mapUi.live]
                .map(([k, v]) => {
                    const fin = mapUi.liveDone.has(k);
                    return `<div class="nim-live-item ${fin ? 'done' : ''}" data-live-key="${esc(k)}" title="点开看全部"><div class="nim-live-head">${esc(k)}<span>${fin ? '✓ 完成' : `输出中 · ${v.length} 字`}</span></div><div class="nim-live-text"><span>${esc(v.length > 600 ? '…' + v.slice(-600) : v)}</span></div></div>`;
                })
                .join('');
            if (lvUi.src === 'map' && mapUi.live.has(lvUi.key)) updateLiveViewer(mapUi.live.get(lvUi.key), mapUi.liveDone.has(lvUi.key));
        });
    }

    function scanTargets(onlyMissing) {
        const e = mapEngine();
        const from = Math.max(1, parseInt($('nim-map-from')?.value, 10) || 1) - 1;
        const to = Math.min(e.layers.length, parseInt($('nim-map-to')?.value, 10) || e.layers.length) - 1;
        return e.layers.filter((l) => {
            if (l.index < from || l.index > to) return false;
            if (!onlyMissing) return true;
            const lp = PM.layerPlan(State.plan, l.index);
            const s = lp.scan;
            // F3：原文没变就用缓存；上次扫失败的也算没扫
            return !s || !!lp.scanError || s.hash !== PM.hashText(PM.layerText(l));
        });
    }

    function showScanEstimate() {
        const e = mapEngine();
        if (!e) return toast('先选一本小说', 'warning');
        const t = scanTargets(true);
        const s = State.settings;
        const est = PM.estimateScanCost(t, { estimateTokens: C.estimateTokens, inPrice: Number(s.mapPriceIn) || 0, outPrice: Number(s.mapPriceOut) || 0 });
        const money = Number(s.mapPriceIn) || Number(s.mapPriceOut) ? `，约 ${est.cost.toFixed(est.cost < 1 ? 3 : 2)}（按你填的单价）` : '，填上单价能算出钱';
        $('nim-map-est').textContent = `要扫 ${est.layers} 层：输入约 ${fmtNum(est.input)} token，输出约 ${fmtNum(est.output)} token${money}`;
    }

    /** 剧情地图扫描用的消息：套预设时按处理正文用的那套预设拼，否则只发提示词 */
    function scanMessages(prompt, usePreset) {
        if (!usePreset) return null;
        return C.assemblePresetMessages(State.settings.preset || C.presetDefaults(), prompt, substituteMacros);
    }

    /** 「AI 提议改写点」「整体改写方案」：设置里选了套预设就按处理正文那套预设拼消息 */
    function planMessages(prompt) {
        if ((State.settings.mapPlanPreset || 'off') !== 'on') return null;
        if (!presetLiveCount()) {
            log('剧情地图：设置了出方案套预设，但预设里没有开着的条目，这次等于没套');
            return null;
        }
        return scanMessages(prompt, true);
    }

    /** 预设里开着、有内容的条目数（不算「本层提示词」占位） */
    function presetLiveCount() {
        const p = State.settings.preset;
        return ((p && p.entries) || []).filter((x) => x && x.id !== C.PRESET_SLOT_ID && x.enabled !== false && String(x.content || '').trim()).length;
    }

    /** opts.preset：true 这次每层都套预设（「用预设重扫」按钮）；不传按设置 mapScanPreset */
    async function runScan(onlyMissing, single = null, opts = {}) {
        const e = mapEngine();
        if (!e) return toast('先选一本小说', 'warning');
        if (mapUi.scan) return toast('正在扫描', 'info');
        if (!presetLiveCount()) {
            // 预设是空的，套了和没套一样
            if (opts.preset) return toast('预设里还没有开着的条目，套了也一样。先去设置「预设」导入或打开你的预设', 'warning');
            if ((State.settings.mapScanPreset || 'off') !== 'off') log('剧情地图：设置了扫描套预设，但预设里没有开着的条目，这次等于没套');
        }
        const targets = Array.isArray(single) ? single.map((i) => e.layers[i]).filter(Boolean) : single !== null ? [e.layers[single]] : scanTargets(onlyMissing);
        if (!targets.length) return toast('这个范围里的层都扫过了', 'info');
        const ctl = new AbortController();
        mapUi.scan = { ctl, done: 0, total: targets.length, failed: 0, tokens: 0, preset: 0 };
        mapLive('', '', true);
        renderScanState();
        const names = mapNames();
        const toxic = State.settings.mapToxic || State.settings.divergenceRules || PM.DEFAULT_TOXIC;
        let fs = null;
        try {
            fs = e.finalState();
        } catch (err) {
            /* 还没处理过 */
        }
        // 主角：设置里填的 > 处理时认出来的 > 预扫描各层投票出来的；都没有就让每层先自己判断
        const protagonist = C.protagonistOf(State.settings, fs) || State.plan.hero || '';
        const heroAliases = [protagonist, ...(State.settings.protagonistAliases || []), ...((fs && fs.aliases) || [])].filter((a) => a && a.length >= 2);
        await PM.runPool(
            targets,
            Math.max(1, Math.min(8, Number(State.settings.mapConcurrency) || 3)),
            async (l) => {
                const prev = PM.layerPlan(State.plan, l.index - 1).scan;
                const prompt = PM.buildScanPrompt(l, { names, toxicRules: toxic, prevOneLine: prev ? prev.oneLine : '', protagonist, judgeNotes: C.TOXIC_JUDGE_NOTES, extra: State.settings.mapScanExtra || '' });
                const key = `第 ${l.index + 1} 层`;
                const mode = State.settings.mapScanPreset || 'off';
                // 上次失败的层在「失败的层套预设」下直接套
                let usePreset = opts.preset === true || mode === 'on' || (mode === 'fail' && !!PM.layerPlan(State.plan, l.index).scanError);
                const attempt = async (maxTokens) => {
                    const res = await callSideAPI(prompt, { signal: ctl.signal, maxTokens, messages: scanMessages(prompt, usePreset), onChunk: (_d, full, think) => mapLive(key, liveText(full, think)) });
                    if (res.usage) mapUi.scan.tokens += (res.usage.prompt_tokens || 0) + (res.usage.completion_tokens || 0);
                    mapLive(key, res.text, false, true);
                    return PM.parseScanResponse(res.text, C.parseLooseJson, { protagonist, protagonistAliases: heroAliases });
                };
                try {
                    const once = async () => {
                        try {
                            return await attempt(1200);
                        } catch (err) {
                            // JSON 坏了多半是回复被截断（会思考的模型，思考也占上限），放宽上限再试一次
                            if (!/JSON/.test(String(err.message))) throw err;
                            log(`剧情地图：第 ${l.index + 1} 层回复格式不对，放宽长度上限重试一次`);
                            mapLive(key, '', false);
                            return await attempt(sideMaxTokens(4000));
                        }
                    };
                    let parsed;
                    try {
                        parsed = await once();
                    } catch (err) {
                        // 没套预设失败了（多半是被拒），设置成「失败的层套预设」就套上预设再扫一次
                        if (String(err.message) === 'ABORTED' || usePreset || mode !== 'fail') throw err;
                        log(`剧情地图：第 ${l.index + 1} 层扫描失败（${err.message}），套上预设再扫一次`);
                        mapLive(key, '', false);
                        usePreset = true;
                        parsed = await once();
                    }
                    if (usePreset) mapUi.scan.preset++;
                    setPlanField(l.index, { scan: { ...parsed, hash: PM.hashText(PM.layerText(l)) }, scanError: '' });
                } catch (err) {
                    if (String(err.message) === 'ABORTED') return;
                    mapUi.scan.failed++;
                    setPlanField(l.index, { scanError: String(err.message || err) });
                    log(`剧情地图：第 ${l.index + 1} 层扫描失败：${err.message}`);
                }
                mapUi.scan.done++;
                renderScanState();
                if (mapUi.scan.done % 5 === 0 || single !== null) renderMapSoft();
            },
            () => ctl.signal.aborted,
        );
        const sc = mapUi.scan;
        mapUi.scan = null;
        const hero = PM.voteHero(State.plan);
        if (hero && hero !== State.plan.hero) {
            State.plan = { ...State.plan, hero };
            savePlan();
        }
        const added = addNamesFromScan();
        renderScanState();
        renderMapSoft();
        const foreign = notChineseLayers().length;
        toast(`${added ? `人物名单加了 ${added} 个人。` : ''}${foreign ? `有 ${foreign} 层总结没翻成中文，可以点「重扫没翻成中文的层」。` : ''}扫描完成 ${sc.done - sc.failed} 层${sc.preset ? `（${sc.preset} 层套了预设）` : ''}${sc.failed ? `，失败 ${sc.failed} 层（日志里有原因${sc.preset < sc.done ? '，被拒的话可以点「用预设重扫失败的层」' : ''}）` : ''}${sc.tokens ? `，用了约 ${fmtNum(sc.tokens)} token` : ''}`, sc.failed ? 'warning' : 'success');
    }

    /** 扫描总结还是日文、韩文的层 */
    function notChineseLayers() {
        const e = State.engine;
        if (!e) return [];
        return e.layers.map((l) => l.index).filter((i) => PM.scanNotChinese(PM.layerPlan(State.plan, i).scan));
    }

    /** 上次扫描失败的层 */
    function failedScanLayers() {
        const e = State.engine;
        if (!e) return [];
        return e.layers.map((l) => l.index).filter((i) => PM.layerPlan(State.plan, i).scanError);
    }

    function renderScanState() {
        const el = $('nim-map-scanstate');
        if (!el) return renderMapFooter();
        const sc = mapUi.scan;
        const ja = $('nim-map-rescan-ja');
        if (ja) {
            const n = sc || mapUi.busy ? 0 : notChineseLayers().length;
            ja.parentElement.hidden = !n;
            ja.textContent = `重扫没翻成中文的 ${n} 层`;
        }
        const rp = $('nim-map-rescan-preset');
        if (rp) {
            const n = sc || mapUi.busy ? 0 : failedScanLayers().length;
            rp.parentElement.hidden = !n;
            rp.textContent = `用预设重扫失败的 ${n} 层`;
        }
        const busy = mapUi.busy === 'suggest' ? 'AI 正在提议改写点…' : mapUi.busy === 'overall' ? 'AI 正在通读全书出整体方案…' : mapUi.busy === 'outline' ? 'AI 正在出新大纲…' : '';
        el.textContent = sc ? `扫描中 ${sc.done} / ${sc.total}${sc.failed ? `，失败 ${sc.failed}` : ''}` : busy;
        $('nim-map-scanstop').hidden = !sc && !mapUi.busy;
        renderMapFooter();
    }

    /** 剧情地图顶部显示主角是谁、从哪来的 */
    /** 剧情地图用的主角：设置里填的 > 处理时认出的 > 扫描投票的 */
    function mapHero() {
        let fs = null;
        try {
            fs = State.engine && State.engine.finalState();
        } catch (err) {
            /* 没有 */
        }
        return C.protagonistOf(State.settings, fs) || State.plan.hero || '';
    }

    function heroLine() {
        if ((State.settings.protagonistName || '').trim()) return ` · 主角：${esc(State.settings.protagonistName.trim())}（设置里填的）`;
        let fs = null;
        try {
            fs = State.engine && State.engine.finalState();
        } catch (err) {
            /* 没有 */
        }
        if (fs && fs.protagonist) return ` · 主角：${esc(fs.protagonist)}（处理时认出的）`;
        if (State.plan.hero) return ` · 主角：${esc(State.plan.hero)}（扫描时自动认出，不对就去设置「主角」里填）`;
        return '';
    }

    /** 停掉剧情地图里正在跑的扫描、提议或出大纲 */
    function stopMapWork() {
        if (mapUi.scan) mapUi.scan.ctl.abort();
        if (mapUi.busyCtl) mapUi.busyCtl.abort();
    }

    /** 剧情地图页的底栏：换成扫描进度和扫描按钮，不放「开始处理」免得误点 */
    function renderMapFooter() {
        const t = $('nim-foot-maptext');
        if (!t) return;
        const sc = mapUi.scan;
        const e = State.engine;
        const n = e ? e.layers.length : 0;
        const scanned = n ? e.layers.filter((l) => PM.layerPlan(State.plan, l.index).scan).length : 0;
        const failedN = n ? e.layers.filter((l) => PM.layerPlan(State.plan, l.index).scanError).length : 0;
        const busy = mapUi.busy === 'suggest' ? 'AI 正在提议改写点…' : mapUi.busy === 'overall' ? 'AI 正在通读全书出整体方案…' : mapUi.busy === 'outline' ? 'AI 正在出新大纲…' : '';
        t.textContent = busy && !sc ? busy : sc ? `扫描中 ${sc.done} / ${sc.total}${sc.failed ? ` · 失败 ${sc.failed}` : ''}` : n ? `已扫描 ${scanned} / ${n} 层` : '先在「总览」页选一本小说';
        $('nim-foot-mapbar').style.width = `${sc ? Math.round((sc.done / Math.max(1, sc.total)) * 100) : n ? Math.round((scanned / n) * 100) : 0}%`;
        $('nim-foot-scan').hidden = !!sc || !!mapUi.busy;
        $('nim-foot-scan').disabled = !n || (scanned === n && !failedN);
        $('nim-foot-scan').textContent = failedN && scanned === n ? `重扫失败的 ${failedN} 层` : scanned && scanned < n ? `扫描剩下 ${e.layers.filter((l) => { const lp = PM.layerPlan(State.plan, l.index); return !lp.scan || lp.scanError; }).length} 层` : scanned === n && n ? '已全部扫描' : '扫描';
        $('nim-foot-scanstop').hidden = !sc && !mapUi.busy;
        $('nim-foot-scanstop').textContent = sc ? '停止扫描' : '停止';
        $('nim-foot-rescan').hidden = !!sc || !!mapUi.busy || !scanned;
        $('nim-foot-rescan').disabled = !n;
    }

    // --------- D4 AI 提议、D5/D8 新大纲 ---------

    /** 「只从第几层开始出改写点」填的层（从 0 数）；空着、填得不对是 0（全书） */
    function planFromLayer() {
        const e = mapEngine();
        const el = $('nim-map-from');
        const v = el ? parseInt(el.value, 10) : mapUi.planFrom || 0;
        const n = Number.isFinite(v) && v > 1 ? v - 1 : 0;
        mapUi.planFrom = n ? n + 1 : 0;
        return e && n < e.layers.length ? n : 0;
    }

    /** 从头数连续处理完了多少层（下一层就是第一个没处理的） */
    function doneLayerCount() {
        const e = mapEngine();
        if (!e) return 0;
        let n = 0;
        while (n < e.layers.length && e.results[n] && e.results[n].status === 'done') n++;
        return n;
    }

    function mapPromptChars() {
        return Math.max(2000, Math.floor(Number(State.settings.mapPromptChars)) || PM.MAP_PROMPT_CHARS);
    }

    /** 剧情地图太长、发出去的是压过的简版时，在日志里说一声 */
    function noteMapFit(e, maxChars) {
        const fit = PM.mapLinesFit(e.layers, State.plan, maxChars);
        if (!fit.level) return;
        const how = ['', '只有带雷点的层发详细内容，其余每层一句话', '每层只发一句话', '每层只发一句话，还截短了'][fit.level];
        log(`剧情地图详细版有 ${fit.full} 字，超过了上限 ${maxChars} 字，这次${how}（共 ${fit.chars} 字）。上限在设置「剧情地图」里改`);
    }

    async function suggestPoints() {
        const e = mapEngine();
        if (!e) return toast('先选一本小说', 'warning');
        const scanned = e.layers.filter((l) => PM.layerPlan(State.plan, l.index).scan).length;
        if (!scanned) return toast('先预扫描，AI 要看着剧情地图提议', 'warning');
        if (mapUi.busy) return;
        mapUi.busy = 'suggest';
        mapUi.busyCtl = new AbortController();
        renderScanState();
        setStatus('AI 正在通读剧情地图、找要改的地方…');
        try {
            const pref = (State.settings.mapToxic || '') + (State.settings.divergenceDirection ? `\n改写方向：${State.settings.divergenceDirection}` : '');
            const maxChars = mapPromptChars();
            noteMapFit(e, maxChars);
            const fromLayer = planFromLayer();
            if (fromLayer) log(`AI 提议改写点：只从第 ${fromLayer + 1} 层开始提，前面的层只当前情`);
            const prompt = PM.buildSuggestPrompt(e.layers, State.plan, { preference: pref, toxicRules: State.settings.divergenceRules, protagonist: mapHero(), judgeNotes: C.TOXIC_JUDGE_NOTES, maxChars, fromLayer, facts: fromLayer ? settledFacts(fromLayer) : [] });
            const res = await callSideAPI(prompt, { signal: mapUi.busyCtl.signal, maxTokens: sideMaxTokens(4000), messages: planMessages(prompt), onChunk: (_d, full, think) => mapLive('AI 提议改写点', liveText(full, think)) });
            mapLive('AI 提议改写点', res.text, false, true);
            const list = PM.parseSuggestResponse(res.text, C.parseLooseJson, e.layers.length, fromLayer);
            if (list.early) log(`AI 提的改写点里有 ${list.early} 条在第 ${fromLayer + 1} 层之前，按你限定的范围没有收`);
            if (list.dropped) log(`AI 提的改写点里有 ${list.dropped} 条的层号超出了这本书的层数（一共 ${e.layers.length} 层），没有收`);
            State.plan = { ...State.plan, suggestions: [...list] };
            savePlan();
            toast(list.length ? `AI 提了 ${list.length} 个改写点，在地图上方` : 'AI 觉得没有要改的', 'success');
        } catch (err) {
            if (String(err.message) === 'ABORTED') toast('已停止', 'info');
            else toast(`提议失败：${err.message}`, 'error');
        } finally {
            mapUi.busy = '';
            mapUi.busyCtl = null;
            setStatus('');
            renderScanState();
            renderMap();
        }
    }

    /** revise：按意见改当前方案（带上上一版和历次意见），否则从头出方案 */
    async function overallPlan(revise = false) {
        const e = mapEngine();
        if (!e) return toast('先选一本小说', 'warning');
        const ov = State.plan.overall;
        // 总意见和各层改写点下面的意见整理成一份
        const fb = revise && ov ? PM.composeFeedback(mapUi.overallFb, State.plan.suggestions, ov.pointFb) : '';
        if (revise && (!ov || !fb)) return toast('先写你对方案的意见：上面的总意见，或各层改写点下面的意见框', 'warning');
        const request = revise ? ov.request : (($('nim-map-overall-req') && $('nim-map-overall-req').value) || State.plan.overallReq || '').trim();
        if (!request) return toast('先写你想怎么改', 'warning');
        const scanned = e.layers.filter((l) => PM.layerPlan(State.plan, l.index).scan).length;
        if (!scanned) return toast('先预扫描，AI 要看着全书大纲出方案', 'warning');
        if (!revise && scanned < e.layers.length && !confirm(`还有 ${e.layers.length - scanned} 层没扫描，AI 看不到这些层的剧情。还是现在出方案？`)) return;
        if (mapUi.busy) return;
        const rounds = revise ? [...(ov.rounds || []), fb] : [];
        mapUi.busy = 'overall';
        mapUi.busyCtl = new AbortController();
        renderScanState();
        setStatus('AI 正在通读全书大纲、想整体怎么改…');
        const key = '整体改写方案';
        try {
            const prev = revise ? { idea: ov.idea, facts: ov.facts, points: ov.points || State.plan.suggestions } : null;
            const maxChars = mapPromptChars();
            noteMapFit(e, maxChars);
            // 按意见改方案时沿用出这份方案时的范围
            const fromLayer = revise ? Math.min(Number(ov.fromLayer) || 0, e.layers.length - 1) : planFromLayer();
            if (fromLayer) log(`整体方案：只从第 ${fromLayer + 1} 层开始出改写点，前面的层只当前情`);
            const prompt = PM.buildOverallPrompt(e.layers, State.plan, { request, protagonist: mapHero(), prev, feedback: rounds, maxChars, fromLayer, facts: fromLayer ? settledFacts(fromLayer, ov && ov.appliedFrom === fromLayer ? ov.appliedFacts : []) : [] });
            const res = await callSideAPI(prompt, { signal: mapUi.busyCtl.signal, maxTokens: sideMaxTokens(8000), messages: planMessages(prompt), onChunk: (_d, full, think) => mapLive(key, liveText(full, think)) });
            mapLive(key, res.text, false, true);
            const r = PM.parseOverallResponse(res.text, C.parseLooseJson, e.layers.length, fromLayer);
            if (r.points.early) log(`方案里有 ${r.points.early} 个改写点在第 ${fromLayer + 1} 层之前，按你限定的范围没有收`);
            if (r.points.dropped) log(`方案里有 ${r.points.dropped} 个改写点的层号超出了这本书的层数（一共 ${e.layers.length} 层），没有收`);
            r.points = [...r.points];
            // 新设定没变就保持「已加进账本」；变了要重新加（加的时候会换掉旧的那几条）
            // 范围换了（比如上一份是全书的，这次只出后面的）：上一份加进账本的新设定是前面的定稿，留着不动，这份的另算
            const sameRange = !!ov && (Number(ov.fromLayer) || 0) === fromLayer;
            const sameFacts = ov && sameRange && ov.applied && JSON.stringify(ov.facts) === JSON.stringify(r.facts);
            State.plan = {
                ...PM.bumpPlanGen(State.plan, ov && (ov.points || [])),
                overallReq: request,
                overall: { request, idea: r.idea, facts: r.facts, points: r.points, diff: prev ? PM.diffPoints(prev.points, r.points) : null, rounds, applied: !!sameFacts, appliedFacts: (sameRange && ov.appliedFacts) || [], appliedFrom: sameRange ? Number(ov.appliedFrom) || 0 : fromLayer, fromLayer },
                suggestions: r.points,
            };
            if (revise) mapUi.overallFb = ''; // 各层意见随新方案一起清空（新方案的 pointFb 是空的）
            mapUi.suggChanged = false;
            savePlan();
            const dc = State.plan.overall.diff && State.plan.overall.diff.counts;
            toast(`${revise ? `方案改好了（第 ${rounds.length} 轮）` : '整体方案出来了'}：${r.facts.length} 条新设定，${r.points.length} 个改写点${dc ? `（改了 ${dc.changed}、新增 ${dc.new}、去掉 ${dc.removed}，改过的标了颜色）` : ''}${ov && sameRange && ov.applied && !sameFacts ? '。新设定变了，要重新点「把新设定加进事实账本」' : ''}`, 'success');
        } catch (err) {
            if (String(err.message) === 'ABORTED') toast('已停止', 'info');
            else toast(`出方案失败：${err.message}`, 'error');
        } finally {
            mapUi.busy = '';
            mapUi.busyCtl = null;
            setStatus('');
            renderScanState();
            renderMap();
        }
    }

    /** 出后面层的方案时给 AI 看的「前面已经定下来的事实」：账本里在第 fromLayer 层之前就生效的（skip：这份方案自己加进去的，不算） */
    function settledFacts(fromLayer, skip = []) {
        const own = new Set(skip || []);
        return currentLedgerRows()
            .filter((r) => r.from <= fromLayer && !(own.has(r.text) && !r.ai && r.from === fromLayer))
            .map((r) => ({ text: r.text, from: r.from }));
    }

    /** 新设定写进事实账本（全书方案从第 1 层起生效，只出后面层的方案从它开始的那层起生效），正式处理时每层都带上，原文冲突就改写 */
    function applyOverallFacts() {
        const ov = State.plan.overall;
        if (!ov || !ov.facts || !ov.facts.length) return;
        const from = Number(ov.fromLayer) || 0;
        // 改过方案的话，先撤掉上一版加进去的新设定（只撤这份方案自己加的，别的方案定下来的不动）
        const old = new Set(ov.appliedFacts || []);
        const oldFrom = Number(ov.appliedFrom) || 0;
        const kept = (State.ledgerManual || []).filter((m) => !(Number(m.from) === oldFrom && old.has(m.text)));
        const have = new Set(kept.map((m) => m.text));
        const add = ov.facts.filter((f) => !have.has(f)).map((text) => ({ from, text }));
        State.ledgerManual = [...kept, ...add];
        if (!State.settings.divergenceEnabled) {
            State.settings.divergenceEnabled = true;
            saveSettings();
        }
        State.plan = { ...State.plan, overall: { ...ov, applied: true, appliedFacts: [...ov.facts], appliedFrom: from } };
        savePlan();
        renderAll();
        toast(`加了 ${add.length} 条新设定进事实账本${from ? `，从第 ${from + 1} 层起生效` : ''}。正式处理时每层都会带上，原文和它冲突的地方会改写`, 'success');
    }

    /** 采用时换掉了上一版方案写进去的指令，提示一句 */
    function replacedNote(r) {
        if (!r || (!r.layers.length && !r.kept)) return '';
        const ls = r.layers.map((x) => x + 1);
        const shown = ls.length > 6 ? `${ls.slice(0, 6).join('、')} 等 ${ls.length} 层` : ls.join('、');
        return `${ls.length ? `；上一版方案写进第 ${shown} 层的改写指令已撤掉` : ''}${r.kept ? `；${r.kept} 条旧指令你手改过，没动，自己看一下有没有冲突` : ''}`;
    }

    /** 这条改写点是不是整体方案里的（是的话，换新一版方案时会被撤掉） */
    function isOverallPoint(s) {
        const ov = State.plan.overall;
        if (!ov || !Array.isArray(ov.points)) return false;
        const k = PM.pointKey(s);
        return ov.points.some((x) => PM.pointKey(x) === k);
    }

    /** 现在这份整体方案是从第几层开始的（从 0 数）；采用时只换掉这层往后的旧指令，前面的是定稿 */
    function overallFrom() {
        const ov = State.plan.overall;
        return (ov && Number(ov.fromLayer)) || 0;
    }

    function takeAllSuggestions() {
        const all = State.plan.suggestions || [];
        // 层号超出这本书层数的不采用（老版本留下的；采用了会写进一个不存在的层）
        const total = mapEngine() ? mapEngine().layers.length : Infinity;
        const list = all.filter((s) => s.layer < total);
        if (!all.length) return;
        let first = null;
        for (const s of list) {
            const r = PM.adoptPoint(State.plan, s, { overall: isOverallPoint(s), minLayer: overallFrom() });
            State.plan = r.plan;
            if (!first || (!first.layers.length && !first.kept)) first = r.replaced;
        }
        State.plan = { ...State.plan, suggestions: [] };
        savePlan();
        renderMap();
        toast(`${list.length} 条改写点都写进了各层的改写指令${all.length > list.length ? `（另有 ${all.length - list.length} 条层号超出范围，去掉了）` : ''}${replacedNote(first)}`, 'success');
    }

    /** 「按意见改方案」旁边显示填了几层意见 */
    function fbCountText() {
        const ov = State.plan.overall;
        if (!ov) return '';
        const n = (State.plan.suggestions || []).filter((x) => String((ov.pointFb || {})[PM.pointKey(x)] || '').trim()).length;
        const g = String(mapUi.overallFb || '').trim();
        return n || g ? `会一起发：${g ? '总意见' : ''}${g && n ? ' + ' : ''}${n ? `${n} 层的意见` : ''}` : '在上面写总意见，或在各层下面写意见';
    }

    function takeSuggestion(k) {
        const s = State.plan.suggestions[k];
        if (!s) return;
        if (mapEngine() && s.layer >= mapEngine().layers.length) {
            State.plan = { ...State.plan, suggestions: State.plan.suggestions.filter((_, j) => j !== k) };
            savePlan();
            renderMap();
            return toast(`这条写的是第 ${s.layer + 1} 层，这本书没有这一层，已经去掉`, 'warning');
        }
        const r = PM.adoptPoint(State.plan, s, { overall: isOverallPoint(s), minLayer: overallFrom() });
        State.plan = { ...r.plan, suggestions: r.plan.suggestions.filter((_, j) => j !== k) };
        savePlan();
        revealMapLayer(s.layer);
        toast(`已写进第 ${s.layer + 1} 层的改写指令${replacedNote(r.replaced)}`, 'success');
    }

    /** 从第 i 层到下一个标了接回的层（没有就只这一层）出新大纲 */
    async function genOutline(i) {
        const e = mapEngine();
        if (mapUi.busy) return;
        let to = i;
        for (let k = i; k < Math.min(e.layers.length, i + 15); k++) {
            if (PM.layerPlan(State.plan, k).resume) {
                to = k;
                break;
            }
        }
        const instr = [];
        for (let k = i; k <= to; k++) {
            const t = PM.layerPlan(State.plan, k).instruction.trim();
            if (t) instr.push(`第 ${k + 1} 层：${t}`);
        }
        if (!instr.length) return toast('先在这层写改写指令', 'warning');
        mapUi.busy = 'outline';
        mapUi.busyCtl = new AbortController();
        renderScanState();
        setStatus(`AI 正在出第 ${i + 1}–${to + 1} 层的新大纲…`);
        try {
            const variants = Math.max(1, Math.min(3, Number(State.settings.mapVariants) || 1));
            const prompt = PM.buildOutlinePrompt(e.layers, State.plan, i, to, { instruction: instr.join('\n'), facts: ledgerFacts().map((f) => f.text), variants });
            const res = await callSideAPI(prompt, { signal: mapUi.busyCtl.signal, maxTokens: sideMaxTokens(3000), onChunk: (_d, full, think) => mapLive(`第 ${i + 1}–${to + 1} 层新大纲`, liveText(full, think)) });
            mapLive(`第 ${i + 1}–${to + 1} 层新大纲`, res.text, false, true);
            const list = PM.parseOutlineResponse(res.text, C.parseLooseJson);
            if (!list.length) throw new Error('没拿到大纲');
            if (list.length === 1) applyOutline(list[0]);
            else setPlanField(i, { outlines: list });
            toast(list.length === 1 ? '新大纲已填进各层' : `出了 ${list.length} 个方案，选一个`, 'success');
        } catch (err) {
            if (String(err.message) === 'ABORTED') toast('已停止', 'info');
            else toast(`出大纲失败：${err.message}`, 'error');
        } finally {
            mapUi.busy = '';
            mapUi.busyCtl = null;
            setStatus('');
            renderScanState();
            renderMap();
        }
    }

    function applyOutline(o) {
        for (const [li, t] of Object.entries(o.layers)) setPlanField(Number(li), { outline: t });
    }

    // --------- H1 规划导出导入、一键应用 ---------

    function exportPlan() {
        download(JSON.stringify({ type: 'novel-importer-plan', version: 1, plan: State.plan }, null, 2), `${baseName()}-剧情规划.json`);
    }

    async function importPlan(file) {
        try {
            const j = JSON.parse(await file.text());
            State.plan = PM.normalizePlan(j.plan || j);
            savePlan();
            renderMap();
            toast('规划已导入', 'success');
        } catch (err) {
            toast(`导入失败：${err.message}`, 'error');
        }
    }

    /** 雷点清单直接当「触发剧情改写的情节」用 */
    function applyToxicToRules() {
        const t = (State.settings.mapToxic || '').trim();
        if (!t) return toast('先填雷点清单', 'warning');
        if (runningBlock('改规则')) return;
        const cur = State.settings.divergenceRules || '';
        const add = t.split('\n').filter((line) => line.trim() && !cur.includes(line.trim()));
        if (!add.length) return toast('雷点都已经在改写规则里了', 'info');
        State.settings.divergenceRules = [cur.trim(), ...add].filter(Boolean).join('\n');
        saveSettings();
        fillFields();
        renderModelPickers();
        if (State.engine) State.engine = rebuildEngineKeepResults();
        toast(`加了 ${add.length} 条到「触发剧情改写的情节」，后面的层按新规则判断`, 'success');
    }

    function bindMap() {
        const panel = document.querySelector('#nim-modal [data-panel="map"]');
        panel.addEventListener('click', (ev) => {
            const cell = ev.target.closest('[data-map-cell]');
            if (cell) return revealMapLayer(Number(cell.dataset.mapCell));
            const vol = ev.target.closest('[data-map-vol]');
            if (vol) {
                const v = Number(vol.dataset.mapVol);
                if (mapUi.openVol.has(v)) mapUi.openVol.delete(v);
                else mapUi.openVol.add(v);
                if (vol.classList.contains('nim-vol-card')) {
                    mapUi.openVol.add(v);
                    renderMap();
                    document.querySelector(`#nim-map [data-map-row="${v * State.plan.volumeSize}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
                    return;
                }
                return renderMap();
            }
            const f = ev.target.closest('[data-map-filter]');
            if (f) {
                mapUi.filter = f.dataset.mapFilter;
                return renderMap();
            }
            const b = ev.target.closest('[data-map-act]');
            if (!b) return;
            const i = Number(b.dataset.i);
            const act = b.dataset.mapAct;
            if (act === 'toggle') {
                mapUi.openLayer = mapUi.openLayer === i ? null : i;
                renderMap();
            } else if (act === 'source') openSource(i, { query: mapUi.char || '' });
            else if (act === 'scan-one') runScan(false, i);
            else if (act === 'scan-one-preset') runScan(false, i, { preset: true });
            else if (act === 'nav') revealMapLayer(i, { dir: b.dataset.dir, top: b.getBoundingClientRect().top });
            else if (act === 'digest-copy' || act === 'digest-file') {
                const d = PM.plotDigest(State.engine.layers, State.plan, { title: State.meta.cardName || baseName() });
                if (act === 'digest-file') download(d.text, `${baseName()}-原剧情.txt`, 'text/plain');
                else copyToClipboard(d.text, `已复制全书原剧情（${d.text.length} 字${d.missing ? `，${d.missing} 层没扫描` : ''}）`);
            }
            else if (act === 'brief') {
                mapUi.brief = !mapUi.brief;
                renderMap();
            }
            else if (act === 'sugg-changed') {
                mapUi.suggChanged = !mapUi.suggChanged;
                renderMap();
            }
            else if (act === 'goto-run') {
                State.selected = i;
                switchTab('run');
                renderAll();
            } else if (act === 'outline') genOutline(i);
            else if (act === 'outline-pick') {
                const o = PM.layerPlan(State.plan, i).outlines[Number(b.dataset.k)];
                if (o) applyOutline(o);
                setPlanField(i, { outlines: [] });
                renderMap();
            } else if (act === 'sugg-take') takeSuggestion(Number(b.dataset.k));
            else if (act === 'sugg-all') takeAllSuggestions();
            else if (act === 'sugg-none') {
                const k = (State.plan.suggestions || []).length;
                if (!k || !confirm(`这 ${k} 条改写点都不要？（已经采用、写进各层的改写指令不会撤回）`)) return;
                State.plan = { ...State.plan, suggestions: [] };
                savePlan();
                renderMap();
                toast(`去掉了 ${k} 条改写点`, 'success');
            }
            else if (act === 'clear-instr') {
                const n = Object.keys(State.plan.layers || {}).filter((k) => PM.layerPlan(State.plan, Number(k)).instruction).length;
                if (!n) return toast('各层都没有改写指令', 'info');
                if (!confirm(`清空 ${n} 层的改写指令？（新大纲、插入、接回、跳过等不动；你手写的指令也会一起清掉）`)) return;
                const r = PM.clearAllInstructions(State.plan);
                State.plan = r.plan;
                savePlan();
                renderMap();
                toast(`清空了 ${r.count} 层的改写指令`, 'success');
            }
            else if (act === 'overall-facts') applyOverallFacts();
            else if (act === 'ledger-open') $('nim-ledger-edit').click();
            else if (act === 'overall-revise') {
                mapUi.overallFb = ($('nim-map-overall-fb') && $('nim-map-overall-fb').value) || '';
                overallPlan(true);
            }
            else if (act === 'overall-drop') {
                if (!confirm('不要这个整体方案？（已经加进账本的新设定和已采用的改写点不会撤回）')) return;
                State.plan = { ...State.plan, overall: null };
                savePlan();
                renderMap();
            }
            else if (act === 'sugg-go') {
                const s = State.plan.suggestions[Number(b.dataset.k)];
                if (s) revealMapLayer(s.layer);
            } else if (act === 'sugg-drop') {
                State.plan = { ...State.plan, suggestions: State.plan.suggestions.filter((_, j) => j !== Number(b.dataset.k)) };
                savePlan();
                renderMap();
            }
        });
        panel.addEventListener('change', (ev) => {
            const t = ev.target;
            if (t.dataset.mapFlag) {
                setPlanField(Number(t.dataset.i), { [t.dataset.mapFlag]: t.checked });
                renderMap();
            } else if (t.dataset.mapTpl !== undefined && t.value !== '') {
                const i = Number(t.dataset.mapTpl);
                const tpl = mapTemplates()[Number(t.value)];
                const lp = PM.layerPlan(State.plan, i);
                setPlanField(i, { instruction: lp.instruction ? `${lp.instruction}\n${tpl}` : tpl });
                renderMap();
            } else if (t.id === 'nim-map-char') {
                mapUi.char = t.value;
                renderMap();
            } else if (t.dataset.mapText) {
                setPlanField(Number(t.dataset.i), { [t.dataset.mapText]: t.value });
                renderMap();
            } else if (t.id === 'nim-map-overall-req') {
                State.plan = { ...State.plan, overallReq: t.value };
                savePlan();
            } else if (t.id === 'nim-map-names' || t.id === 'nim-map-keywords' || t.id === 'nim-map-volsize') {
                State.plan = {
                    ...State.plan,
                    names: $('nim-map-names').value,
                    keywords: $('nim-map-keywords').value,
                    volumeSize: Math.max(2, parseInt($('nim-map-volsize').value, 10) || 10),
                };
                savePlan();
                renderMap();
            } else if (t.dataset.mapSet) {
                State.settings[t.dataset.mapSet] = t.type === 'number' ? Number(t.value) : t.dataset.mapSet === 'mapTemplates' ? t.value.split('\n').map((x) => x.trim()).filter(Boolean) : t.value;
                saveSettings();
            } else if (t.id === 'nim-map-plan-file' && t.files[0]) {
                importPlan(t.files[0]);
                t.value = '';
            }
        });
        const on = (id, ev, fn) => {
            const el = $(id);
            if (el) el.addEventListener(ev, fn);
        };
        on('nim-map-guess', 'click', guessNamesIntoList);
        on('nim-map-fromscan', 'click', () => addNamesFromScan(true));
        on('nim-map-est-btn', 'click', showScanEstimate);
        on('nim-map-scan', 'click', () => runScan(true));
        on('nim-map-rescan', 'click', () => runScan(false));
        on('nim-map-rescan-ja', 'click', () => {
            const list = notChineseLayers();
            if (list.length) runScan(false, list);
        });
        on('nim-map-rescan-preset', 'click', () => {
            const list = failedScanLayers();
            if (list.length) runScan(false, list, { preset: true });
        });
        on('nim-map-scanstop', 'click', stopMapWork);
        on('nim-foot-scan', 'click', () => runScan(true));
        on('nim-foot-rescan', 'click', () => {
            const e = mapEngine();
            const scanned = e ? e.layers.filter((l) => PM.layerPlan(State.plan, l.index).scan).length : 0;
            if (scanned && !confirm(`已经扫过 ${scanned} 层，全部重新扫描会覆盖这些结果（改写安排不受影响），要继续吗？`)) return;
            runScan(false);
        });
        on('nim-foot-scanstop', 'click', stopMapWork);
        on('nim-map-suggest', 'click', suggestPoints);
        on('nim-map-from-todo', 'click', () => {
            const e = mapEngine();
            const el = $('nim-map-from');
            if (!e || !el) return;
            const n = doneLayerCount();
            if (!n) return toast('还没有处理完的层，空着就是全书', 'info');
            if (n >= e.layers.length) return toast('所有层都处理完了，没有没处理的层', 'info');
            el.value = String(n + 1);
            mapUi.planFrom = n + 1;
            toast(`只从第 ${n + 1} 层开始出改写点（前 ${n} 层已经处理完）`, 'success');
        });
        on('nim-map-from-clear', 'click', () => {
            if ($('nim-map-from')) $('nim-map-from').value = '';
            mapUi.planFrom = 0;
        });
        on('nim-map-overall', 'click', () => overallPlan(false));
        // 意见框在地图里，地图重画时靠 mapUi 里存的草稿填回去
        $('nim-modal').addEventListener('input', (ev) => {
            const t = ev.target;
            if (!t) return;
            if (t.id === 'nim-map-overall-fb') mapUi.overallFb = t.value;
            else if (t.dataset && t.dataset.pointFb !== undefined && State.plan.overall) {
                const ov = State.plan.overall;
                State.plan = { ...State.plan, overall: { ...ov, pointFb: { ...(ov.pointFb || {}), [t.dataset.pointFb]: t.value } } };
                savePlan();
            } else return;
            const c = $('nim-fb-count');
            if (c) c.textContent = fbCountText();
        });
        on('nim-map-export', 'click', exportPlan);
        on('nim-map-apply-toxic', 'click', applyToxicToRules);
    }

    function fillMapFields() {
        if (!$('nim-map-names')) return;
        $('nim-map-names').value = State.plan.names;
        $('nim-map-keywords').value = State.plan.keywords;
        $('nim-map-volsize').value = State.plan.volumeSize;
        if ($('nim-map-overall-req')) $('nim-map-overall-req').value = State.plan.overallReq || '';
        document.querySelectorAll('#nim-modal [data-map-set]').forEach((el) => {
            const v = el.dataset.mapSet === 'mapTemplates' ? mapTemplates() : State.settings[el.dataset.mapSet];
            el.value = Array.isArray(v) ? v.join('\n') : v ?? '';
        });
        renderModelPickers();
    }

    /** 主模型和剧情地图模型的下拉：选项来自保存的模型列表 */
    function renderModelPickers() {
        const st = State.settings;
        const list = Array.isArray(st.apiModels) ? st.apiModels : [];
        const opt = (v, t, sel) => `<option value="${esc(v)}" ${sel ? 'selected' : ''}>${esc(t)}</option>`;
        const main = $('nim-model-list');
        if (main) {
            const cur = st.apiModel || '';
            const all = cur && !list.includes(cur) ? [cur, ...list] : list;
            main.innerHTML = all.length ? all.map((m) => opt(m, m, m === cur)).join('') : opt('', '先点「拉取模型列表」', true);
        }
        const sel = $('nim-map-model-sel');
        if (!sel) return;
        const cur = (st.mapScanModel || '').trim();
        const custom = !!cur && !list.includes(cur);
        sel.innerHTML =
            opt('', `跟主模型一样${st.apiModel ? `（${st.apiModel}）` : ''}`, !cur) +
            list.map((m) => opt(m, m, m === cur)).join('') +
            opt('__custom', list.length ? '其他（手动填）' : '手动填模型名', custom);
        $('nim-map-model-custom').hidden = !custom && sel.value !== '__custom';
        if (custom) $('nim-map-model-custom').value = cur;
        $('nim-map-model-hint').innerHTML = list.length
            ? `建议选便宜快的，比如 Flash、Haiku、mini 档。列表来自 API 设置里拉取的 ${list.length} 个模型`
            : '还没有模型列表：去 <button type="button" class="nim-linkbtn" data-goto="nim-sec-api">API 设置</button> 点「拉取模型列表」，之后这里直接选';
    }

    /** 剧情地图的模型、并发、单价、雷点和模板：放在设置页 */
    function mapCfgCard() {
        const s = (key, label, type = 'text', hint = '', extra = '') =>
            `<div class="nim-field"><label>${label}${GLOBAL_KEY_SET.has(key) ? ' <span class="nim-shared-tag" title="所有小说共用，改了每本都生效">共用</span>' : ''}</label>${type === 'textarea' ? `<textarea class="nim-input nim-textarea" rows="3" data-map-set="${key}" ${extra}></textarea>` : `<input class="nim-input" type="${type}" data-map-set="${key}" ${extra}>`}${hint ? `<div class="nim-hint">${hint}</div>` : ''}</div>`;
        return card(
            'mapcfg',
            '剧情地图',
            '预扫描用的模型、并发、单价，雷点清单，改写指令模板',
            `<div class="nim-field"><label>预扫描用的模型 <span class="nim-shared-tag" title="所有小说共用，改了每本都生效">共用</span></label><select id="nim-map-model-sel" class="nim-input"></select><div class="nim-hint" id="nim-map-model-hint"></div>
             <input id="nim-map-model-custom" class="nim-input nim-mt" type="text" data-map-set="mapScanModel" placeholder="手动填模型名" hidden></div>
           <details class="nim-fold nim-subfold"><summary>用另一个接口扫描（可选，一般不用填）</summary>
           ${s('mapScanEndpoint', '预扫描 API 地址', 'text', '留空用主 API 的地址')}
           ${s('mapScanKey', '预扫描 API Key', 'password', '留空用主 API 的 Key')}
           </details>
           <div class="nim-grid">${s('mapConcurrency', '同时扫几层', 'number', '1 到 8', 'min="1" max="8"')}${s('mapPriceIn', '输入单价（每百万 token）', 'number', '', 'step="0.01"')}${s('mapPriceOut', '输出单价（每百万 token）', 'number', '', 'step="0.01"')}${s('mapVariants', '新大纲出几个方案', 'number', '1 到 3', 'min="1" max="3"')}</div>
           ${s('mapPromptChars', '让 AI 通读全书时，剧情地图最多发多少字', 'number', '「AI 提议改写点」「整体改写方案」用。书太长、超过这个数时自动改发简版（只有带雷点的层详细，或每层一句话），免得超出模型上下文、请求直接失败。模型上下文大可以调高', 'min="2000" step="1000"')}
           ${s('mapToxic', '雷点清单（每行一条，扫描时找出来，AI 提议时照着改）', 'textarea', '留空用「触发剧情改写的情节」')}
           <div class="nim-row"><button id="nim-map-apply-toxic" class="nim-btn sm">把雷点加进剧情改写规则</button></div>
           ${s('mapTemplates', '改写指令模板（每行一条）', 'textarea')}`,
        );
    }

    function mapPanelHtml() {
        const s = (key, label, type = 'text', hint = '', extra = '') =>
            `<div class="nim-field"><label>${label}${GLOBAL_KEY_SET.has(key) ? ' <span class="nim-shared-tag" title="所有小说共用，改了每本都生效">共用</span>' : ''}</label>${type === 'textarea' ? `<textarea class="nim-input nim-textarea" rows="3" data-map-set="${key}" ${extra}></textarea>` : `<input class="nim-input" type="${type}" data-map-set="${key}" ${extra}>`}${hint ? `<div class="nim-hint">${hint}</div>` : ''}</div>`;
        return `
      <div id="nim-map-strip"></div>
      <details class="nim-card nim-map-tools" id="nim-sec-map-tools">
          <summary><div class="nim-card-head"><div class="nim-card-title">预扫描与 AI 提议</div><div class="nim-card-desc">逐层扫出剧情、人物、雷点；让 AI 提议改写点、出整体方案</div></div><span class="nim-chev"></span></summary>
          <div class="nim-card-body">
           <div class="nim-row" style="margin-top:0"><button class="nim-btn ghost sm" data-goto="nim-sec-mapcfg">模型和雷点设置</button></div>
           <div class="nim-row"><span class="nim-muted">范围：第</span><input id="nim-map-from" class="nim-input nim-map-num" type="number" min="1" placeholder="1"><span class="nim-muted">到</span><input id="nim-map-to" class="nim-input nim-map-num" type="number" min="1" placeholder="最后"><span class="nim-muted">层</span></div>
           <div class="nim-row"><button id="nim-map-scan" class="nim-btn primary">扫描没扫过或失败的层</button><button id="nim-map-est-btn" class="nim-btn">估算花费</button><button id="nim-map-scanstop" class="nim-btn danger-ghost" hidden>停止</button></div>
           <div class="nim-row" hidden><button id="nim-map-rescan-ja" class="nim-btn sm"></button></div>
           <div class="nim-row" hidden><button id="nim-map-rescan-preset" class="nim-btn sm"></button></div>
           <div class="nim-field"><label>扫描时套用酒馆预设</label><select class="nim-input" data-map-set="mapScanPreset"><option value="off">不套（默认）</option><option value="fail">失败的层套预设再扫</option><option value="on">每层都套</option></select>
             <div class="nim-hint">用的是设置「预设」里正文处理那一套。AI 拒绝扫描、回复为空时选「失败的层套预设再扫」：先不套，失败了自动套上预设再试一次。预设多是角色扮演用的，每层都套可能让 AI 去写正文，不建议。</div></div>
           <details class="nim-fold nim-subfold"><summary>扫描时额外要求（可选）</summary>
             <textarea class="nim-input nim-textarea" rows="3" data-map-set="mapScanExtra" placeholder="比如：原文是日文，摘要和人名一律翻成中文；人物名单里不要写路人"></textarea>
             <div class="nim-hint">写了之后每次扫描、重扫都会带上。</div>
           </details>
           <div id="nim-map-scanstate" class="nim-muted"></div>
           <div id="nim-map-est" class="nim-muted"></div>
           <details class="nim-fold" id="nim-map-live-box"><summary>实时输出</summary><div id="nim-map-live" class="nim-map-live"></div></details>
           <div class="nim-field nim-mt"><label>只从第几层开始出改写点</label>
             <div class="nim-row" style="margin-top:0"><input id="nim-map-from" class="nim-input" type="number" min="1" step="1" placeholder="空着 = 全书" style="max-width:150px"><button type="button" id="nim-map-from-todo" class="nim-btn sm">只针对没处理的</button><button type="button" id="nim-map-from-clear" class="nim-btn sm ghost">清空</button></div>
             <div class="nim-hint">空着就是全书都可以改（默认）。导入了新章节、只想给新章节出方案时，点「只针对没处理的」：下面两个按钮出的改写点就只落在这一层以后，「全部采用」不会写到前面已经处理好的层。AI 照样会看前面的剧情当前情。</div></div>
           <div class="nim-row"><button id="nim-map-suggest" class="nim-btn">AI 提议改写点</button></div>
           <div class="nim-field nim-mt"><label>整体改写（改设定、改主线，AI 通读全书大纲后出方案）</label>
             <textarea id="nim-map-overall-req" class="nim-input nim-textarea" rows="3" placeholder="比如：去掉奴隶设定，地牢里的女孩都是自愿跟随的伙伴，契约改成雇佣关系，可以随时解约"></textarea>
             <div class="nim-field"><label>提议改写点、出整体方案时套用酒馆预设</label><select class="nim-input" data-map-set="mapPlanPreset"><option value="off">不套（默认）</option><option value="on">套预设（AI 拒绝时选这个）</option></select></div>
             <div class="nim-row"><button id="nim-map-overall" class="nim-btn">AI 通读全书出整体方案</button></div></div>
           <div class="nim-row nim-row-quiet"><button id="nim-map-rescan" class="nim-btn ghost sm">全部重扫</button><button id="nim-map-export" class="nim-btn ghost sm">导出规划</button><label class="nim-btn ghost sm">导入规划<input type="file" id="nim-map-plan-file" accept=".json" hidden></label></div>
      </div></details>
      ${card(
          'map-stats',
          '人物和关键词（免费统计）',
          '不花 token：出场热力图、关键词雷达、人名共现、新角色、节奏、章节长度',
          `<div class="nim-field"><label>人物名单（每行一个人，同一人的叫法用 / 隔开）</label><textarea id="nim-map-names" class="nim-input nim-textarea" rows="4" placeholder="裘月寒 / 月寒 / 裘仙子&#10;路长远"></textarea></div>
           <div class="nim-row"><button id="nim-map-guess" class="nim-btn sm">从原文和世界书猜人名</button><button id="nim-map-fromscan" class="nim-btn sm">从扫描结果加人物</button></div>
           <div class="nim-field"><label>关键词雷达（顿号或换行隔开，命中多的层标红）</label><textarea id="nim-map-keywords" class="nim-input nim-textarea" rows="2"></textarea></div>
           <div class="nim-field"><label>每卷几层</label><input id="nim-map-volsize" class="nim-input" type="number" min="2"></div>
           <div id="nim-map-stats"></div>`,
      )}
      <div id="nim-map" class="nim-map"></div>`;
    }

    // ============================================
    // 原文阅读、全书搜索、目录、功能导航
    // ============================================

    const srcUi = { layer: null, title: '', paras: [], query: '', cur: 0, total: 0, chapter: '' };

    function chapterTest1() {
        const re = C.safeRegex(State.settings.chapterRegex || C.DEFAULT_CHAPTER_REGEX);
        return (t) => C.isChapterTitle(t, re);
    }

    /** 打开原文阅读：某一层（可带关键词、第几处命中、跳到某章），或者一段原文摘录 */
    function openSource(i, { query = '', nth = 0, chapter = '', excerpt = null, title = '', gotoLayer = null } = {}) {
        const e = State.engine;
        srcUi.gotoLayer = excerpt !== null ? gotoLayer : null;
        if (excerpt !== null) {
            srcUi.layer = null;
            srcUi.title = title || '原文';
            srcUi.paras = String(excerpt).split('\n');
        } else {
            const l = e && e.layers[i];
            if (!l) return toast('先选择小说并分层', 'warning');
            srcUi.layer = i;
            srcUi.title = `第 ${i + 1} 层`;
            srcUi.paras = l.paras.map((p) => p.text);
        }
        srcUi.query = query;
        srcUi.cur = nth;
        srcUi.chapter = chapter;
        $('nim-src-q').value = query;
        $('nim-src').hidden = false;
        renderSource(true);
    }

    function renderSource(jump) {
        const e = State.engine;
        const isTitle = chapterTest1();
        const re = PM.searchRegex(srcUi.query);
        let n = 0;
        const html = srcUi.paras
            .map((t) => {
                let body;
                if (re) {
                    body = '';
                    let last = 0;
                    re.lastIndex = 0;
                    let m;
                    while ((m = re.exec(t))) {
                        if (!m[0]) {
                            re.lastIndex++;
                            continue;
                        }
                        body += esc(t.slice(last, m.index)) + `<mark class="nim-hl" data-hl="${n}">${esc(m[0])}</mark>`;
                        last = m.index + m[0].length;
                        n++;
                    }
                    body += esc(t.slice(last));
                } else body = esc(t);
                if (!t.trim()) return '';
                return isTitle(t) ? `<h4 class="nim-src-chap" data-chap="${esc(t)}">${body}</h4>` : `<p>${body}</p>`;
            })
            .join('');
        srcUi.total = n;
        if (srcUi.cur >= n) srcUi.cur = 0;
        const box = $('nim-src-body');
        box.innerHTML = html || '<div class="nim-empty">这一层没有内容</div>';
        const l = srcUi.layer !== null && e ? e.layers[srcUi.layer] : null;
        $('nim-src-title').textContent = srcUi.title;
        $('nim-src-sub').textContent = l ? `${fmtNum(l.chars)} 字${l.chapters.length ? ` · ${l.chapters[0]}${l.chapters.length > 1 ? ` 等 ${l.chapters.length} 章` : ''}` : ''}` : '';
        $('nim-src-count').textContent = srcUi.query ? (n ? `${srcUi.cur + 1} / ${n}` : '没找到') : '';
        $('nim-src-nav').hidden = srcUi.layer === null && srcUi.gotoLayer === null;
        $('nim-src-nav').classList.toggle('excerpt', srcUi.layer === null);
        $('nim-src-goto').textContent = srcUi.gotoLayer !== null ? `打开第 ${srcUi.gotoLayer + 1} 层原文` : '';
        if (l) {
            $('nim-src-prev').disabled = srcUi.layer <= 0;
            $('nim-src-next').disabled = srcUi.layer >= e.layers.length - 1;
        }
        if (jump) focusSourceHit();
    }

    function focusSourceHit() {
        const box = $('nim-src-body');
        box.querySelectorAll('.nim-hl.cur').forEach((m) => m.classList.remove('cur'));
        let target = null;
        if (srcUi.total) {
            target = box.querySelector(`[data-hl="${srcUi.cur}"]`);
            if (target) target.classList.add('cur');
            $('nim-src-count').textContent = `${srcUi.cur + 1} / ${srcUi.total}`;
        } else if (srcUi.chapter) {
            target = [...box.querySelectorAll('.nim-src-chap')].find((h) => h.dataset.chap === srcUi.chapter);
        }
        if (target) {
            box.scrollTop = Math.max(0, target.offsetTop - box.clientHeight / 3);
        } else box.scrollTop = 0;
    }

    function bindSource() {
        const sheet = $('nim-src');
        sheet.addEventListener('click', (ev) => {
            const b = ev.target.closest('[data-src]');
            if (ev.target === sheet || (b && b.dataset.src === 'close')) return (sheet.hidden = true);
            if (!b) return;
            const act = b.dataset.src;
            if ((act === 'up' || act === 'down') && srcUi.total) {
                srcUi.cur = (srcUi.cur + (act === 'down' ? 1 : -1) + srcUi.total) % srcUi.total;
                focusSourceHit();
            } else if (act === 'goto' && srcUi.gotoLayer !== null) {
                openSource(srcUi.gotoLayer, {});
            } else if (act === 'prev' || act === 'next') {
                openSource(srcUi.layer + (act === 'next' ? 1 : -1), { query: srcUi.query });
            } else if (act === 'map' && srcUi.layer !== null) {
                const i = srcUi.layer;
                sheet.hidden = true;
                $('nim-find').hidden = true;
                switchTab('map');
                revealMapLayer(i);
            }
        });
        let t = 0;
        $('nim-src-q').addEventListener('input', () => {
            clearTimeout(t);
            t = setTimeout(() => {
                srcUi.query = $('nim-src-q').value.trim();
                srcUi.cur = 0;
                renderSource(true);
            }, 200);
        });
        $('nim-src-q').addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' && srcUi.total) {
                ev.preventDefault();
                srcUi.cur = (srcUi.cur + (ev.shiftKey ? -1 : 1) + srcUi.total) % srcUi.total;
                focusSourceHit();
            }
        });
    }

    // --------- 实时输出全屏看：点开后边输出边更新，没往上翻就跟着最新一行 ---------

    const lvUi = { src: '', key: '' };

    function liveViewerHtml() {
        return `<div id="nim-lv" class="nim-sheet" hidden><div class="nim-sheet-box nim-lv-box" role="dialog" aria-label="实时输出">
          <div class="nim-sheet-head"><div><b id="nim-lv-title">实时输出</b><div id="nim-lv-sub" class="nim-muted"></div></div><button class="nim-icon-btn" data-lv="close" title="关闭">✕</button></div>
          <pre id="nim-lv-text" class="nim-lv-text"></pre>
          <div class="nim-sheet-foot"><button class="nim-btn sm ghost" data-lv="top">回到开头</button><span class="nim-grow-sp"></span><button class="nim-btn sm" data-lv="bottom">跟着最新</button></div>
        </div></div>`;
    }

    function openLiveViewer(src, key, title, text, done) {
        Object.assign(lvUi, { src, key });
        $('nim-lv-title').textContent = title;
        $('nim-lv').hidden = false;
        $('nim-lv-text').textContent = '';
        updateLiveViewer(text, done, true);
    }

    function updateLiveViewer(text, done, jump = false) {
        const el = $('nim-lv-text');
        if (!el || $('nim-lv').hidden) return;
        const follow = jump || atBottom(el);
        const top = el.scrollTop;
        el.textContent = text || '';
        el.scrollTop = follow ? el.scrollHeight : top;
        $('nim-lv-sub').textContent = `${done ? '已完成' : '输出中'} · ${(text || '').length} 字`;
    }

    function bindLiveViewer() {
        const sheet = $('nim-lv');
        sheet.addEventListener('click', (ev) => {
            const a = ev.target.closest('[data-lv]');
            const act = a ? a.dataset.lv : ev.target === sheet ? 'close' : '';
            if (act === 'close') {
                sheet.hidden = true;
                lvUi.src = '';
            } else if (act === 'top') $('nim-lv-text').scrollTop = 0;
            else if (act === 'bottom') $('nim-lv-text').scrollTop = $('nim-lv-text').scrollHeight;
        });
        const live = $('nim-map-live');
        if (live)
            live.addEventListener('click', (ev) => {
                const it = ev.target.closest('[data-live-key]');
                if (!it) return;
                const key = it.dataset.liveKey;
                openLiveViewer('map', key, key, mapUi.live.get(key) || '', mapUi.liveDone.has(key));
            });
        const st = $('nim-stream');
        if (st) st.addEventListener('click', () => openLiveViewer('stream', '', '处理的实时输出', State.stream || '', false));
    }

    function sourceSheetHtml() {
        return `<div id="nim-src" class="nim-sheet" hidden><div class="nim-sheet-box nim-reader" role="dialog" aria-label="原文">
          <div class="nim-sheet-head"><div class="nim-reader-title"><b id="nim-src-title">原文</b><div id="nim-src-sub" class="nim-muted nim-ellipsis"></div></div><button class="nim-icon-btn" data-src="close" title="关闭">✕</button></div>
          <div class="nim-reader-bar">
            <div class="nim-search-in"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg><input id="nim-src-q" type="search" placeholder="在这一层里找" enterkeyhint="search"></div>
            <span id="nim-src-count" class="nim-muted nim-src-count"></span>
            <button class="nim-icon-btn sm" data-src="up" title="上一处">↑</button><button class="nim-icon-btn sm" data-src="down" title="下一处">↓</button>
          </div>
          <div id="nim-src-body" class="nim-src-body"></div>
          <div id="nim-src-nav" class="nim-sheet-foot"><button id="nim-src-prev" class="nim-btn sm" data-src="prev">‹ 上一层</button><button class="nim-btn sm ghost" data-src="map">在剧情地图里看</button><button id="nim-src-next" class="nim-btn sm" data-src="next">下一层 ›</button><button id="nim-src-goto" class="nim-btn sm primary" data-src="goto"></button></div>
        </div></div>`;
    }

    // ---- 全书搜索：原文 / 目录 / 功能和设置 ----

    const findUi = { mode: 'text', q: '', hits: null, ohits: null, index: null };
    const TAB_NAMES = { file: '总览', map: '剧情地图', settings: '设置', run: '处理', export: '导入酒馆' };

    /** 处理完的层的改后正文，按 searchLayers 要的样子排好 */
    function outputLayers(e) {
        const out = [];
        (e.results || []).forEach((r, i) => {
            if (r && r.status === 'done' && Array.isArray(r.finalParas)) out.push({ index: i, paras: r.finalParas.map((t) => ({ text: String(t || '') })) });
        });
        return out;
    }

    function openFind(mode, q) {
        if (mode) findUi.mode = mode;
        if (q !== undefined) $('nim-find-q').value = q;
        $('nim-find').hidden = false;
        renderFind();
        const input = $('nim-find-q');
        // 手机上弹键盘会把面板顶起来；只在电脑上自动聚焦，手机上目录和功能页不弹键盘
        if (!window.matchMedia('(max-width: 760px)').matches || findUi.mode === 'text' || findUi.mode === 'out') setTimeout(() => input.focus(), 50);
    }

    /** 把面板里的卡片、设置项、按钮编成可搜的功能目录 */
    function buildFeatureIndex() {
        const out = [];
        const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
        document.querySelectorAll('#nim-modal .nim-panel').forEach((panel) => {
            const tab = panel.dataset.panel;
            panel.querySelectorAll('details.nim-card, .nim-res, .nim-field, .nim-check, .nim-btn, .nim-sub').forEach((el) => {
                let text;
                let kind;
                if (el.matches('details.nim-card')) {
                    text = clean(el.querySelector('.nim-card-title')?.textContent);
                    kind = 'card';
                } else if (el.matches('.nim-res')) {
                    text = clean(el.querySelector('.nim-res-title')?.textContent);
                    kind = 'card';
                } else if (el.matches('.nim-field')) {
                    const lb = el.querySelector(':scope>label');
                    text = clean(lb && (lb.firstChild?.textContent || lb.textContent));
                    kind = 'field';
                } else if (el.matches('.nim-check')) {
                    text = clean(el.querySelector('span:not(.nim-switch)')?.firstChild?.textContent || el.textContent);
                    kind = 'field';
                } else if (el.matches('.nim-sub')) {
                    text = clean(el.textContent);
                    kind = 'field';
                } else {
                    text = clean(el.textContent);
                    kind = 'btn';
                    if (el.closest('.nim-field')) return;
                }
                if (!text || text.length > 40) return;
                const card = el.closest('details.nim-card');
                const where = [TAB_NAMES[tab], card && card !== el ? clean(card.querySelector('.nim-card-title')?.textContent) : ''].filter(Boolean).join(' › ');
                const desc = kind === 'card' ? clean(el.querySelector('.nim-card-desc, .nim-res-state')?.textContent) : '';
                out.push({ text, kind, where, desc, el, tab });
            });
        });
        // 页面外的入口
        out.push({ text: '原文搜索、看原文', kind: 'btn', where: '右上角 🔍', desc: '', action: () => openFind('text') });
        out.push({ text: '搜改后正文、和原文对比（查哪层改了称呼）', kind: 'btn', where: '右上角 🔍', desc: '', action: () => openFind('out') });
        out.push({ text: '目录、空章', kind: 'btn', where: '右上角 🔍', desc: '', action: () => openFind('toc') });
        out.push({ text: '搜大纲（剧情、人物、雷点、改写指令）', kind: 'btn', where: '右上角 🔍', desc: '', action: () => openFind('outline') });
        return out;
    }

    /** 设置页像手机设置一样：列表里点一项进二级页，点标题栏返回 */
    function syncSettingsPage(opened) {
        const panel = document.querySelector('#nim-modal [data-panel="settings"]');
        if (!panel) return;
        const cards = [...panel.querySelectorAll('.nim-set-list > details.nim-card')];
        if (opened && opened.open) cards.forEach((d) => d !== opened && d.open && (d.open = false));
        const sub = cards.some((d) => d.open);
        const cur = cards.find((d) => d.open);
        if ($('nim-head-title') && State.tab === 'settings') $('nim-head-title').textContent = cur ? cur.querySelector('.nim-card-title').textContent : '设置';
        if (sub !== panel.classList.contains('sub')) {
            panel.classList.toggle('sub', sub);
            const body = document.querySelector('#nim-modal .nim-body');
            if (body) body.scrollTop = 0;
        }
    }

    const setSearch = { moved: [] };

    /** 搜索时借出去的设置项放回原来的位置 */
    function restoreSetSearch() {
        for (const m of setSearch.moved.reverse()) if (m.mark.parentNode) m.mark.replaceWith(m.el);
        setSearch.moved = [];
    }

    /** 搜设置：搜到的设置项本身搬到结果里，直接改，不用点进去 */
    function renderSetSearch() {
        const panel = document.querySelector('#nim-modal [data-panel="settings"]');
        const box = $('nim-set-results');
        if (!panel || !box) return;
        const q = $('nim-set-q').value.trim().toLowerCase();
        restoreSetSearch();
        panel.classList.toggle('searching', !!q);
        box.hidden = !q;
        box.innerHTML = '';
        if (!q) return;
        const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
        findUi.index = buildFeatureIndex();
        const fields = [...panel.querySelectorAll('.nim-set-list .nim-field, .nim-set-list .nim-check')].filter((el) => {
            if (el.parentElement.closest('.nim-field, .nim-check')) return false;
            if (!el.querySelector('[data-key], [data-map-set]')) return false;
            const card = el.closest('details.nim-card');
            const where = card ? clean(card.querySelector('.nim-card-title').textContent) : '';
            return (clean(el.textContent) + ' ' + where).toLowerCase().includes(q);
        });
        // 名字里就有这个词的排前面，其次是常用的
        const rank = (el) => {
            const lb = el.querySelector(':scope>label') || el;
            const name = clean(lb.firstChild && lb.firstChild.nodeType === 3 ? lb.firstChild.textContent : lb.textContent.slice(0, 30)).toLowerCase();
            const nm = el.matches('.nim-check') ? clean(el.textContent).toLowerCase().slice(0, 30) : name;
            return (nm.includes(q) ? 0 : 2) + (el.closest('.nim-adv') ? 1 : 0);
        };
        fields.sort((x, y) => rank(x) - rank(y));
        const sum = document.createElement('div');
        sum.className = 'nim-find-sum';
        sum.textContent = fields.length ? `找到 ${fields.length} 项设置，直接在这里改，不用点进去。` : '没有叫这个的设置。换个说法试试，比如「模型」「广告」「标题」「表格」。';
        box.appendChild(sum);
        for (const el of fields.slice(0, 40)) {
            const card = el.closest('details.nim-card');
            const wrap = document.createElement('section');
            wrap.className = 'nim-sr';
            const where = document.createElement('div');
            where.className = 'nim-sr-where';
            where.textContent = [card ? clean(card.querySelector('.nim-card-title').textContent) : '', el.closest('.nim-adv') ? '不常用' : ''].filter(Boolean).join(' · ');
            const mark = document.createComment('nim-sr');
            el.before(mark);
            wrap.append(where, el);
            box.appendChild(wrap);
            setSearch.moved.push({ el, mark });
        }
        // 不是设置项的入口（按钮、别的页的功能）：列在下面，点了带过去
        const seen = new Set();
        const others = findUi.index.filter((it) => {
            if (it.kind === 'field' && it.tab === 'settings') return false;
            if (!(it.text.toLowerCase().includes(q) || it.desc.toLowerCase().includes(q))) return false;
            const k = it.text + '|' + it.where;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        });
        if (others.length) {
            const sec = document.createElement('div');
            sec.className = 'nim-sr-others';
            sec.innerHTML =
                '<div class="nim-set-gtitle">不是设置，但可能是你要找的</div><div class="nim-sr-list">' +
                others
                    .slice(0, 20)
                    .map((it) => `<button class="nim-hit nim-sr-go" data-feat="${findUi.index.indexOf(it)}"><span class="nim-sr-go-main"><b>${esc(it.text)}</b><span class="nim-muted">${esc(it.where)}</span></span><span class="nim-sr-go-act">带我去</span></button>`)
                    .join('') +
                '</div>';
            box.appendChild(sec);
        }
    }

    /** 设置首页：每组后面写着现在的值，改过几项也标出来 */
    function renderSetHub() {
        const s = State.settings;
        if (!s || !$('nim-modal')) return;
        // 书架上还有别的书：可以把它的设置抄过来
        const copyRow = $('nim-set-copy-row');
        const copySel = $('nim-set-copy-from');
        if (copyRow && copySel && document.activeElement !== copySel) {
            const others = hub.otherBooks(ctx.id);
            const keep = copySel.value;
            copySel.innerHTML = '<option value="">选一本小说…</option>' + others.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('');
            if (others.some((b) => b.id === keep)) copySel.value = keep;
            copyRow.hidden = !others.length;
        }
        if ($('nim-set-maxrun-n')) $('nim-set-maxrun-n').textContent = String(hub.maxRun());
        const d = defaultSettings();
        const lines = (v) => (Array.isArray(v) ? v : String(v || '').split('\n')).map((x) => String(x).trim()).filter(Boolean).length;
        const optText = (group, key) => {
            const f = FIELDS[group].find((x) => x.key === key);
            const seg = SEG_LABELS[key];
            const v = getPath(s, key);
            if (seg && seg[v]) return seg[v];
            const o = f && f.options && f.options.find((x) => String(x[0]) === String(v));
            return o ? shortLabel(o[1]) : '';
        };
        const lo = Number(s.expansionRatio) || 0;
        const hi = Number(s.expansionMax) || 0;
        const expand = !lo && !hi ? '扩写不限' : !hi ? `扩写至少 ${lo}%` : `扩写 ${lo}–${hi}%`;
        const cats = (s.worldbookCategories || []).filter((c) => c && c.enabled !== false).length;
        const tpl = State.tableTemplate;
        const presetOn = ((s.preset && s.preset.entries) || []).filter((x) => x && x.enabled !== false).length;
        const sums = {
            api: s.apiEndpoint && s.apiModel ? `${s.apiModel} · 温度 ${s.temperature}` : '还没填接口地址和模型',
            preset: presetOn ? `${(s.preset && s.preset.name) || '插件默认'} · ${presetOn} 条开着` : '',
            rewrite: `${expand} · ${s.divergenceEnabled ? `改写规则 ${lines(s.divergenceRules)} 条` : '剧情改写没开'} · 审阅：${optText('rewrite', 'reviewMode')}`,
            alias: `主角${s.protagonistName ? `「${s.protagonistName}」` : '让 AI 认'}换成${s.aliasMode === 'custom' ? `「${s.aliasTarget || '{{user}}'}」` : s.aliasMode === 'persona' ? '当前用户名' : ' {{user}}'} · 标签 ${s.titleTag || '无'} / ${s.bodyTag || '无'}`,
            translate: `${s.translateMode === 'off' ? '不翻译' : s.translateMode === 'on' ? '总是翻译' : s.translateMode === 'full' ? '整层输出' : '外文自动翻译'} · 「${s.titleFormat || ''}」 · ${s.imageMode === 'off' ? '不带插图' : '带插图'}`,
            wb: s.worldbookEnabled ? `提取 ${cats} 类${s.plotSummaryEntries ? ' · 摘要做成剧情条目' : ''}${s.floorSummaryEnabled ? ' · 每层楼里也写摘要' : ''}` : '没开，不提取世界书',
            stwb: s.stWorldEnabled ? '开着：酒馆里开着的世界书会当作写作要求' : '没开',
            table: s.tablesEnabled ? `${tpl ? `${tpl.tables.length} 张表` : '还没导入模板'} · ${(s.tableRoles && s.tableRoles.summaryThreshold) || 0} 条事件做一次大总结` : '没开，不填表格',
            file: `每层 ${s.layerChars} 字 · 广告规则 ${lines(s.adPatterns)} 条 · 水印规则 ${lines(s.inlineAdPatterns)} 条`,
            multi: `现在是 ${hub.maxRun()} 本`,
            mapcfg: `同时扫 ${s.mapConcurrency || 3} 层 · 雷点清单 ${lines(s.mapToxic) || '跟改写规则'}${lines(s.mapToxic) ? ' 条' : ''}`,
        };
        for (const [id, text] of Object.entries(sums)) {
            const el = document.querySelector(`#nim-modal [data-sum="${id}"]`);
            if (el && text) el.textContent = text;
        }
        const groups = { rewrite: ['rewrite'], alias: ['alias'], translate: ['translate'], wb: ['worldbook'], stwb: ['stwb'], table: ['table'], file: ['layer'] };
        for (const [id, gs] of Object.entries(groups)) {
            let n = 0;
            for (const g of gs) for (const f of FIELDS[g]) if (JSON.stringify(getPath(s, f.key) ?? null) !== JSON.stringify(getPath(d, f.key) ?? null)) n++;
            const el = document.querySelector(`#nim-modal [data-chg="${id}"]`);
            if (el) {
                el.hidden = !n;
                el.textContent = `改过 ${n} 项`;
            }
        }
        const calc = document.querySelector('#nim-modal [data-calc="expand"]');
        if (calc) {
            const L = Number(s.layerChars) || 0;
            const a = Math.round((L * lo) / 100);
            const b = Math.round((L * hi) / 100);
            calc.textContent = !lo && !hi ? '现在不要求补字，也不限制补多少。' : `按现在每层 ${L} 字算，一层${!hi ? `至少补 ${a} 字，不设上限` : !lo ? `最多补 ${b} 字，不用补的层可以不补` : `大约补 ${a} 到 ${b} 字`}。`;
        }
    }

    /** 右上角返回：在某一组里就回设置首页，在首页就回来的那一页 */
    function settingsBack() {
        const panel = document.querySelector('#nim-modal [data-panel="settings"]');
        if ($('nim-set-q') && $('nim-set-q').value) {
            $('nim-set-q').value = '';
            return renderSetSearch();
        }
        const open = panel && panel.querySelector('.nim-set-list > details.nim-card[open]');
        if (open) {
            open.open = false;
            return syncSettingsPage();
        }
        switchTab(State.prevTab && State.prevTab !== 'settings' ? State.prevTab : 'file');
    }

    function goToEl(el, tab) {
        $('nim-find').hidden = true;
        if ($('nim-set-q') && $('nim-set-q').value) {
            $('nim-set-q').value = '';
            renderSetSearch();
        }
        // 设置项本身可能是藏起来的下拉框：滚到、闪的是它外面那一行
        if (el.matches('[data-key], [data-map-set]')) el = el.closest('.nim-field, .nim-check') || el;
        switchTab(tab);
        let d = el.closest('details');
        while (d) {
            d.open = true;
            d = d.parentElement && d.parentElement.closest('details');
        }
        if (el.matches('details')) el.open = true;
        syncSettingsPage(el.closest('[data-panel="settings"] .nim-set-list > details.nim-card'));
        requestAnimationFrame(() => {
            el.scrollIntoView({ block: el.matches('details, .nim-res') ? 'start' : 'center' });
            el.classList.remove('nim-flash');
            void el.offsetWidth;
            el.classList.add('nim-flash');
        });
    }

    function renderFind() {
        const box = $('nim-find-body');
        const q = $('nim-find-q').value.trim();
        findUi.q = q;
        document.querySelectorAll('#nim-find [data-find-mode]').forEach((b) => b.classList.toggle('on', b.dataset.findMode === findUi.mode));
        $('nim-find-q').placeholder = findUi.mode === 'text' ? '搜原文：人名、台词、情节…（/正则/ 也行）' : findUi.mode === 'out' ? '搜改后正文，和原文对比：称呼、名字…' : findUi.mode === 'outline' ? '搜大纲：剧情、人物、雷点、改写指令…' : findUi.mode === 'toc' ? '筛选章节标题' : '找功能或设置，例如 雷点、模型、清洗';
        const e = State.engine;
        const noBook = '<div class="nim-empty">先在「总览」页选一本小说</div>';
        if (findUi.mode === 'text') {
            if (!e || !e.layers.length) return (box.innerHTML = noBook);
            if (!q) return (box.innerHTML = '<div class="nim-empty">输入关键词搜全书原文，点结果直接跳到那一处。<br>英文不分大小写；用 /.../ 包起来按正则搜。</div>');
            const r = PM.searchLayers(e.layers, q, { limit: 400, isChapterTitle: chapterTest1() });
            findUi.hits = r.hits;
            if (r.bad) return (box.innerHTML = '<div class="nim-empty">正则写得不对</div>');
            if (!r.total) return (box.innerHTML = '<div class="nim-empty">全书没有找到</div>');
            const layers = new Set(r.hits.map((h) => h.layer)).size;
            box.innerHTML =
                `<div class="nim-find-sum">共 ${fmtNum(r.total)} 处${r.total > r.hits.length ? `，先列前 ${r.hits.length} 处` : `，在 ${layers} 层里`}</div>` +
                r.hits
                    .map(
                        (h, k) =>
                            `<button class="nim-hit" data-hit="${k}"><div class="nim-hit-where"><b>第 ${h.layer + 1} 层</b>${h.chapter ? ` · ${esc(h.chapter)}` : ''}</div><div class="nim-hit-text">${esc(h.before)}<mark class="nim-hl">${esc(h.match)}</mark>${esc(h.after)}</div></button>`,
                    )
                    .join('');
            return;
        }
        if (findUi.mode === 'out') {
            if (!e || !e.layers.length) return (box.innerHTML = noBook);
            const outs = outputLayers(e);
            if (!outs.length) return (box.innerHTML = '<div class="nim-empty">还没有处理完的层</div>');
            if (!q) return (box.innerHTML = '<div class="nim-empty">搜处理后的正文（补丁、改写之后的样子），同时和原文比：哪一层的次数变了会列在最上面，适合查某个称呼、名字被哪几层改掉了。<br>英文不分大小写；用 /.../ 包起来按正则搜。</div>');
            const r = PM.searchLayers(outs, q, { limit: 400, isChapterTitle: chapterTest1() });
            if (r.bad) return (box.innerHTML = '<div class="nim-empty">正则写得不对</div>');
            findUi.hits = r.hits;
            // 每层原文和改后各有几处，次数不一样的层就是改过的
            const diff = [];
            let srcTotal = 0;
            for (const o of outs) {
                const a = PM.searchLayers([e.layers[o.index]], q, { limit: 0 }).total;
                const b = PM.searchLayers([o], q, { limit: 0 }).total;
                srcTotal += a;
                if (a !== b) diff.push({ layer: o.index, a, b });
            }
            const diffHtml = diff.length
                ? `<div class="nim-find-sum">有 ${diff.length} 层次数和原文不一样（点开看改后，里面能跳到原文对照）</div>` +
                  diff
                      .map(
                          (d) =>
                              `<button class="nim-hit warn" data-src-layer="${d.layer}"><div class="nim-hit-where"><b>第 ${d.layer + 1} 层</b> · 原文 ${d.a} 处 → 改后 ${d.b} 处</div></button>`,
                      )
                      .join('')
                : '<div class="nim-find-sum">已处理的层里，每层的次数都和原文一样</div>';
            box.innerHTML =
                `<div class="nim-find-sum">已处理的 ${outs.length} 层：原文 ${fmtNum(srcTotal)} 处，改后 ${fmtNum(r.total)} 处</div>` +
                diffHtml +
                (r.total ? `<div class="nim-find-sum">改后正文里的${r.total > r.hits.length ? `前 ${r.hits.length} 处` : ` ${r.total} 处`}</div>` : '') +
                r.hits
                    .map(
                        (h, k) =>
                            `<button class="nim-hit" data-ohit-out="${k}"><div class="nim-hit-where"><b>第 ${h.layer + 1} 层（改后）</b>${h.chapter ? ` · ${esc(h.chapter)}` : ''}</div><div class="nim-hit-text">${esc(h.before)}<mark class="nim-hl">${esc(h.match)}</mark>${esc(h.after)}</div></button>`,
                    )
                    .join('');
            return;
        }
        if (findUi.mode === 'outline') {
            if (!e || !e.layers.length) return (box.innerHTML = noBook);
            const scanned = e.layers.filter((l) => PM.layerPlan(State.plan, l.index).scan).length;
            if (!q) return (box.innerHTML = `<div class="nim-empty">搜剧情地图里每层的一句话、摘要、人物、关系、雷点，和你写的改写指令、新大纲、备注。点结果跳到剧情地图的那一层。${scanned ? '' : '<br>还没预扫描，只能搜到你自己写的安排。'}</div>`);
            const r = PM.searchPlan(e.layers, State.plan, q, { limit: 400 });
            findUi.ohits = r.hits;
            if (r.bad) return (box.innerHTML = '<div class="nim-empty">正则写得不对</div>');
            if (!r.total) return (box.innerHTML = `<div class="nim-empty">大纲里没有找到${scanned < e.layers.length ? `（还有 ${e.layers.length - scanned} 层没扫描）` : ''}。想在原文里找，切到「原文」。</div>`);
            const layers = new Set(r.hits.map((h) => h.layer)).size;
            box.innerHTML =
                `<div class="nim-find-sum">共 ${fmtNum(r.total)} 处，在 ${layers} 层里</div>` +
                r.hits
                    .map(
                        (h, k) =>
                            `<button class="nim-hit" data-ohit="${k}"><div class="nim-hit-where"><b>第 ${h.layer + 1} 层</b> · ${esc(h.field)}${h.count > 1 ? ` · ${h.count} 处` : ''}</div><div class="nim-hit-text">${esc(h.before)}<mark class="nim-hl">${esc(h.match)}</mark>${esc(h.after)}</div></button>`,
                    )
                    .join('');
            return;
        }
        if (findUi.mode === 'toc') {
            if (!e || !e.layers.length) return (box.innerHTML = noBook);
            const toc = PM.chapterIndex(e.layers);
            const empties = emptyChapterInfo();
            const ql = q.toLowerCase();
            const list = q ? toc.filter((c) => c.title.toLowerCase().includes(ql)) : toc;
            const emptyHtml = empties.length
                ? `<div class="nim-alert warn"><b>${empties.length} 章没有正文</b>（清洗后只剩标题，多半被盗版站替换了），已从正文里去掉。点一章看它在原文里的样子。</div>` +
                  empties
                      // 编号用筛选之前的：点开时是按完整列表取的，搜过以后不能串到别的章
                      .map((x, k) => ({ x, k }))
                      .filter(({ x }) => !q || x.title.toLowerCase().includes(ql))
                      .map(({ x, k }) => `<button class="nim-hit warn" data-empty="${k}"><div class="nim-hit-where"><b>${esc(x.title)}</b>${x.layer !== null ? ` · 在第 ${x.layer + 1} 层附近` : ''}</div><div class="nim-hit-text">${x.after ? esc(x.after) : '（标题后面什么都没有）'}</div></button>`)
                      .join('')
                : '';
            box.innerHTML =
                emptyHtml +
                `<div class="nim-find-sum">共 ${fmtNum(toc.length)} 章${q ? `，筛出 ${list.length} 章` : ''}</div>` +
                (list.length
                    ? list
                          .slice(0, 3000)
                          .map((c) => `<button class="nim-toc" data-toc-layer="${c.layer}" data-toc="${esc(c.title)}"><span class="nim-toc-title">${esc(c.title)}</span><span class="nim-muted">第 ${c.layer + 1} 层</span></button>`)
                          .join('')
                    : `<div class="nim-empty">${q && toc.length ? '没有标题里带这个词的章节' : '没有识别出章节标题，可以在设置「分层与清洗」里改章节标题规则'}</div>`);
            return;
        }
        // 功能和设置
        findUi.index = buildFeatureIndex();
        const ql = q.toLowerCase();
        if (!q) {
            // 没输入时列出每页有哪些功能，当成功能目录
            const byTab = {};
            for (const it of findUi.index) if (it.kind === 'card' && it.el) (byTab[it.tab] = byTab[it.tab] || []).push(it);
            box.innerHTML =
                '<div class="nim-find-sum">每一页都有什么，点一下直接过去</div>' +
                Object.entries(TAB_NAMES)
                    .map(([tab, name]) => {
                        const items = findUi.index.filter((it) => it.tab === tab && it.kind === 'card');
                        return `<div class="nim-find-group"><div class="nim-find-gtitle">${name}</div>${items.length ? items.map((it) => `<button class="nim-hit" data-feat="${findUi.index.indexOf(it)}"><div class="nim-hit-where"><b>${esc(it.text)}</b></div>${it.desc ? `<div class="nim-hit-text">${esc(it.desc)}</div>` : ''}</button>`).join('') : `<button class="nim-hit" data-tab-go="${tab}"><div class="nim-hit-where"><b>打开「${name}」</b></div></button>`}</div>`;
                    })
                    .join('');
            return;
        }
        const seen = new Set();
        const list = findUi.index.filter((it) => {
            if (!(it.text.toLowerCase().includes(ql) || it.desc.toLowerCase().includes(ql) || it.where.toLowerCase().includes(ql))) return false;
            const k = it.text + '|' + it.where;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        });
        box.innerHTML = list.length
            ? list
                  .slice(0, 80)
                  .map((it) => `<button class="nim-hit" data-feat="${findUi.index.indexOf(it)}"><div class="nim-hit-where"><b>${esc(it.text)}</b><span class="nim-tag">${it.kind === 'card' ? '版块' : it.kind === 'field' ? '设置项' : '按钮'}</span></div><div class="nim-hit-text">${esc(it.where)}${it.desc ? ` · ${esc(it.desc)}` : ''}</div></button>`)
                  .join('')
            : '<div class="nim-empty">没有找到这个功能。换个说法试试，比如「模型」「雷点」「广告」「标题」。</div>';
    }

    let emptyCache = { key: '', list: [] };
    function emptyChapterInfo() {
        const e = State.engine;
        const titles = (e && e.stats && e.stats.emptyChapters) || [];
        if (!titles.length) return [];
        const key = `${State.fileName}|${State.text.length}|${titles.length}|${e.layers.length}`;
        if (emptyCache.key !== key) emptyCache = { key, list: PM.locateEmptyChapters(State.text, titles, e.layers, chapterTest1()) };
        return emptyCache.list;
    }

    /** 空章在原文里的样子：标题和后面到下一章之前的原文 */
    function openEmptyChapter(k) {
        const x = emptyChapterInfo()[k];
        if (!x) return;
        // 前面几行 + 这一行（高亮）+ 后面到下一章之前的内容，看得出它夹在哪里
        const lines = [];
        if (x.before) lines.push('……', x.before);
        lines.push(x.title, x.after || '（这一行后面直接就是下一章，没有内容）');
        if (x.next) lines.push(x.next, '……');
        openSource(null, { excerpt: lines.join('\n'), title: '空章在原文里的位置', query: x.title, gotoLayer: x.layer });
        $('nim-src-sub').textContent = x.layer !== null ? `高亮的就是这一章，在第 ${x.layer + 1} 层附近。清洗时整章去掉了，不是章节的话去设置改章节标题规则` : '原文里没找到这一行';
    }

    function bindFind() {
        const sheet = $('nim-find');
        sheet.addEventListener('click', (ev) => {
            if (ev.target === sheet || ev.target.closest('[data-find="close"]')) return (sheet.hidden = true);
            const m = ev.target.closest('[data-find-mode]');
            if (m) {
                findUi.mode = m.dataset.findMode;
                $('nim-find-q').value = '';
                return renderFind();
            }
            const hit = ev.target.closest('[data-hit]');
            if (hit) {
                const h = findUi.hits[Number(hit.dataset.hit)];
                return openSource(h.layer, { query: findUi.q, nth: h.nth });
            }
            const oo = ev.target.closest('[data-ohit-out]');
            if (oo) {
                const h = findUi.hits[Number(oo.dataset.ohitOut)];
                const r = State.engine.results[h.layer];
                return openSource(h.layer, { query: findUi.q, nth: h.nth, excerpt: (r.finalParas || []).join('\n'), title: `第 ${h.layer + 1} 层（改后）`, gotoLayer: h.layer });
            }
            const sl = ev.target.closest('[data-src-layer]');
            if (sl) {
                const i = Number(sl.dataset.srcLayer);
                return openSource(i, { query: findUi.q, excerpt: (State.engine.results[i].finalParas || []).join('\n'), title: `第 ${i + 1} 层（改后）`, gotoLayer: i });
            }
            const oh = ev.target.closest('[data-ohit]');
            if (oh) {
                const h = findUi.ohits[Number(oh.dataset.ohit)];
                sheet.hidden = true;
                switchTab('map');
                if (h.field === '改写指令' || h.field === '新大纲' || h.field === '插入剧情' || h.field === '备注') mapUi.editOpen = true;
                revealMapLayer(h.layer);
                mapUi.editOpen = false;
                return;
            }
            const toc = ev.target.closest('[data-toc]');
            if (toc) return openSource(Number(toc.dataset.tocLayer), { chapter: toc.dataset.toc });
            const em = ev.target.closest('[data-empty]');
            if (em) return openEmptyChapter(Number(em.dataset.empty));
            const ft = ev.target.closest('[data-feat]');
            if (ft) {
                const it = findUi.index[Number(ft.dataset.feat)];
                if (it.action) return it.action();
                return goToEl(it.el, it.tab);
            }
            const tg = ev.target.closest('[data-tab-go]');
            if (tg) {
                sheet.hidden = true;
                switchTab(tg.dataset.tabGo);
            }
        });
        let t = 0;
        $('nim-find-q').addEventListener('input', () => {
            clearTimeout(t);
            t = setTimeout(renderFind, findUi.mode === 'text' ? 300 : 120);
        });
        $('nim-find-q').addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                clearTimeout(t);
                renderFind();
                ev.target.blur();
            }
        });
    }

    function findSheetHtml() {
        return `<div id="nim-find" class="nim-sheet" hidden><div class="nim-sheet-box nim-findbox" role="dialog" aria-label="搜索">
          <div class="nim-sheet-head nim-find-head">
            <div class="nim-search-in grow"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg><input id="nim-find-q" type="search" enterkeyhint="search"></div>
            <button class="nim-icon-btn" data-find="close" title="关闭">✕</button>
          </div>
          <div class="nim-seg"><button data-find-mode="text">原文</button><button data-find-mode="out">改后</button><button data-find-mode="outline">大纲</button><button data-find-mode="toc">目录</button><button data-find-mode="ui">功能</button></div>
          <div id="nim-find-body" class="nim-sheet-body nim-find-body"></div>
        </div></div>`;
    }

    const wrUi = { text: '', total: 0, summary: '' };

    /** 词语替换写进已生成的层之前，先列出每条规则换了几处、在哪一层哪一块，带前后文 */
    function openReplacePreview(text) {
        const { rules, hits } = State.engine.previewReplaceInResults(text);
        if (!hits.length) return toast('已生成的层里没有要替换的词', 'info');
        wrUi.text = text;
        wrUi.rules = rules;
        wrUi.hits = hits;
        // 每次打开默认全选；只想换表格就把别的点掉
        wrUi.scope = new Set(C.REPLACE_SCOPES);
        // 单独取消勾选的那几处（hit.id）
        wrUi.off = new Set();
        renderReplacePreview();
        $('nim-wr').hidden = false;
    }

    /** 词语替换预览：上面一排选「只替换哪里」，下面只列选中的那几处 */
    function renderReplacePreview() {
        const all = wrUi.hits;
        const inScope = all.filter((h) => wrUi.scope.has(h.where));
        const hits = inScope.filter((h) => !wrUi.off.has(h.id));
        wrUi.total = hits.length;
        wrUi.summary = wrUi.rules
            .map((r, ri) => ({ text: r.text, count: hits.filter((h) => h.rule === ri).length }))
            .filter((r) => r.count)
            .map((r) => `${r.text}（${r.count} 处）`)
            .join('；');
        const MAX = 500;
        const row = (h) => {
            const on = !wrUi.off.has(h.id);
            return `<li class="nim-wr-hit ${on ? '' : 'off'}" data-wr-hit="${h.id}"><label class="nim-wr-pick"><input type="checkbox" data-wr-hit-box="${h.id}" ${on ? 'checked' : ''}><span><span class="nim-cl-chap">第 ${h.layer + 1} 层 · ${esc(h.where)}${on ? '' : ' · 不换'}</span><span class="nim-wr-line">${esc(h.pre)}<del class="nim-cl-mark">${esc(h.from)}</del><ins class="nim-wr-to">${esc(h.to) || '（删掉）'}</ins>${esc(h.post)}</span></span></label></li>`;
        };
        const groups = wrUi.rules
            .map((r, ri) => {
                const shown = inScope.filter((h) => h.rule === ri);
                const list = shown.filter((h) => !wrUi.off.has(h.id));
                const where = {};
                for (const h of list) where[h.where] = (where[h.where] || 0) + 1;
                const layers = new Set(list.map((h) => h.layer)).size;
                const offN = shown.length - list.length;
                const info = shown.length ? `${list.length} 处，${layers} 层（${Object.entries(where).map(([k, n]) => `${k} ${n}`).join('、') || '都取消了'}）${offN ? `，取消了 ${offN} 处` : ''}` : '没有匹配';
                const tools = shown.length ? `<div class="nim-row nim-wr-tools"><button class="nim-btn sm" data-wr-group="${ri}" data-v="on">这组全换</button><button class="nim-btn sm" data-wr-group="${ri}" data-v="off">这组都不换</button><span class="nim-muted">点一条就能取消或选上</span></div>` : '';
                return `<details class="nim-cl-group" ${shown.length ? '' : 'disabled'}><summary>${esc(r.text)}<span class="nim-muted">${info}</span></summary>${tools}<ul class="nim-cl-list">${shown.slice(0, MAX).map(row).join('')}</ul>${shown.length > MAX ? `<div class="nim-muted">太多了，只列出前 ${MAX} 处（后面的用「这组都不换」或上面的范围按钮控制）</div>` : ''}</details>`;
            })
            .join('');
        const chips = C.REPLACE_SCOPES.map((k) => {
            const n = all.filter((h) => h.where === k).length;
            return `<button class="nim-chip ${n && wrUi.scope.has(k) ? 'on' : ''}" data-wr-scope="${k}" aria-pressed="${!!n && wrUi.scope.has(k)}" ${n ? '' : 'disabled'}>${k} <span class="nim-chip-n">${n}</span></button>`;
        }).join('');
        const keep = snapshotUi($('nim-wr-body'), '');
        $('nim-wr-body').innerHTML =
            `<div class="nim-wr-scope"><div class="nim-sub" style="margin-top:0">只替换哪里（点一下取消或选上）</div><div class="nim-wr-chips">${chips}</div></div>` +
            `<div class="nim-muted">选中的地方共 ${hits.length} 处${inScope.length > hits.length ? `（单独取消了 ${inScope.length - hits.length} 处）` : ''}。展开每条规则，点一处就能取消这处不换。红色删除线是原来的字，绿色是换成的字。改完不能撤销，只能重跑那一层。</div>` +
            groups;
        restoreUi($('nim-wr-body'), keep, '');
        const ok = document.querySelector('#nim-wr [data-wr="apply"]');
        if (ok) {
            ok.disabled = !hits.length;
            ok.textContent = hits.length ? `确认替换 ${hits.length} 处` : '没有选中要换的';
        }
    }

    function replacePreviewHtml() {
        return `<div id="nim-wr" class="nim-sheet" hidden><div class="nim-sheet-box" role="dialog" aria-label="词语替换预览">
          <div class="nim-sheet-head"><b>词语替换会换掉这些</b><button class="nim-icon-btn" data-wr="close" title="关闭">✕</button></div>
          <div id="nim-wr-body" class="nim-sheet-body"></div>
          <div class="nim-sheet-foot"><span class="nim-grow-sp"></span><button class="nim-btn" data-wr="close">取消</button><button class="nim-btn primary" data-wr="apply">确认替换</button></div>
        </div></div>`;
    }

    function cleanLogHtml() {
        return `<div id="nim-cl" class="nim-sheet" hidden><div class="nim-sheet-box" role="dialog" aria-label="清掉的内容">
          <div class="nim-sheet-head"><b>清掉的内容</b><button class="nim-icon-btn" data-cl="close" title="关闭">✕</button></div>
          <div id="nim-cl-body" class="nim-sheet-body"></div>
          <div class="nim-sheet-foot"><button class="nim-btn" data-cl="close">关闭</button><button id="nim-cl-relayer" class="nim-btn primary" data-cl="relayer" hidden>重新分层，让保留生效</button></div>
        </div></div>`;
    }

    function wbToolHtml() {
        return `<div id="nim-wbt" class="nim-sheet" hidden><div class="nim-sheet-box" role="dialog" aria-label="整理世界书">
          <div class="nim-sheet-head"><b id="nim-wbt-title">整理世界书</b><button class="nim-icon-btn" data-wbt="close" title="关闭">✕</button></div>
          <div id="nim-wbt-body" class="nim-sheet-body"></div>
          <div class="nim-sheet-foot"><button class="nim-btn" data-wbt="close">关闭</button></div>
        </div></div>`;
    }

    function tableViewHtml() {
        return `<div id="nim-tbv" class="nim-sheet" hidden><div class="nim-sheet-box nim-tbv-box" role="dialog" aria-label="查看记忆表格">
          <div class="nim-sheet-head"><b>记忆表格</b><button class="nim-icon-btn" data-tbv="close" title="关闭">✕</button></div>
          <div class="nim-tbv-bar">
            <div id="nim-tbv-tabs" class="nim-tbv-tabs"></div>
            <div class="nim-row"><input id="nim-tbv-q" class="nim-input nim-grow" placeholder="搜这张表里的内容"><button id="nim-tbv-all" class="nim-btn sm ghost">全部展开</button><button id="nim-tbv-mode" class="nim-btn sm ghost">表格样式</button></div>
          </div>
          <div id="nim-tbv-rows" class="nim-sheet-body"></div>
        </div></div>`;
    }

    function presetEditHtml() {
        return `<div id="nim-pe" class="nim-sheet" hidden><div class="nim-sheet-box" role="dialog" aria-label="编辑预设条目">
          <div class="nim-sheet-head"><b>编辑条目</b><button class="nim-icon-btn" data-pe="cancel" title="关闭">✕</button></div>
          <div class="nim-sheet-body">
            <div class="nim-field"><label for="nim-pe-name">名称</label><input id="nim-pe-name" class="nim-input"></div>
            <div class="nim-grid">
              <div class="nim-field"><label for="nim-pe-role">身份</label><select id="nim-pe-role" class="nim-input"><option value="system">系统</option><option value="user">用户</option><option value="assistant">AI 助手</option></select></div>
              <div class="nim-field"><label for="nim-pe-pos">位置</label><select id="nim-pe-pos" class="nim-input"><option value="relative">相对</option><option value="depth">聊天中（按深度）</option></select></div>
            </div>
            <div id="nim-pe-depthrow">
              <div class="nim-grid">
                <div class="nim-field"><label for="nim-pe-depth">深度</label><input id="nim-pe-depth" class="nim-input" type="number" min="0" step="1"></div>
                <div class="nim-field"><label for="nim-pe-order">顺序</label><input id="nim-pe-order" class="nim-input" type="number" step="1"></div>
              </div>
              <div class="nim-muted">深度 0 放在本层提示词之后，深度 1 及以上放在它前面；同深度按顺序从小到大。</div>
            </div>
            <div class="nim-field"><label for="nim-pe-content">内容</label><textarea id="nim-pe-content" class="nim-input nim-textarea" rows="12" placeholder="要发送的提示词"></textarea></div>
          </div>
          <div class="nim-sheet-foot"><button class="nim-btn danger-ghost" data-pe="remove">删除</button><span class="nim-grow-sp"></span><button class="nim-btn" data-pe="cancel">取消</button><button class="nim-btn primary" data-pe="save">完成</button></div>
        </div></div>`;
    }

    // ============================================
    // 渲染
    // ============================================

    /** 滚动框是不是停在（接近）底部 */
    function atBottom(el) {
        return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    }

    function log(msg) {
        const el = $('nim-log');
        const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
        console.log(`[NovelImporter]${State.fileName ? `《${baseName()}》` : ''} ${msg}`);
        // 窗口关着、这本书在后台跑时界面上没有日志框：先记着，打开时补上
        State.logLines.push(line);
        if (State.logLines.length > 3000) State.logLines.splice(0, State.logLines.length - 2000);
        State.lastLog = msg;
        if (!el) return;
        const follow = atBottom(el);
        el.textContent = (el.textContent ? el.textContent + '\n' : '') + line;
        if (follow) el.scrollTop = el.scrollHeight;
        const last = $('nim-last-log');
        if (last) last.textContent = msg;
    }

    function setStatus(s) {
        const el = $('nim-status');
        if (el) el.textContent = s;
        // 总览和导入酒馆页没有底部进度条，状态同时写到页面里
        document.querySelectorAll('#nim-modal .nim-live').forEach((x) => (x.textContent = s));
    }

    let streamRaf = 0;
    function renderStream(info) {
        hub.bookLive(ctx.id);
        if (streamRaf) return;
        streamRaf = requestAnimationFrame(() => {
            streamRaf = 0;
            const lives = State.lives || new Map();
            const cur = lives.get(State.selected) || (State.lastLive && [...lives.values()].includes(State.lastLive) ? State.lastLive : null) || [...lives.values()].pop();
            if (cur) {
                info = cur.info;
                State.stream = cur.text;
                State.streamBody = cur.body;
                State.streamThinking = cur.thinking;
            }
            const el = $('nim-stream');
            if (!el) return;
            // 用户往上翻着看的时候不拉回底部；停在底部附近才跟着新内容走
            const follow = atBottom(el);
            const top = el.scrollTop;
            el.textContent = State.stream.length > 60000 ? '…' + State.stream.slice(-60000) : State.stream;
            el.scrollTop = follow ? el.scrollHeight : top;
            if (lvUi.src === 'stream') updateLiveViewer(State.stream, false);
            const what = info.purpose === 'card' ? '生成角色卡简介' : info.purpose === 'repair' ? `第 ${info.layer + 1} 层修格式` : info.purpose === 'wb-merge' ? `第 ${info.layer + 1} 层合并世界书旧条目` : info.purpose === 'wb-tool' ? '整理世界书' : info.purpose === 'json' ? `第 ${info.layer + 1} 层重新输出 JSON` : `第 ${info.layer + 1} 层输出`;
            const others = lives.size > 1 ? `（同时还有 ${lives.size - 1} 层在改）` : '';
            setStatus((State.streamThinking ? `${what.replace(/输出$/, '')}思考中 · ${State.stream.length} 字` : `${what}中 · ${State.streamBody || State.stream.length} 字`) + others);
        });
    }

    /** 标题栏上写的：这本书的名字（还没选小说就写插件名） */
    function headTitle() {
        return State.fileName ? baseName() : '小说导入改写';
    }

    function closeBookMenu() {
        const m = $('nim-book-menu');
        if (m) m.hidden = true;
    }

    /** 点书名：列出书架上所有的书和它们现在的状态，点一本就切过去 */
    function toggleBookMenu() {
        const m = $('nim-book-menu');
        if (!m || State.tab === 'settings') return;
        if (!m.hidden) return closeBookMenu();
        const books = hub.books();
        m.innerHTML =
            books
                .map(
                    (b) =>
                        `<button type="button" class="nim-book-item ${b.id === ctx.id ? 'cur' : ''}" data-book="${esc(b.id)}"><span class="nim-book-item-name">${esc(b.name || '小说')}</span><span class="nim-book-tag ${b.cls}">${esc(b.id === ctx.id ? '正在看' : b.tag)}</span></button>`,
                )
                .join('') + `<button type="button" class="nim-book-item all" data-book-shelf="1">‹ 回书架（添加、删除、同时跑几本）</button>`;
        m.hidden = false;
    }

    function switchTab(name) {
        // 设置是从右上角进去的一页：记住从哪来，返回时回去
        if (name === 'settings' && State.tab !== 'settings') State.prevTab = State.tab;
        State.tab = name;
        if (!$('nim-modal')) return; // 窗口关了：记下要去哪页，下次打开就在那页
        if (name !== 'settings' && $('nim-set-q') && $('nim-set-q').value) {
            $('nim-set-q').value = '';
            renderSetSearch();
        }
        $('nim-modal').classList.toggle('on-map', name === 'map');
        $('nim-modal').classList.toggle('on-run', name === 'run');
        $('nim-modal').classList.toggle('on-export', name === 'export');
        $('nim-modal').classList.toggle('on-settings', name === 'settings');
        if ($('nim-head-back')) $('nim-head-back').hidden = name !== 'settings';
        if ($('nim-head-title')) $('nim-head-title').textContent = headTitle();
        closeBookMenu();
        if (name === 'settings') {
            renderSetHub();
            syncSettingsPage();
        }
        if (name === 'map') renderMapFooter();
        document.querySelectorAll('#nim-modal .nim-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
        document.querySelectorAll('#nim-modal .nim-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
        const body = document.querySelector('#nim-modal .nim-body');
        if (body) body.scrollTop = 0;
        if (name === 'map') {
            fillMapFields();
            renderMap();
        }
    }

    /** 手机上分层列表和单层详情分两屏，点一层进详情，「返回」回列表 */
    // 手机上打开详情时列表被隐藏，滚动位置会丢；记下来，返回时滚回原处
    const listScroll = { body: 0, list: 0 };

    function openDetail(on) {
        const box = document.querySelector('#nim-modal .nim-runbox');
        const body = document.querySelector('#nim-modal .nim-body');
        const list = $('nim-layers');
        const narrow = window.matchMedia('(max-width: 760px)').matches;
        const wasOpen = !!(box && box.classList.contains('detail-open'));
        if (on && !wasOpen) {
            listScroll.body = body ? body.scrollTop : 0;
            listScroll.list = list ? list.scrollTop : 0;
        }
        if (box) box.classList.toggle('detail-open', !!on);
        if ($('nim-modal')) $('nim-modal').classList.toggle('in-detail', !!on);
        if (body && on && narrow) body.scrollTop = 0;
        if (!on && wasOpen && narrow) {
            if (list) list.scrollTop = listScroll.list;
            if (body) body.scrollTop = listScroll.body;
        }
    }

    function layerState(r, i, e) {
        if (e.editing && e.editing.has(i)) return 'running';
        if (e.reviewing === i) return 'review';
        if (!r) return 'todo';
        return r.status;
    }

    const STATE_TEXT = { todo: '未开始', running: '处理中', done: '完成', failed: '失败', review: '待审阅' };

    /** 这层有哪几段 JSON 格式坏了、被跳过（宽松解析时留下的提示） */
    function jsonBroken(r) {
        if (!r || r.status !== 'done') return [];
        return (r.warnings || (r.parsed && r.parsed.warnings) || []).filter((w) => /^<(世界书|表格|改写判定)> 格式坏了/.test(String(w)));
    }

    const LAYER_FILTERS = [
        ['all', '全部', () => true],
        ['todo', '没处理', (r) => !r || r.status !== 'done'],
        ['warn', '有提醒', (r) => layerWarn(r)],
        ['rewrite', '改写', (r) => !!(r && (r.divergenceStart || r.inDivergence))],
    ];

    function renderLayers() {
        const el = $('nim-layers');
        const e = State.engine;
        if (!el) return;
        const chips = $('nim-layer-filters');
        if (!e || !e.layers.length) {
            if (chips) chips.innerHTML = '';
            el.innerHTML = '<div class="nim-empty">在「总览」选好小说后，这里会列出每一层</div>';
            return;
        }
        const n = e.layers.length;
        if (!LAYER_FILTERS.some((f) => f[0] === State.layerFilter)) State.layerFilter = 'all';
        const counts = {};
        const match = [];
        const test = LAYER_FILTERS.find((f) => f[0] === State.layerFilter)[2];
        for (let i = 0; i < n; i++) {
            const r = e.results[i];
            for (const [k, , fn] of LAYER_FILTERS) if (fn(r)) counts[k] = (counts[k] || 0) + 1;
            if (State.layerFilter !== 'all' && test(r)) match.push(i);
        }
        if (chips) chips.innerHTML = LAYER_FILTERS.map(([k, t]) => `<button class="nim-chip ${State.layerFilter === k ? 'on' : ''}" data-layer-filter="${k}">${t} <span class="nim-chip-n">${counts[k] || 0}</span></button>`).join('');
        // 上千层时只画选中层附近和正在跑的层附近，免得每层刷新都重排整个列表
        const runningAt = e.results.findIndex((r) => !r || r.status !== 'done');
        const focus = State.selected ?? (runningAt < 0 ? n - 1 : runningAt);
        let list;
        let before = 0;
        let after = 0;
        if (State.layerFilter === 'all') {
            const from = n > 300 ? Math.max(0, focus - 100) : 0;
            const to = n > 300 ? Math.min(n, from + 200) : n;
            list = [];
            for (let i = from; i < to; i++) list.push(i);
            before = from;
            after = n - to;
        } else {
            list = match.slice(0, 300);
            after = match.length - list.length;
        }
        const rows = [];
        // 停下来等审阅的层放在最上面，不用在列表里找
        if (e.reviewing !== null && !e.running) {
            const rr = e.results[e.reviewing];
            rows.push(
                `<div class="nim-review-card"><div class="nim-review-card-main"><b>第 ${e.reviewing + 1} 层等你审阅</b><span class="nim-muted">${esc(rr && rr.parsed ? rr.parsed.title || '' : '')}</span></div><button class="nim-btn primary sm" data-jump="${e.reviewing}">去审阅</button></div>`,
            );
        }
        // 世界书、表格、改写判定的 JSON 坏了被跳过的层：列表最上面汇总，几百层不用一层层翻
        const broken = [];
        e.results.forEach((r, k) => {
            const bad = jsonBroken(r);
            if (bad.length) broken.push({ k, bad });
        });
        if (broken.length && State.layerFilter !== 'warn')
            rows.push(
                `<div class="nim-alert warn nim-broken"><b>${broken.length} 层的 JSON 格式坏了，这些内容没更新：</b><div class="nim-row" style="flex-wrap:wrap;margin-top:6px">${broken
                    .slice(0, 30)
                    .map((b) => `<button class="nim-btn sm" data-jump="${b.k}" title="${esc(b.bad.join('；'))}">第 ${b.k + 1} 层 · ${esc(b.bad.map((x) => x.replace(/^<(.+?)>.*$/, '$1')).join('、'))}</button>`)
                    .join('')}</div><div class="nim-hint">点进去在「世界书」页用「只让 AI 重新输出这部分」补上，补好后这里自动消失</div></div>`,
            );
        if (before > 0) rows.push(`<div class="nim-more">前面还有 ${before} 层</div>`);
        for (const i of list) {
            const l = e.layers[i];
            const r = e.results[i];
            const st = layerState(r, i, e);
            const title = r && r.parsed ? r.parsed.title : (l.chapters[0] || l.paras[0].text).slice(0, 30);
            const flags = [];
            // 列表里标签用短字，给标题留地方；完整意思放 title 里
            if (r && r.parsed && r.parsed.nsfw === true) flags.push(`<span class="nim-tag" title="有色情内容">${esc(String(State.settings.nsfwMark ?? '🔞').trim() || '色情')}</span>`);
            if (r && r.divergenceStart) flags.push('<span class="nim-tag red" title="剧情改写起点">改写起点</span>');
            else if (r && r.inDivergence) flags.push('<span class="nim-tag orange" title="剧情改写中">改写中</span>');
            const bad = jsonBroken(r);
            if (bad.length) flags.push(`<span class="nim-tag red" title="${esc(bad.join('；'))}">JSON坏</span>`);
            if (r && r.patchStats && r.patchStats.failed.length) flags.push(`<span class="nim-tag" title="${r.patchStats.failed.length} 条补丁没对上">补丁×${r.patchStats.failed.length}</span>`);
            if (r && r.askedBigSummary) flags.push('<span class="nim-tag blue" title="这层写了大总结">总结</span>');
            if (l.translate) flags.push('<span class="nim-tag violet" title="翻译">译</span>');
            if (l.note) flags.push('<span class="nim-tag blue" title="这层有提前写好的提示词">专属</span>');
            const chars = l.chars >= 10000 ? `${(l.chars / 10000).toFixed(1)} 万字` : `${l.chars} 字`;
            rows.push(
                `<button class="nim-layer ${State.selected === i ? 'sel' : ''} is-${st}" data-i="${i}">
                   <span class="nim-layer-no">${i + 1}</span>
                   <span class="nim-layer-main"><span class="nim-layer-title">${esc(title)}</span><span class="nim-layer-sub"><span class="nim-layer-st">${STATE_TEXT[st] || ''}</span><span class="nim-layer-chars">${chars}</span>${flags.join('')}</span></span>
                   <span class="nim-dot ${st}"></span>
                 </button>`,
            );
        }
        if (!list.length) rows.push(`<div class="nim-empty">${State.layerFilter === 'warn' ? '没有需要你看的层' : State.layerFilter === 'todo' ? '全部处理完了' : '这个筛选下没有层'}</div>`);
        if (after > 0) rows.push(`<div class="nim-more">后面还有 ${after} 层</div>`);
        el.innerHTML = rows.join('');
        el.querySelectorAll('[data-jump]').forEach((d) =>
            d.addEventListener('click', () => {
                State.selected = Number(d.dataset.jump);
                openDetail(true);
                renderAll();
            }),
        );
        el.querySelectorAll('.nim-layer').forEach((d) =>
            d.addEventListener('click', () => {
                State.selected = Number(d.dataset.i);
                openDetail(true);
                renderAll();
            }),
        );
    }

    /** 3725000 → 「1 小时 2 分」；不到 1 分钟写「不到 1 分钟」 */
    function fmtDuration(ms) {
        const m = Math.round(ms / 60000);
        if (m < 1) return '不到 1 分钟';
        const h = Math.floor(m / 60);
        return h ? `${h} 小时${m % 60 ? ` ${m % 60} 分` : ''}` : `${m} 分钟`;
    }

    function renderProgress() {
        const e = State.engine;
        const total = e ? e.layers.length : 0;
        const done = e ? e.results.filter((r) => r && r.status === 'done').length : 0;
        const pct = total ? Math.round((done / total) * 100) : 0;
        const bar = $('nim-progress-bar');
        if (bar) bar.style.width = `${pct}%`;
        const t = $('nim-progress');
        const eta = e && done < total ? e.estimateRemaining() : 0;
        if (t) t.textContent = total ? `${done} / ${total} 层 · ${pct}%${eta ? ` · 约剩 ${fmtDuration(eta)}` : ''}` : '还没有分层';
        const tk = $('nim-tokens');
        if (tk) tk.textContent = e ? `${e.stats.estimated ? '估算 ' : ''}输入 ${fmtNum(e.stats.inputTokens)}${e.stats.cachedTokens ? `（缓存 ${fmtNum(e.stats.cachedTokens)}）` : ''} · 输出 ${fmtNum(e.stats.outputTokens)} tokens` : '';
    }

    /** 一层的用量：输入 / 输出（缓存命中）· 请求次数；没有真实用量时标「估算」 */
    function tokenText(t) {
        if (!t || !t.calls) return '';
        return `${t.estimated ? '估算 ' : ''}输入 ${fmtNum(t.input)}${t.cached ? `（缓存 ${fmtNum(t.cached)}）` : ''} · 输出 ${fmtNum(t.output)} tokens${t.calls > 1 ? ` · ${t.calls} 次请求` : ''}`;
    }

    function fmtNum(n) {
        n = Number(n) || 0;
        return n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(n);
    }

    /** 这一层 AI 写进世界书的条目：和前面的层比，标出新增还是更新 */
    function layerWorldbookHtml(e, i, r) {
        const wb = (r.parsed && r.parsed.worldbook) || {};
        const items = [];
        for (const [cat, entries] of Object.entries(wb)) for (const [name, it] of Object.entries(entries || {})) if (it && typeof it === 'object') items.push({ cat, name, it });
        if (!items.length) return `<div class="nim-sub">本层世界书</div><div class="nim-muted">这一层没有新增或更新条目</div>`;
        let before = {};
        let after = {};
        let aliases = [];
        try {
            before = (e.replay(i) || {}).worldbook || {};
            after = (e.replay(i + 1) || {}).worldbook || {};
            aliases = e.finalState().aliases || [];
        } catch (err) {
            /* 比不出来就都当新增 */
        }
        const target = C.aliasTargetOf(State.settings);
        const provided = new Set(r.providedNames || []);
        // 和合并时一样：名字一样，或一边的名字在另一边的关键词里
        const findOld = (cat, name, keys) => C.findEntryByKey(before, cat, name, keys);
        const rows = items.map((x) => {
            const keys = Array.isArray(x.it.关键词) ? x.it.关键词 : x.it.关键词 ? [String(x.it.关键词)] : [];
            const old = findOld(x.cat, x.name, keys);
            const shown = provided.has(`${x.cat}/${old}`);
            const kind = !old ? 'add' : State.settings.wbUpdateMode !== 'auto' ? (shown ? 'replace' : 'skip') : shown && !C.isPartialWbUpdate(x.it.内容, before[x.cat][old].内容) ? 'replace' : 'append';
            return { ...x, keys, old, kind };
        });
        const n = (k) => rows.filter((x) => x.kind === k).length;
        const TAG = { add: '新增', replace: '更新（整条改写）', append: '补充（接在旧内容后）', skip: '没用上（AI 没看到旧内容）' };
        return (
            `<details class="nim-fold" open><summary>本层世界书（${rows.length} 条：新增 ${n('add')}，更新 ${n('replace') + n('append')}${n('skip') ? `，没用上 ${n('skip')}` : ''}）</summary>` +
            `<div class="nim-muted">这里是 AI 这一层原样给的内容。同名或关键词对上的条目会并进同一条，导出时一个角色只有一条；AI 看过旧条目、整条改写时换了条目名，旧条目会改成新名字（旧名留在关键词里）。「整条改写」：AI 拿到了旧内容，回的是改好的完整版，直接替换；「补充」：这次没把旧内容发给 AI，或者 AI 只回了追加的一段，新内容接在旧内容后面（只在设置里选了「接在旧内容后面」时会这样）；「没用上」：设置为一律整条替换时，AI 没看到旧内容的条目不会拿来替换，旧内容保留。点「合并后的完整条目」看这一层处理完后条目的样子。称呼表里的名字导出时会换成 ${esc(target)}。</div><ul class="nim-wb-list">` +
            rows
                .map(({ cat, name, keys, old, kind }) => {
                    const asUser = aliases.includes(name);
                    // AI 看过旧条目又换了名字：合并时改了名，处理完的条目在新名字下
                    const renamed = old && old !== name && after[cat] && after[cat][name] && !after[cat][old];
                    const merged = old && after[cat] && after[cat][renamed ? name : old];
                    return `<li><div class="nim-wb-head"><span class="nim-pr-tag">${esc(cat)}</span><b>${esc(name)}</b><span class="nim-pr-tag ${kind === 'add' ? 'is-depth' : ''}">${TAG[kind]}</span>${old && old !== name ? `<span class="nim-muted">${renamed ? `由「${esc(old)}」改名` : `并进「${esc(old)}」`}</span>` : ''}${asUser ? `<span class="nim-muted">导出为 ${esc(target)}</span>` : ''}</div>${keys.length ? `<div class="nim-muted">关键词：${esc(keys.join('、'))}</div>` : ''}<div class="nim-wb-content">${esc(String(r.parsed.worldbook[cat][name].内容 || ''))}</div>${merged ? `<details class="nim-fold"><summary>合并后的完整条目</summary><div class="nim-wb-content">${esc(String(merged.内容 || ''))}</div></details>` : ''}</li>`;
                })
                .join('') +
            `</ul></details>`
        );
    }

    /** 这一层发出去的提示词：可以改本模块拼的那部分，然后用它重做这层 */
    /** 提示词构成：各部分字数和占比，重复发送的大段标出来 */
    function breakdownHtml(r) {
        const b = C.promptBreakdown(r.prompt, r.request);
        if (!b.total) return '';
        const pct = (n) => `${Math.round((n / b.total) * 100)}%`;
        const rows = b.parts.map((x) => `<tr><td>${esc(x.name)}</td><td class="nim-num">${fmtNum(x.chars)}</td><td class="nim-num">${pct(x.chars)}</td></tr>`).join('');
        const dup = b.promptCopies > 1 ? `<div class="nim-alert warn">本模块的提示词在完整消息里出现了 ${b.promptCopies} 次，被重复发送了（检查预设里是不是有多个聊天记录位置）</div>` : '';
        const rep = b.repeats.length
            ? `<div class="nim-alert warn">完整消息里有 ${b.repeats.length} 段 200 字以上的内容重复出现：${b.repeats
                  .slice(0, 5)
                  .map((x) => `「${esc(x.text.slice(0, 30))}…」${x.count} 次（${fmtNum(x.text.length)} 字）`)
                  .join('；')}</div>`
            : '';
        return `<details class="nim-fold"><summary>提示词构成（共 ${fmtNum(b.total)} 字）</summary>${dup}${rep}<table class="nim-bd"><tr><th>部分</th><th>字数</th><th>占比</th></tr>${rows}</table><div class="nim-muted">按字数算，不是 token；中文大约 1 字 1 token 多一点。</div></details>`;
    }

    function promptHtml(r) {
        if (!r.request && !r.prompt) return '';
        const full = (r.request || []).map((m) => `【${m.role}】\n${m.content}`).join('\n\n');
        return `${breakdownHtml(r)}<details class="nim-fold"><summary>本层发出去的提示词${r.customPrompt ? '（用的是你改过的）' : ''}</summary>
          ${full ? `<details class="nim-fold"><summary>完整消息（套上预设后的，${(r.request || []).length} 条）</summary><div class="nim-row"><button id="nim-req-export" class="nim-btn sm">导出完整消息为文件</button></div><pre class="nim-pre">${esc(full)}</pre></details>` : ''}
          ${
              r.prompt
                  ? `<div class="nim-muted">下面是本模块拼的部分（任务、规则、世界书、表格、原文），发送时会照常套上预设。改完点按钮，用改过的重做这一层，之后的层作废。预设里的条目在设置「酒馆预设」里改。</div>
          <textarea id="nim-prompt-edit" class="nim-input nim-textarea" rows="12">${esc(r.prompt)}</textarea>
          <div class="nim-row"><button id="nim-prompt-redo" class="nim-btn sm">用改过的提示词重做这层</button></div>`
                  : ''
          }
        </details>`;
    }

    /** 这一层每次请求的原始输出（首次、重试、修格式），按顺序列出来 */
    function callsHtml(r) {
        const calls = r.calls || [];
        if (!calls.length) return '';
        const NAME = { layer: '正文请求', repair: '修 JSON 格式', json: '只重新输出 JSON', edit: '按意见只改几处', 'wb-merge': '合并世界书旧条目' };
        return (
            `<details class="nim-fold"><summary>每次请求的原始输出（${calls.length} 次）</summary><div class="nim-row"><button id="nim-layer-export" class="nim-btn sm">导出这层全部为文件（正文 + 每次原始输出 + 发出去的提示词）</button></div>` +
            calls
                .map((c, k) => {
                    const head = `第 ${k + 1} 次 · ${NAME[c.purpose] || c.purpose}${c.purpose === 'layer' ? `（第 ${c.attempt + 1} 次尝试）` : ''}${c.tokens ? ` · ${tokenText({ ...c.tokens, calls: 1 })}` : ''}`;
                    const state = c.error ? `<div class="nim-alert danger">请求失败：${esc(c.error)}</div>` : c.problem ? `<div class="nim-alert warn">${esc(c.problem)}</div>` : '';
                    const req = c.request ? `<details class="nim-fold"><summary>发出去的内容</summary><pre class="nim-pre">${esc(c.request.map((m) => `【${m.role}】\n${m.content}`).join('\n\n'))}</pre></details>` : '';
                    const th = c.think ? `<details class="nim-fold"><summary>思考（${String(c.think).length} 字）</summary><pre class="nim-pre">${esc(c.think)}</pre></details>` : '';
                    // 正文请求有输出、又不是这层现在用的那次：可以直接拿来用（比如那次被误判失败了）
                    const canUse = c.purpose === 'layer' && !c.error && c.raw && c.raw !== r.raw && r.status === 'done';
                    const use = canUse ? `<div class="nim-row"><button class="nim-btn sm" data-use-call="${k}">用这次的输出当这层结果</button><span class="nim-muted">会重新检查一遍；能撤销，后面的层保留</span></div>` : '';
                    return `<details class="nim-fold"><summary>${esc(head)}</summary>${state}${use}${req}${th}<pre class="nim-pre">${esc(c.raw || '')}</pre></details>`;
                })
                .join('') +
            `</details>`
        );
    }

    /** 楼层内容转成 HTML，AI 补充的部分用 <mark> 标出来（只在界面里，不改楼层本身） */
    function floorHtml(e, i, floor) {
        const mes = floor ? floor.mes : '';
        if (State.hlOff || !floor || typeof e.markedBody !== 'function') return esc(mes);
        const marked = e.markedBody(i);
        if (!marked || C.stripMarks(marked) !== floor.body || !/\uE000/.test(marked)) return esc(mes);
        const at = mes.indexOf(floor.body);
        if (at < 0) return esc(mes);
        const hl = esc(marked).replace(/\uE000/g, '<mark class="nim-hl">').replace(/\uE001/g, '</mark>');
        return esc(mes.slice(0, at)) + hl + esc(mes.slice(at + floor.body.length));
    }

    /** 高亮之间跳转：在楼层内容框里滚到上一处/下一处，当前那处加深 */
    function bindHlNav() {
        const nav = $('nim-hl-nav');
        const pre = $('nim-floor-pre');
        if (!nav || !pre) return;
        const marks = [...pre.querySelectorAll('mark.nim-hl')];
        if (!marks.length) return;
        nav.hidden = false;
        let cur = -1;
        const pos = $('nim-hl-pos');
        pos.textContent = `AI 补的 ${marks.length} 处`;
        nav.onclick = (ev) => {
            const b = ev.target.closest('[data-hl-go]');
            if (!b) return;
            if (cur >= 0) marks[cur].classList.remove('cur');
            cur = (cur + Number(b.dataset.hlGo) + marks.length) % marks.length;
            const m = marks[cur];
            m.classList.add('cur');
            if (pre.scrollHeight > pre.clientHeight + 4) {
                const pr = pre.getBoundingClientRect();
                pre.scrollTop += m.getBoundingClientRect().top - pr.top - pr.height / 3;
                pre.scrollIntoView({ block: 'nearest' });
            } else m.scrollIntoView({ block: 'center' });
            pos.textContent = `AI 补的 ${cur + 1} / ${marks.length} 处`;
        };
    }

    /** 重做时是否保留后面的层：详情页的勾选框，没有后面的层时无所谓 */
    function keepLaterChecked() {
        const b = $('nim-keep-later');
        return b ? b.checked : false;
    }

    // --------- 重画时不打断正在做的事（手机上处理中会不停重画）---------

    /** 焦点在这块里的输入框上（手机键盘开着） */
    function typingIn(box) {
        const a = document.activeElement;
        if (!box || !a || a === box || !box.contains(a)) return false;
        if (a.tagName === 'TEXTAREA' || a.tagName === 'SELECT') return true;
        return a.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|file|range)$/.test(a.type);
    }

    /** 正在这块里打字就先不重画（重画会换掉输入框：键盘收起、没保存的字丢掉），等焦点离开再补画。返回 true 表示这次跳过 */
    function deferWhileTyping(box, redraw) {
        if (!typingIn(box)) return false;
        if (!box._nimDefer) {
            box._nimDefer = true;
            box.addEventListener('focusout', () =>
                // 等一会儿：点按钮时焦点先离开、点击后到，马上重画会把正要点的按钮换掉
                setTimeout(() => {
                    if (!box._nimStale || !box.isConnected || typingIn(box)) return;
                    box._nimStale = false;
                    box._nimRedraw();
                }, 350),
            );
        }
        box._nimStale = true;
        box._nimRedraw = redraw;
        return true;
    }

    const resultIds = new WeakMap();
    let resultSeq = 0;
    /** 这层结果换没换过：换过就不把没保存的输入放回去，免得旧字盖在新结果上 */
    function resultToken(r) {
        if (!r) return '';
        if (!resultIds.has(r)) resultIds.set(r, ++resultSeq);
        return `${resultIds.get(r)}:${r.status}:${(r.undo || []).length}:${(r.finalParas || []).length}`;
    }

    function foldKey(d) {
        if (d.id) return '#' + d.id;
        const s = d.querySelector(':scope > summary');
        return ((s && s.textContent) || '').replace(/[（(：:0-9].*$/s, '').trim();
    }

    /** 重画前记下：哪些折叠开着、滚到哪、哪些输入框改了还没保存 */
    function snapshotUi(el, token) {
        const snap = { token, folds: new Map(), scroll: [], fields: [] };
        for (const d of el.querySelectorAll('details')) {
            const k = foldKey(d);
            if (k && !snap.folds.has(k)) snap.folds.set(k, d.open);
        }
        for (const p of el.querySelectorAll('[id]')) if (p.scrollTop) snap.scroll.push([p.id, p.scrollTop]);
        for (let p = el; p && p.id !== 'nim-modal'; p = p.parentElement) if (p.scrollTop) snap.scroll.push([p, p.scrollTop]);
        for (const f of el.querySelectorAll('textarea[id], input[id]')) {
            if (f.type === 'checkbox') {
                if (f.checked !== f.defaultChecked) snap.fields.push([f.id, 'checked', f.checked]);
            } else if (f.value !== f.defaultValue) snap.fields.push([f.id, 'value', f.value]);
        }
        return snap;
    }

    function restoreUi(el, snap, token) {
        if (!snap) return;
        for (const d of el.querySelectorAll('details')) {
            const k = foldKey(d);
            if (k && snap.folds.has(k)) d.open = snap.folds.get(k);
        }
        if (snap.token === token)
            for (const [id, prop, v] of snap.fields) {
                const f = $(id);
                if (f && el.contains(f)) f[prop] = v;
            }
        for (const [t, top] of snap.scroll) {
            const p = typeof t === 'string' ? $(t) : t;
            if (p && p.isConnected) p.scrollTop = top;
        }
    }

    function renderDetail() {
        const el = $('nim-detail');
        const e = State.engine;
        if (!el) return;
        const i = State.selected;
        if (!e || i === null || i === undefined || !e.layers[i]) {
            el.innerHTML = '<div class="nim-empty">选一层查看结果</div>';
            delete el.dataset.view;
            return;
        }
        const r = e.results[i];
        const reviewing = e.reviewing === i;
        // 同一层重画：正在打字就等会儿再画；要画也把折叠、滚动位置、没保存的输入留住
        const view = `${i}:${reviewing ? 'review' : ''}`;
        const sameView = el.dataset.view === view;
        if (sameView && deferWhileTyping(el, renderDetail)) return;
        // 记的是画这一屏时那份结果的标记：结果换了（改成功、重做了），没保存的字就不放回去
        const keep = sameView ? snapshotUi(el, el._nimToken || '') : null;
        el._nimToken = resultToken(r);
        el.dataset.view = view;
        const hasLater = e.results.slice(i + 1).some((x) => x);
        const done = !!(r && r.status === 'done' && !r.skipped);
        const fullMode = State.settings.feedbackEditMode === 'full';
        // 四个页签：正文 / 改动 / 世界书 / 更多。全部画出来只是藏着，切换不重画，写到一半的字不会丢
        let pBody = '';
        let pChanges = '';
        let pWb = '';
        let pMore = '';
        let nChanges = 0;
        let nWb = 0;
        if (r && r.status === 'done' && r.skipped) {
            pBody += '<div class="nim-alert">这层在剧情地图里标了「跳过」：没有调用 AI，也不出楼层。要处理的话去剧情地图取消跳过，再从这层重新处理。</div>';
        } else if (done) {
            const floor = e.renderFloors({ gaps: true, only: i })[0];
            const d = r.parsed.divergence;
            if (r.warnings && r.warnings.length) pBody += `<div class="nim-alert warn">${esc(r.warnings.join('；'))}</div>`;
            pBody += d.triggered || r.inDivergence ? `<div class="nim-alert warn"><b>这层在改写剧情</b>　${esc(d.rule)} ${esc(d.note)}${d.resume ? '（本层接回原文）' : ''}</div>` : '';
            pBody += `<div class="nim-read-bar"><span class="nim-muted">${State.hlOff ? '高亮已关' : '<mark class="nim-hl">高亮</mark>是 AI 补的，只在这里显示，导出不带'}</span><button id="nim-hl-toggle" class="nim-btn ghost sm">${State.hlOff ? '显示高亮' : '关掉高亮'}</button></div><pre class="nim-pre nim-read" id="nim-floor-pre">${floorHtml(e, i, floor)}</pre>${State.hlOff ? '' : '<div class="nim-hl-nav" id="nim-hl-nav" hidden><button class="nim-icon-btn" data-hl-go="-1" aria-label="上一处">↑</button><span id="nim-hl-pos"></span><button class="nim-icon-btn" data-hl-go="1" aria-label="下一处">↓</button></div>'}`;
            // 改动
            const failed = r.patchStats.failed || [];
            const failedPids = new Set(failed.map((f) => f.patch && f.patch.pid));
            const failedSet = new Set(failed.map((f) => f.patch));
            const allPatches = r.patchStats.rewritten ? [] : r.parsed.patches || [];
            // 对照原文的校对改动单独列，能一条条撤销
            const fixes = allPatches.map((x, k) => ({ x, k })).filter(({ x }) => x.fix && !failedSet.has(x) && !(failedPids.has(x.pid) && failed.some((f) => f.patch && f.patch.anchor === x.anchor && f.patch.text === x.text)));
            const patches = allPatches.filter((x) => !x.fix && !failedPids.has(x.pid));
            // 「按要求改」改过的地方：每次改了哪些段、从什么改成什么（最近的一次在最上面）
            const edits = (r.edits || []).filter((x) => x && Array.isArray(x.changes) && x.changes.length);
            const nEdits = edits.reduce((n, x) => n + x.changes.length, 0);
            nChanges = patches.length + failed.length + fixes.length + nEdits;
            if (edits.length) {
                const cut = (t, n = 60) => (String(t || '').length > n ? `${String(t).slice(0, n)}…` : String(t || ''));
                const one = (c) => {
                    const where =
                        c.op === 'replace' ? `第 ${c.n} 段改成` : c.op === 'delete' ? `第 ${c.n} 段删掉了` : c.n === 0 ? '在最前面加了' : `在「${esc(cut(c.near, 40))}」${c.op === 'before' ? '前面' : '后面'}加了`;
                    const was = c.before.length ? `<div class="nim-chg-where">原来：<span class="nim-fix-old">${esc(c.before.join('\n'))}</span></div>` : '';
                    return `<div class="nim-chg"><div class="nim-chg-where">${where}</div>${was}${c.after.length ? `<div class="nim-chg-text">${esc(c.after.join('\n'))}</div>` : ''}</div>`;
                };
                pChanges += `<div class="nim-sub">按要求改的 ${nEdits} 处<span class="nim-muted">　共改了 ${edits.length} 次，最近的在最上面</span></div><div class="nim-muted">段号是改的那一次正文里的段号。划掉的是改之前的，下面是改成的。</div>${edits
                    .slice()
                    .reverse()
                    .map((x, k) => `<div class="nim-muted nim-mt">${k === 0 ? '最近一次' : `倒数第 ${k + 1} 次`}${x.feedback ? `：${esc(cut(x.feedback, 120))}` : ''}</div><div class="nim-chg-list">${x.changes.map(one).join('')}</div>`)
                    .join('')}`;
            }
            if (fixes.length) {
                const live = fixes.filter(({ x }) => !x.reverted).length;
                pChanges += `<div class="nim-sub">对照原文改的 ${fixes.length} 处${live < fixes.length ? `<span class="nim-muted">　撤销了 ${fixes.length - live} 处</span>` : ''}</div><div class="nim-muted">改错的点「撤销这条」换回原来的译文；撤销后还能用「撤销」按钮恢复。</div><div class="nim-chg-list">${fixes
                    .map(({ x, k }) => {
                        const was = x.op === 'replace' ? `<div class="nim-chg-where"><span class="nim-tag ${x.fix.type === '存疑句' ? 'blue' : x.fix.type === '不通顺' ? 'violet' : 'red'}">${esc(x.fix.type)}</span> 原来：<span class="nim-fix-old">${esc(x.anchor)}</span></div>` : `<div class="nim-chg-where"><span class="nim-tag orange">${esc(x.fix.type)}</span> 接在「${esc(String(x.anchor || '').slice(0, 40))}」后面补上</div>`;
                        return `<div class="nim-chg ${x.reverted ? 'reverted' : ''}">${was}<div class="nim-chg-text">${esc(x.text)}</div>${x.fix.note ? `<div class="nim-muted">${esc(x.fix.note)}</div>` : ''}<div class="nim-row">${x.reverted ? '<span class="nim-muted">已撤销，正文里是原来的译文</span>' : `<button class="nim-btn sm ghost" data-revert-fix="${k}">撤销这条</button>`}</div></div>`;
                    })
                    .join('')}</div>`;
            }
            if (r.patchStats.rewritten) pChanges += `<div class="nim-alert">这层是整层重新输出的（${r.patchStats.translated ? '翻译' : '剧情改写或整层模式'}），没有一条条的补丁。改了哪里看「正文」页的高亮${r.patchStats.addedChars ? `，比原文${r.patchStats.addedChars > 0 ? '多' : '少'} ${Math.abs(r.patchStats.addedChars)} 字` : ''}。</div>`;
            if (failed.length) {
                const long = failed.filter((f) => /超过 \d+ 字/.test(f.reason)).length;
                const lost = failed.length - long;
                pChanges += `<div class="nim-sub">没放进去的 ${failed.length} 条${long > 1 ? ` <button class="nim-btn sm" data-force-patch="all">超字数的 ${long} 条全部加进去</button>` : ''} <button class="nim-btn sm" data-copy-failed>全部复制</button></div>${
                    lost
                        ? `<div class="nim-alert">AI 补的这 ${lost} 句标错了位置，没写进正文。<div class="nim-row"><button class="nim-btn sm primary" data-retry-patch>按那句话重新找位置放进去</button><button class="nim-btn sm ghost" data-drop-patch>这些不要了</button></div><div class="nim-muted">重新找只认正文里唯一能对上的那句，放错了可以撤销；还放不进去的，在下面写「把没放进去的句子加进去」让 AI 改。</div></div>`
                        : ''
                }<div class="nim-chg-list">${failed
                    .map((f, k) => {
                        const btn = /超过 \d+ 字/.test(f.reason) ? `<div class="nim-row"><button class="nim-btn sm" data-force-patch="${k}">确认加进去</button></div>` : '';
                        return `<div class="nim-chg bad"><div class="nim-chg-where">接在「${esc(String(f.patch.anchor || '').slice(0, 40))}」后面 · <span class="nim-chg-why">${esc(f.reason)}</span></div><div class="nim-chg-text">${esc(f.patch.text)}</div>${btn}</div>`;
                    })
                    .join('')}</div>`;
            }
            // AI 最初补的句子，后来被按要求改、手动编辑改掉了的：标出来，免得以为它还在正文里
            const bodyNorm = (r.finalParas || []).join('\n').replace(/\s+/g, '');
            const gone = new Set(patches.filter((x) => !x.reverted && String(x.text || '').replace(/\s+/g, '') && !bodyNorm.includes(String(x.text).replace(/\s+/g, ''))));
            if (patches.length)
                pChanges += `<div class="nim-sub">AI 最初补进去的 ${patches.length} 处${r.patchStats.addedChars ? `<span class="nim-muted">　共多了 ${r.patchStats.addedChars} 字</span>` : ''}${gone.size ? `<span class="nim-muted">　其中 ${gone.size} 处后来改掉了</span>` : ''}</div>${r.patchStats.loose ? `<div class="nim-muted">其中 ${r.patchStats.loose} 处 AI 引用的原句和原文不完全一样，是按最接近的那句放的，位置不对可以写意见让 AI 改。</div>` : ''}<div class="nim-chg-list">${patches
                    .map((x) => `<div class="nim-chg ${gone.has(x) ? 'reverted' : ''}"><div class="nim-chg-where">「${esc(String(x.anchor || '').slice(0, 40))}」${x.op === 'replace' ? '换成' : x.op === 'para' ? '后面另起一段' : '后面接上'}</div><div class="nim-chg-text">${gone.has(x) ? `<span class="nim-fix-old">${esc(x.text)}</span>` : esc(x.text)}</div>${gone.has(x) ? '<div class="nim-muted">这句后来改掉了，现在的正文里已经不是这样（按要求改或手动编辑过）</div>' : ''}</div>`)
                    .join('')}</div>`;
            if (!pChanges) pChanges = '<div class="nim-empty">这层 AI 没有改动正文</div>';
            // 世界书和表格
            const wbHtml = layerWorldbookHtml(e, i, r);
            nWb = (wbHtml.match(/<li/g) || []).length;
            pWb += wbHtml;
            if (r.tableLog && r.tableLog.length) pWb += `<div class="nim-sub">表格提示</div><pre class="nim-pre">${esc(r.tableLog.join('\n'))}</pre>`;
            if (r.parsed.terms && r.parsed.terms.length) pWb += `<div class="nim-sub">本层新术语</div><pre class="nim-pre">${esc(r.parsed.terms.map((t) => `${t.source} → ${t.target}${t.note ? `（${t.note}）` : ''}`).join('\n'))}</pre>`;
            if (!pWb) pWb = '<div class="nim-empty">这层没有写世界书和表格</div>';
            if (!reviewing) {
                const bad = r.warnings && r.warnings.length;
                pWb += `<details class="nim-fold"${bad ? ' open' : ''}><summary>只让 AI 重新输出这部分（正文不动）${bad ? '<span class="nim-muted">：这层有 JSON 没用上</span>' : ''}</summary>
              <textarea id="nim-json-fb" class="nim-input nim-textarea" rows="3" placeholder="可留空。例如：表格 JSON 里的字符串引号要转义；世界书补上花恋的身高"></textarea>
              <div class="nim-row"><span class="nim-muted">要哪些（可多选）：</span><label class="nim-muted"><input type="checkbox" class="nim-json-part" value="改写判定" checked> 改写判定</label><label class="nim-muted"><input type="checkbox" class="nim-json-part" value="世界书" checked> 世界书</label><label class="nim-muted"><input type="checkbox" class="nim-json-part" value="表格" checked> 表格</label><label class="nim-muted"><input type="checkbox" class="nim-json-part" value="色情"> 色情标记</label></div>
              <div class="nim-row"><label class="nim-muted"><input type="checkbox" id="nim-json-tail"> 从这层一直往后改（一层接一层自动跑），改到第</label><input type="number" id="nim-json-to" class="nim-input" style="width:5.5em" min="${i + 1}" max="${e.layers.length}" value="${e.layers.length}"><span class="nim-muted">层（共 ${e.layers.length} 层）</span></div>
              <div class="nim-row"><label class="nim-muted"><input type="checkbox" id="nim-json-preset"> 套用酒馆预设（AI 拒绝时再勾）</label></div>
              <div class="nim-row"><button id="nim-json-go" class="nim-btn sm">只重新输出这部分</button><span class="nim-muted">正文不动；不勾「往后改」时之后的层保留</span></div>
            </details>`;
            }
            const tagText = (e.layerTagBlocks ? e.layerTagBlocks(i) : []).join('\n\n');
            pMore += `<details class="nim-fold" id="nim-medit"><summary>手动编辑这层（标题、正文、摘要、其他标签）</summary>
              <div class="nim-field"><label>标题</label><input id="nim-medit-title" class="nim-input" value="${esc(r.parsed.title || '')}"></div>
              <div class="nim-row"><label class="nim-muted"><input type="checkbox" id="nim-medit-nsfw"${r.parsed.nsfw === true ? ' checked' : ''}> 这层有色情内容（楼层标题后面加${esc(String(State.settings.nsfwMark ?? '🔞').trim() || '标记')}）</label></div>
              <div class="nim-field"><label>正文<span class="nim-muted">（一行一段；&lt;bbi_image&gt;、插图标记那几行别删）</span></label><textarea id="nim-medit-body" class="nim-input nim-textarea" rows="14">${esc((r.finalParas || []).join('\n'))}</textarea></div>
              <div class="nim-field"><label>摘要</label><textarea id="nim-medit-sum" class="nim-input nim-textarea" rows="4">${esc(r.parsed.summary || '')}</textarea></div>
              <div class="nim-field"><label>其他标签<span class="nim-muted">（楼里正文以外的标签，比如状态栏；每段用 &lt;标签名&gt;…&lt;/标签名&gt; 包着，整段删掉就是不要了）</span></label><textarea id="nim-medit-tags" class="nim-input nim-textarea" rows="6" placeholder="这层没有其他标签">${esc(tagText)}</textarea></div>
              <div class="nim-row"><button id="nim-medit-save" class="nim-btn sm primary">保存修改</button><span class="nim-muted">后面的层保留；改错了可以点底部的「撤销」</span></div>
            </details>`;
        } else if (r && r.status === 'failed') {
            pBody += `<div class="nim-alert danger">失败：${esc(r.error)}</div>`;
        } else if (r && r.status === 'running') {
            pBody += '<div class="nim-alert">这层正在处理，写完会显示在这里。</div>';
        }
        if (!done) {
            pBody += `<div class="nim-sub">原文</div><pre class="nim-pre nim-read">${esc(e.layers[i].paras.map((p) => p.text).join('\n'))}</pre>`;
            if (!pChanges) pChanges = '<div class="nim-empty">处理完这层才有改动</div>';
            if (!pWb) pWb = '<div class="nim-empty">处理完这层才有世界书和表格</div>';
        }
        const note = e.layers[i].note || '';
        pMore += `<details class="nim-fold"${note || !r ? ' open' : ''}><summary>这层的专属提示词${note ? '<span class="nim-muted">：已填</span>' : ''}</summary>
              <textarea id="nim-layer-note" class="nim-input nim-textarea" rows="3" placeholder="提前写好，处理到这层时（包括重做）放在提示词最后一起发给 AI。例如：这层把告白那段改成女主先开口；这层开始叫主角「远」">${esc(note)}</textarea>
              <div class="nim-row"><button id="nim-layer-note-save" class="nim-btn sm">保存</button><span class="nim-muted">${r && r.status === 'done' ? '这层已经生成过了，要生效得重做这层' : '自动保存，跑到这层时生效'}</span></div>
            </details>`;
        if (r) pMore += promptHtml(r);
        if (r) pMore += callsHtml(r);
        if (done) pMore += `<details class="nim-fold"><summary>程序最后用的回复${(r.calls || []).some((c) => c.purpose === 'repair' || c.purpose === 'json') ? '（修过格式后拼回去的）' : ''}</summary><pre class="nim-pre">${esc(r.raw)}</pre></details>`;
        pMore += `<details class="nim-fold"><summary>原文</summary><div class="nim-row"><button id="nim-src-copy" class="nim-btn sm">复制原文</button><button id="nim-src-export" class="nim-btn sm">导出原文为文件</button></div><pre class="nim-pre">${esc(e.layers[i].paras.map((p) => p.text).join('\n'))}</pre></details>`;
        pMore += `<div class="nim-more-danger">${hasLater ? `<label class="nim-muted nim-keep-later"><input type="checkbox" id="nim-keep-later"${State.keepLater === false ? '' : ' checked'}> 重做这层时保留后面的层（后面的世界书、表格按新结果重算）</label>` : ''}<button id="nim-rerun" class="nim-btn danger-ghost">从这层开始全部重跑</button><span class="nim-muted">这层和后面的结果都会清空</span></div>`;

        // 底部固定的操作：不管在哪个页签、滚到哪，都够得着
        const canFix = r && (r.status === 'done' || r.status === 'failed');
        const undoBtn0 = r && r.undo && r.undo.length ? `<button id="nim-undo-layer" class="nim-btn" title="退回到「${esc(r.undo[0].label || '')}」之前的样子，还能再退 ${r.undo.length - 1} 步">撤销${esc(r.undo[0].label ? `「${r.undo[0].label}」` : '')}</button>` : '';
        const rerollBtn0 = canFix ? '<button id="nim-reroll" class="nim-btn" title="同样的提示词再要一次，后面的层保留">重 roll</button>' : '';
        // 只改几段时可以勾「带上原文」：翻译层本来就带，不显示
        const srcBox = !fullMode && !e.layers[i].translate ? `<label class="nim-muted nim-dock-src"><input type="checkbox" id="nim-edit-src"${State.editWithSource ? ' checked' : ''}> 带上原文</label>` : '';
        // 「按要求改」也能像「只重新输出这部分」那样一层接一层往后改，改到第几层自己填
        const laterDone = e.results.slice(i + 1).some((x) => x && x.status === 'done');
        const tailTo = Number.isInteger(State.editTailTo) && State.editTailTo > i + 1 && State.editTailTo <= e.layers.length ? State.editTailTo : e.layers.length;
        const tailRow =
            !fullMode && laterDone
                ? `<div class="nim-dock-acts nim-dock-tail"><label class="nim-muted nim-dock-src"><input type="checkbox" id="nim-edit-tail"${State.editTail ? ' checked' : ''}> 同一个要求往后连着改，改到第</label><input type="number" id="nim-edit-to" class="nim-input" style="width:5em" min="${i + 1}" max="${e.layers.length}" value="${tailTo}"><span class="nim-muted">层（共 ${e.layers.length} 层）</span></div>`
                : '';
        let dock = '';
        if (reviewing)
            dock = `<div class="nim-dock-fb"><textarea id="nim-feedback" class="nim-input" rows="1" placeholder="哪里不满意？写给 AI"></textarea><button id="nim-reject" class="nim-btn">${fullMode ? '按意见重做' : '按意见改'}</button></div>
               <div class="nim-dock-acts">${undoBtn0}${rerollBtn0}${srcBox}<button id="nim-accept" class="nim-btn primary nim-dock-main">可以，继续下一层</button></div>`;
        else if (canFix)
            dock = `<div class="nim-dock-fb"><textarea id="nim-layer-fb" class="nim-input" rows="1" placeholder="想怎么改？写给 AI"></textarea><button id="nim-layer-fb-go" class="nim-btn primary">${fullMode ? '按要求重做' : '按要求改'}</button></div>
               ${undoBtn0 || rerollBtn0 || srcBox ? `<div class="nim-dock-acts">${undoBtn0}${rerollBtn0}${srcBox || `<span class="nim-muted nim-dock-tip">${fullMode ? '会整层重新输出' : 'AI 只改要改的几段'}</span>`}</div>` : ''}${tailRow}`;
        const st = layerState(r, i, e);
        const dtab = ['body', 'changes', 'wb', 'more'].includes(State.detailTab) ? State.detailTab : 'body';
        const tabBtn = (k, t, c) => `<button class="nim-dtab ${dtab === k ? 'on' : ''}" data-dtab="${k}">${t}${c ? ` <span class="nim-chip-n">${c}</span>` : ''}</button>`;
        const title = r && r.parsed && r.parsed.title ? r.parsed.title : (e.layers[i].chapters[0] || '').slice(0, 30);
        el.innerHTML = `<div class="nim-dhead">
            <button class="nim-icon-btn nim-dback" data-dback aria-label="返回分层列表">${ICONS.back}</button>
            <div class="nim-dhead-main"><div class="nim-detail-title">第 ${i + 1} 层 <span class="nim-st-chip is-${st}">${STATE_TEXT[st]}</span></div><div class="nim-muted nim-ellipsis">${esc(title)}${title ? ' · ' : ''}${e.layers[i].chars} 字</div></div>
            <button class="nim-icon-btn" data-layer-nav="-1" aria-label="上一层" ${i <= 0 ? 'disabled' : ''}>‹</button><button class="nim-icon-btn" data-layer-nav="1" aria-label="下一层" ${i >= e.layers.length - 1 ? 'disabled' : ''}>›</button>
          </div>
          ${r && r.tokens ? `<div class="nim-muted nim-dtokens">${esc(tokenText(r.tokens))}</div>` : ''}
          ${e.running ? `<div class="nim-drun"><span class="nim-dot running"></span><span class="nim-live">${esc($('nim-status') ? $('nim-status').textContent : '')}</span><button class="nim-btn sm danger-ghost" data-dstop>停止</button></div>` : e.editing && e.editing.has(i) ? `<div class="nim-drun"><span class="nim-dot running"></span><span class="nim-live">${esc(($('nim-status') && $('nim-status').textContent) || '这层正在按要求改')}</span><button class="nim-btn sm danger-ghost" data-dstop>${e.editing.size > 1 ? `停止（${e.editing.size} 层一起停）` : '停止'}</button></div>` : e.editing && e.editing.size ? `<div class="nim-muted nim-dtokens">第 ${[...e.editing].map((x) => x + 1).join('、')} 层正在按要求改，这层也可以同时改</div>` : ''}
          <div class="nim-dtabs" data-dtab-cur="${dtab}">${tabBtn('body', '正文')}${tabBtn('changes', '改动', nChanges)}${tabBtn('wb', '世界书', nWb)}${tabBtn('more', '更多')}</div>
          <div class="nim-dpanes" data-dtab-cur="${dtab}">
            <div class="nim-dpane" data-dpane="body">${pBody}</div>
            <div class="nim-dpane" data-dpane="changes">${pChanges}</div>
            <div class="nim-dpane" data-dpane="wb">${pWb}</div>
            <div class="nim-dpane" data-dpane="more">${pMore}</div>
          </div>
          ${dock ? `<div class="nim-dock">${dock}</div>` : ''}`;
        el.querySelector('[data-dback]').onclick = () => openDetail(false);
        const dstop = el.querySelector('[data-dstop]');
        if (dstop) dstop.onclick = stop;
        const dockEl = el.querySelector('.nim-dock');
        el.style.setProperty('--dock-h', `${dockEl ? dockEl.offsetHeight : 0}px`);
        el.querySelectorAll('[data-layer-nav]').forEach((b) => {
            b.onclick = () => {
                const to = i + Number(b.dataset.layerNav);
                if (to < 0 || to >= e.layers.length) return;
                State.selected = to;
                renderAll();
                const sc = document.querySelector('#nim-modal .nim-body');
                if (sc && window.matchMedia('(max-width: 760px)').matches) sc.scrollTop = 0;
            };
        });
        el.querySelectorAll('[data-dtab]').forEach((b) => {
            b.onclick = () => {
                State.detailTab = b.dataset.dtab;
                el.querySelectorAll('[data-dtab-cur]').forEach((x) => (x.dataset.dtabCur = State.detailTab));
                el.querySelectorAll('[data-dtab]').forEach((x) => x.classList.toggle('on', x === b));
            };
        });
        // 意见框跟着字数长高，最多五行
        el.querySelectorAll('.nim-dock-fb textarea').forEach((ta) => {
            const fit = () => {
                ta.style.height = 'auto';
                ta.style.height = `${Math.min(ta.scrollHeight + 2, 132)}px`;
            };
            ta.addEventListener('input', fit);
            requestAnimationFrame(fit);
        });
        restoreUi(el, keep, resultToken(r));
        bindHlNav();
        const noteEl = $('nim-layer-note');
        const saveNote = () => {
            const t = noteEl.value.trim();
            e.setLayerNote(i, t);
            saveProgress();
            renderLayers();
            toast(t ? '已保存，跑到这层时一起发给 AI' : '已删掉这层的专属提示词', 'success');
        };
        // 边打边记到层上，处理中界面刷新也不会丢字
        noteEl.addEventListener('input', () => e.setLayerNote(i, noteEl.value));
        noteEl.addEventListener('change', () => {
            saveProgress();
            renderLayers();
        });
        $('nim-layer-note-save').onclick = saveNote;
        // 写到一半的意见按层记住：界面重画（停止、暂停、切换）后放回去，改成功了才清掉
        State.fbDrafts = State.fbDrafts || {};
        for (const [id, key] of [
            ['nim-layer-fb', `layer:${i}`],
            ['nim-feedback', `review:${i}`],
        ]) {
            const ta = $(id);
            if (!ta) continue;
            if (State.fbDrafts[key]) ta.value = State.fbDrafts[key];
            ta.addEventListener('input', () => (State.fbDrafts[key] = ta.value));
        }
        const fbBtn = $('nim-layer-fb-go');
        if (fbBtn)
            fbBtn.onclick = async () => {
                if (e.running) return toast('正在处理中，先暂停再重做', 'warning');
                if (e.editing && e.editing.has(i)) return toast(`第 ${i + 1} 层正在改，等这次改完`, 'warning');
                const fb = $('nim-layer-fb').value.trim();
                if (!fb) return toast('请先写修改要求', 'warning');
                const keepLater = keepLaterChecked();
                const editMode = State.settings.feedbackEditMode !== 'full';
                if (editMode && $('nim-edit-tail') && $('nim-edit-tail').checked) return runEditTail(i, fb);
                if (!editMode && e.editing && e.editing.size) return toast(`整层重做要等第 ${[...e.editing].map((x) => x + 1).join('、')} 层改完`, 'warning');
                if (!keepLater && hasLater && !confirm(`第 ${i + 2} 层及之后的结果会清空，确定吗？`)) return;
                collectFields();
                if (!(e.editing && e.editing.size)) State.stopped = false;
                if (editMode) {
                    log(`按要求改第 ${i + 1} 层：${fb}`);
                    await ensureOutputRules();
                    await runEdit(e.editLayer(i, fb, { keepLater, withSource: !!State.editWithSource }), i);
                    return;
                }
                log(`按要求重做第 ${i + 1} 层${keepLater ? '（保留后面的层）' : ''}：${fb}`);
                await ensureOutputRules();
                await runRedo(e.redoWithFeedback(i, fb, { keepLater }), i, '按要求重做');
            };
        const tailChk = $('nim-edit-tail');
        if (tailChk) tailChk.onchange = () => (State.editTail = tailChk.checked);
        const tailInp = $('nim-edit-to');
        if (tailInp) tailInp.onchange = () => (State.editTailTo = parseInt(tailInp.value, 10) || undefined);
        const jsonBtn = $('nim-json-go');
        if (jsonBtn)
            jsonBtn.onclick = async () => {
                if (e.running) return toast('正在处理中，先暂停再重做', 'warning');
                const extra = $('nim-json-fb').value.trim();
                const usePreset = $('nim-json-preset').checked;
                const part = [...document.querySelectorAll('.nim-json-part')].filter((x) => x.checked).map((x) => x.value);
                if (!part.length) return toast('至少勾一段（改写判定、世界书、表格、色情标记）', 'warning');
                const tail = $('nim-json-tail') && $('nim-json-tail').checked;
                const what = part.length === 3 && !part.includes('色情') ? 'JSON' : part.join('、');
                // 改到第几层：界面上从 1 数，引擎从 0 数；空着或超出就到最后一层
                const toN = parseInt(($('nim-json-to') && $('nim-json-to').value) || '', 10);
                const to = Number.isFinite(toN) ? Math.min(Math.max(toN, 1), e.layers.length) - 1 : e.layers.length - 1;
                if (tail && to < i) return toast(`结束层不能比第 ${i + 1} 层还靠前`, 'warning');
                collectFields();
                // 点过停止后这个标记还留着，不清掉请求一发就会被当成已停止
                State.stopped = false;
                jsonBtn.disabled = true;
                if (tail) {
                    log(`从第 ${i + 1} 层到第 ${to + 1} 层只重新输出${what}${extra ? `：${extra}` : ''}`);
                    try {
                        const job = e.regenJsonRange(i, extra, { usePreset, part, to }, (k, res) => {
                            log(res.ok ? `第 ${k + 1} 层${what}已换上${res.result.warnings && res.result.warnings.length ? `（${res.result.warnings.join('；')}）` : ''}` : `第 ${k + 1} 层${what}没换成：${res.error}`);
                            saveProgress();
                            renderAll();
                        });
                        renderButtons();
                        const out = await job;
                        let msg = `${out.done.length}/${out.total} 层已换上新的${what}${out.stopped ? '，已停止' : ''}`;
                        if (out.userPaused !== undefined && !out.paused) {
                            msg += `，已暂停。要接着跑就打开第 ${out.userPaused + 1} 层，勾「往后改」再点一次`;
                            State.selected = out.userPaused;
                        }
                        if (out.paused) {
                            const at = out.paused.index + 1;
                            msg += out.paused.partial
                                ? `。第 ${at} 层有内容没放进去（${out.paused.error}），已暂停在这层，后面的层没动。处理好后在第 ${at} 层或第 ${at + 1} 层再勾「往后改」接着跑`
                                : `。第 ${at} 层没换成（${out.paused.error}），保留原来的，已暂停，后面的层没动。处理好后在第 ${at} 层再勾「往后改」接着跑`;
                            State.selected = out.paused.index;
                        }
                        log(msg);
                        toast(msg, out.paused || out.stopped ? 'warning' : 'success');
                    } catch (err) {
                        log(`重新输出${what}失败：${err.message}`);
                        toast(`没开始：${err.message}`, 'error');
                    }
                    saveProgress();
                    renderAll();
                    return;
                }
                log(`第 ${i + 1} 层只重新输出${what}${extra ? `：${extra}` : ''}`);
                try {
                    const job = e.regenJson(i, extra, { usePreset, part });
                    renderButtons();
                    const nr = await job;
                    toast(nr.warnings && nr.warnings.length ? `换上了能用的部分，还有：${nr.warnings.join('；')}` : `已换上新的${what}`, nr.warnings && nr.warnings.length ? 'warning' : 'success');
                } catch (err) {
                    log(`第 ${i + 1} 层重新输出${what}失败：${err.message}`);
                    if (State.stopped) toast('已停止，这层结果没动', 'info');
                    else toast(`没换成：${err.message}（原始输出在下面「请求记录」里）`, 'error');
                }
                saveProgress();
                renderAll();
            };
        const reqBtn = $('nim-req-export');
        if (reqBtn)
            reqBtn.onclick = () => {
                const b = C.promptBreakdown(r.prompt, r.request);
                const head = [
                    `第 ${i + 1} 层发出去的完整消息（${(r.request || []).length} 条，共 ${b.total} 字）`,
                    '提示词构成：' + b.parts.map((x) => `${x.name} ${x.chars} 字`).join('，'),
                    b.promptCopies > 1 ? `本模块的提示词出现了 ${b.promptCopies} 次` : '',
                    b.repeats.length ? `重复出现的大段：${b.repeats.length} 段` : '',
                ].filter(Boolean);
                const body = (r.request || []).map((m, k) => `===== 第 ${k + 1} 条消息【${m.role}】${String(m.content || '').length} 字 =====\n${m.content}`).join('\n\n');
                download(head.join('\n') + '\n\n' + body, `${baseName()}-第${i + 1}层-完整消息.txt`, 'text/plain');
            };
        const srcText = () => e.layers[i].paras.map((p) => p.text).join('\n');
        const srcCopy = $('nim-src-copy');
        if (srcCopy)
            srcCopy.onclick = async () => {
                try {
                    await navigator.clipboard.writeText(srcText());
                    toast(`已复制第 ${i + 1} 层原文（${srcText().length} 字）`, 'success');
                } catch (err) {
                    // 有的手机浏览器不给写剪贴板：退回用选中文字的老办法
                    const ta = document.createElement('textarea');
                    ta.value = srcText();
                    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
                    document.body.appendChild(ta);
                    ta.select();
                    const ok = document.execCommand && document.execCommand('copy');
                    ta.remove();
                    toast(ok ? `已复制第 ${i + 1} 层原文` : '复制不了，用「导出原文为文件」', ok ? 'success' : 'warning');
                }
            };
        const srcExport = $('nim-src-export');
        if (srcExport) srcExport.onclick = () => download(srcText(), `${baseName()}-第${i + 1}层-原文.txt`, 'text/plain');
        const allBtn = $('nim-layer-export');
        if (allBtn)
            allBtn.onclick = () => {
                const NAME = { layer: '正文请求', repair: '修 JSON 格式', json: '只重新输出 JSON', edit: '按意见只改几处', 'wb-merge': '合并世界书旧条目' };
                const floor = r.status === 'done' ? e.renderFloors({ gaps: true, only: i })[0] : null;
                const parts = [`第 ${i + 1} 层 · ${e.layers[i].chars} 字原文 · 状态：${r.status}${r.error ? `（${r.error}）` : ''}${r.warnings && r.warnings.length ? ` · 提示：${r.warnings.join('；')}` : ''}`];
                if (floor) parts.push(`===== 楼层正文（${String(floor.mes || '').length} 字）=====\n${floor.mes}`);
                (r.calls || []).forEach((c, k) => {
                    const head = `===== 第 ${k + 1} 次请求 · ${NAME[c.purpose] || c.purpose}${c.purpose === 'layer' ? `（第 ${c.attempt + 1} 次尝试）` : ''}${c.tokens ? ` · ${tokenText({ ...c.tokens, calls: 1 })}` : ''}${c.error ? ` · 失败：${c.error}` : ''}${c.problem ? ` · ${c.problem}` : ''} =====`;
                    if (c.think) parts.push(`${head}\n----- 思考（${String(c.think).length} 字）-----\n${c.think}`);
                    parts.push(`${c.think ? '' : `${head}\n`}----- 原始输出（${String(c.raw || '').length} 字）-----\n${c.raw || ''}`);
                    if (c.request) parts.push(`----- 这次发出去的内容（${c.request.length} 条）-----\n` + c.request.map((m, n) => `【第 ${n + 1} 条 ${m.role}，${String(m.content || '').length} 字】\n${m.content}`).join('\n\n'));
                });
                if (!(r.calls || []).some((c) => c.request) && r.request) parts.push(`===== 发出去的完整消息 =====\n` + r.request.map((m, n) => `【第 ${n + 1} 条 ${m.role}，${String(m.content || '').length} 字】\n${m.content}`).join('\n\n'));
                parts.push(`===== 原文 =====\n${e.layers[i].paras.map((p) => p.text).join('\n')}`);
                download(parts.join('\n\n'), `${baseName()}-第${i + 1}层-全部.txt`, 'text/plain');
            };
        const redoBtn = $('nim-prompt-redo');
        if (redoBtn)
            redoBtn.onclick = async () => {
                if (e.running) return toast('正在处理中，先暂停再重做', 'warning');
                const p = $('nim-prompt-edit').value;
                if (!p.trim()) return toast('提示词是空的', 'warning');
                const keepLater = keepLaterChecked();
                if (!confirm(`用改过的提示词重做第 ${i + 1} 层？${keepLater || !hasLater ? '' : `第 ${i + 2} 层及之后的结果会清空`}`)) return;
                collectFields();
                State.stopped = false;
                log(`用改过的提示词重做第 ${i + 1} 层${keepLater ? '（保留后面的层）' : ''}`);
                await ensureOutputRules();
                await runRedo(e.redoWithPrompt(i, p, { keepLater }), i, '用改过的提示词重做');
            };
        document.querySelectorAll('[data-use-call]').forEach((b) => {
            b.onclick = async () => {
                if (e.running) return toast('正在处理中，先暂停再换', 'warning');
                const k = Number(b.dataset.useCall);
                if (!confirm(`用第 ${k + 1} 次请求的输出当第 ${i + 1} 层的结果？现在的结果可以用「撤销」换回来。`)) return;
                collectFields();
                State.stopped = false;
                try {
                    await e.adoptCall(i, k);
                    log(`第 ${i + 1} 层改用第 ${k + 1} 次请求的输出`);
                    toast(`第 ${i + 1} 层已改用第 ${k + 1} 次的输出`, 'success');
                } catch (err) {
                    toast(err.message || String(err), 'error');
                }
                saveProgress();
                renderAll();
            };
        });
        document.querySelectorAll('[data-copy-failed]').forEach((b) => {
            b.onclick = () => {
                const cur = e.results[i];
                const list = (cur && cur.patchStats && cur.patchStats.failed) || [];
                if (!list.length) return toast('没有没放进去的句子', 'info');
                const text = list.map((f) => `接在「${f.patch.anchor || ''}」${f.patch.op === 'replace' ? '（替换这句）' : '后面'}：\n${f.patch.text}`).join('\n\n');
                copyToClipboard(`第 ${i + 1} 层没放进去的 ${list.length} 句\n\n${text}`, `已复制 ${list.length} 句`);
            };
        });
        document.querySelectorAll('[data-retry-patch]').forEach((b) => {
            b.onclick = () => {
                try {
                    const res = e.retryFailedPatches(i);
                    toast(res.applied ? `放进去了 ${res.applied} 句${res.left ? `，还有 ${res.left} 句对不上` : ''}。不对可以点下面的撤销` : '正文里找不到能唯一对上的那句话，一句也没放进去', res.applied ? 'success' : 'warning');
                    if (res.applied) log(`第 ${i + 1} 层：没放进去的补充句子按锚点重新放进去 ${res.applied} 句${res.left ? `，剩 ${res.left} 句` : ''}`);
                } catch (err) {
                    toast(err.message, 'warning');
                }
                saveProgress();
                renderAll();
            };
        });
        document.querySelectorAll('[data-drop-patch]').forEach((b) => {
            b.onclick = () => {
                if (!confirm('把这层「没放进去」的句子从列表里清掉？正文不变。')) return;
                e.dropFailedPatches(i);
                saveProgress();
                renderAll();
            };
        });
        document.querySelectorAll('[data-revert-fix]').forEach((b) => {
            b.onclick = () => {
                if (e.running) return toast('正在处理中，先暂停再改', 'warning');
                try {
                    e.revertFix(i, Number(b.dataset.revertFix));
                } catch (err) {
                    return toast(err.message, 'warning');
                }
                log(`第 ${i + 1} 层：撤销了一条校对改动`);
                saveProgress();
                renderAll();
            };
        });
        document.querySelectorAll('[data-force-patch]').forEach((b) => {
            b.onclick = () => {
                if (e.running) return toast('正在处理中，先暂停再改', 'warning');
                const v = b.dataset.forcePatch;
                let n;
                try {
                    n = e.forcePatches(i, v === 'all' ? undefined : Number(v));
                } catch (err) {
                    return toast(err.message, 'warning');
                }
                if (!n) return toast('这条打不上去（正文里找不到它要接的那句话，可能已经改掉了）', 'warning');
                log(`第 ${i + 1} 层：手动确认了 ${n} 条超字数的补丁，已加进楼层（可以用「撤销」换回来）`);
                toast(`已加进去 ${n} 条`, 'success');
                saveProgress();
                renderAll();
            };
        });
        const hlBtn = $('nim-hl-toggle');
        if (hlBtn)
            hlBtn.onclick = () => {
                State.hlOff = !State.hlOff;
                renderDetail();
            };
        /** 重做、重 roll：成功、失败、出错、停止都给个说法，不会点了没反应 */
        async function runRedo(job, i, what) {
            renderButtons();
            renderDetail();
            try {
                const res = await job;
                if (!res) toast(`已停止，第 ${i + 1} 层保留原来的结果`, 'info');
                else if (res.status !== 'done' || res.restored) {
                    log(`第 ${i + 1} 层${what}没成功：${res.error || '格式一直不对'}（这次的原始输出接在「每次请求的原始输出」后面）`);
                    toast(`第 ${i + 1} 层${what}没成功，保留了原来的结果：${res.error || ''}`, 'error');
                } else toast(`第 ${i + 1} 层已${what}`, 'success');
            } catch (err) {
                log(`第 ${i + 1} 层${what}出错：${err.message || err}`);
                toast(`第 ${i + 1} 层${what}出错，保留了原来的结果：${err.message || err}`, 'error');
            }
            saveProgress();
            renderAll();
        }
        const srcChk = $('nim-edit-src');
        if (srcChk) srcChk.onchange = () => (State.editWithSource = srcChk.checked);
        const keepBox = $('nim-keep-later');
        if (keepBox) keepBox.onchange = () => (State.keepLater = keepBox.checked);
        const meditBtn = $('nim-medit-save');
        if (meditBtn)
            meditBtn.onclick = () => {
                if (e.running) return toast('正在处理中，先暂停再改', 'warning');
                let nr;
                try {
                    nr = e.manualEditLayer(i, { title: $('nim-medit-title').value, body: $('nim-medit-body').value, summary: $('nim-medit-sum').value, tags: $('nim-medit-tags').value, nsfw: $('nim-medit-nsfw') ? $('nim-medit-nsfw').checked : undefined });
                } catch (err) {
                    return toast(err.message, 'error');
                }
                if (!nr) return toast('没有改动', 'info');
                log(`第 ${i + 1} 层手动编辑已保存`);
                toast('已保存', 'success');
                saveProgress();
                renderAll();
            };
        const undoBtn = $('nim-undo-layer');
        if (undoBtn)
            undoBtn.onclick = () => {
                if (e.running) return toast('正在处理中，先暂停再撤销', 'warning');
                try {
                    const { label } = e.undoLayer(i);
                    log(`第 ${i + 1} 层撤销了「${label}」，退回到之前的结果`);
                    toast(`已撤销「${label}」`, 'success');
                } catch (err) {
                    return toast(err.message, 'error');
                }
                saveProgress();
                renderAll();
            };
        const rerollBtn = $('nim-reroll');
        if (rerollBtn)
            rerollBtn.onclick = async () => {
                if (e.running) return toast('正在处理中，先暂停再重做', 'warning');
                collectFields();
                State.stopped = false;
                log(`只重 roll 第 ${i + 1} 层，后面的层保留`);
                await ensureOutputRules();
                await runRedo(e.rerollLayer(i, { keepLater: true }), i, '重 roll');
            };
        $('nim-rerun').onclick = () => {
            if (!confirm(`第 ${i + 1} 层及之后的结果会清空，确定吗？`)) return;
            e.resetFrom(i);
            saveProgress();
            renderAll();
        };
        if (reviewing) {
            $('nim-accept').onclick = async () => {
                e.accept();
                await start();
                // 下一层又停下来等审阅：直接换到那一层，不用回列表找
                if (State.engine === e && e.reviewing !== null && State.selected === i && !typingIn($('nim-modal'))) {
                    State.selected = e.reviewing;
                    renderAll();
                    const sc = document.querySelector('#nim-modal .nim-body');
                    if (sc) sc.scrollTop = 0;
                }
            };
            $('nim-reject').onclick = async () => {
                const fb = $('nim-feedback').value.trim();
                if (!fb) return toast('请先写修改意见', 'warning');
                collectFields();
                State.stopped = false;
                if (State.settings.feedbackEditMode !== 'full') {
                    log(`按意见改第 ${i + 1} 层：${fb}`);
                    await ensureOutputRules();
                    await runEdit(e.rejectSmart(fb, { withSource: !!State.editWithSource }), i);
                    return;
                }
                log(`按意见重做第 ${i + 1} 层`);
                await ensureOutputRules();
                const job = e.reject(fb);
                renderButtons();
                try {
                    const res = await job;
                    if (res && res.status === 'done' && !res.restored && State.fbDrafts) {
                        delete State.fbDrafts[`review:${i}`];
                        if (State.selected === i && $('nim-feedback')) $('nim-feedback').value = '';
                    }
                    if (res && res.restored) {
                        log(`第 ${i + 1} 层按意见重做没成功（${res.error || '格式一直不对'}），原来的这层已放回，可以再提意见`);
                        toast('重做没成功，原来的这层已放回', 'warning');
                    }
                } catch (err) {
                    log(`第 ${i + 1} 层按意见重做失败：${err.message}，原来的这层已放回`);
                    toast(`重做失败：${err.message}`, 'error');
                }
                saveProgress();
                renderAll();
            };
        }
    }

    /** 改动带出来的新事实记进事实账本，从下一层起生效 */
    function recordEditFacts(i, facts) {
        const have = new Set((State.ledgerManual || []).map((m) => m.text));
        const add = (facts || []).filter((f) => !have.has(f));
        if (!add.length) return;
        State.ledgerManual = [...(State.ledgerManual || []), ...add.map((text) => ({ from: i + 1, text }))];
        log(`第 ${i + 1} 层改动带出的新事实，已记进事实账本（第 ${i + 2} 层起生效）：${add.join('；')}`);
        if (!State.settings.divergenceEnabled) log('提醒：设置里「启用剧情改写强规则」没开，事实账本不会发给 AI');
    }

    /** 同一个要求从第 i 层往后连着改到填的那层：一层接一层，每层只改相关段落 */
    async function runEditTail(i, fb) {
        const e = State.engine;
        const toN = parseInt(($('nim-edit-to') && $('nim-edit-to').value) || '', 10);
        const to = Number.isFinite(toN) ? Math.min(Math.max(toN, 1), e.layers.length) - 1 : e.layers.length - 1;
        if (to < i) return toast(`结束层不能比第 ${i + 1} 层还靠前`, 'warning');
        if (e.editing && e.editing.size) return toast(`第 ${[...e.editing].map((x) => x + 1).join('、')} 层正在按要求改，等改完再来`, 'warning');
        State.editTailTo = to + 1;
        collectFields();
        State.stopped = false;
        log(`从第 ${i + 1} 层到第 ${to + 1} 层按同一个要求连着改：${fb}`);
        await ensureOutputRules();
        let out;
        try {
            const job = e.editLayerRange(i, fb, { to, withSource: !!State.editWithSource }, (k, x) => {
                if (!x.ok) log(`第 ${k + 1} 层没改成，保留原样：${x.error}`);
                else if (x.res.mode === 'none') log(`第 ${k + 1} 层：AI 认为这层没有要改的地方，没动`);
                else if (x.res.mode === 'needs-full') log(`第 ${k + 1} 层：AI 认为这层只改几段做不到（${x.res.reason}），先跳过，之后可以单独在这层整层重做`);
                else {
                    log(`第 ${k + 1} 层：正文改了 ${x.res.applied} 处${x.res.bad ? `，${x.res.bad} 处段号对不上没用上` : ''}${x.res.worldbook ? `，世界书新增或更新 ${x.res.worldbook} 条` : ''}${x.res.table ? '，表格换成新的' : ''}`);
                    recordEditFacts(k, x.res.facts);
                }
                saveProgress();
                renderAll();
            });
            renderButtons();
            renderDetail();
            out = await job;
        } catch (err) {
            log(`连着改没开始：${err.message}`);
            toast(`没开始：${err.message}`, 'error');
            saveProgress();
            renderAll();
            return;
        }
        if (out.edited.length && State.fbDrafts) {
            delete State.fbDrafts[`layer:${i}`];
            if (State.selected === i && $('nim-layer-fb')) $('nim-layer-fb').value = '';
        }
        const list = (xs) => xs.map((x) => (typeof x === 'number' ? x : x.index) + 1).join('、');
        let msg = `连着改完：${out.total} 层里改了 ${out.edited.length} 层`;
        if (out.unchanged.length) msg += `，${out.unchanged.length} 层不用改`;
        if (out.needsFull.length) msg += `，第 ${list(out.needsFull)} 层要整层重做（跳过了）`;
        if (out.failed.length) msg += `，第 ${list(out.failed)} 层没改成（保留原样）`;
        if (out.stopped) msg += '，已停止';
        if (out.userPaused !== undefined) {
            msg += `，已暂停。要接着改就打开第 ${out.userPaused + 1} 层，勾「往后连着改」再点一次`;
            State.selected = out.userPaused;
        }
        if (out.paused) {
            msg += `。连着两层失败（${out.paused.error}），停在第 ${out.paused.index + 1} 层，后面的层没动`;
            State.selected = out.paused.index;
        }
        log(msg);
        toast(msg, out.failed.length || out.needsFull.length || out.stopped || out.paused ? 'warning' : 'success');
        saveProgress();
        renderAll();
    }

    /** 按意见只改几处：等结果、写日志、刷新 */
    async function runEdit(job, i) {
        renderButtons();
        renderDetail();
        try {
            const res = await job;
            const ok = res && !(res.mode === 'full' && res.result && (res.result.restored || res.result.status !== 'done'));
            if (ok && State.fbDrafts) {
                delete State.fbDrafts[`layer:${i}`];
                delete State.fbDrafts[`review:${i}`];
                // 改成功了：意见框清空，不然重画时又被当成没保存的字放回去
                if (State.selected === i) for (const id of ['nim-layer-fb', 'nim-feedback']) if ($(id)) $(id).value = '';
            }
            if (!res) log(`第 ${i + 1} 层：已停止，这层没动，写的意见还在`);
            else if (res.mode === 'full' && res.result && res.result.restored) {
                log(`第 ${i + 1} 层：AI 认为要整层重做（${res.reason || ''}），但整层重做没成功（${res.result.error || '格式一直不对'}），原来的这层已放回，可以再提意见`);
                toast('整层重做没成功，原来的这层已放回', 'warning');
            } else if (res.mode === 'full') log(`第 ${i + 1} 层：AI 认为要整层重做（${res.reason || ''}），已整层重做`);
            else {
                log(`第 ${i + 1} 层：正文改了 ${res.applied} 处${res.bad ? `，${res.bad} 处段号对不上没用上` : ''}${res.worldbook ? `，世界书新增或更新 ${res.worldbook} 条` : ''}${res.table ? '，表格换成新的' : ''}，其余没动`);
                recordEditFacts(i, res.facts);
                toast(`正文改了 ${res.applied} 处${res.worldbook ? `，世界书 ${res.worldbook} 条` : ''}`, 'success');
            }
        } catch (err) {
            log(`第 ${i + 1} 层按意见修改失败：${err.message}`);
            toast(`没改成：${err.message}（AI 的回复在下面「请求记录」里）`, 'error');
        }
        saveProgress();
        renderAll();
    }

    function renderExport() {
        if (!$('nim-card-name')) return;
        $('nim-card-name').value = State.meta.cardName || baseName();
        $('nim-world-name').value = State.meta.worldName || State.meta.cardName || baseName();
        $('nim-card-desc').value = State.meta.description || '';
        if ($('nim-view-wb')?.open) renderViewWorldbook();
        if ($('nim-view-tb')?.open) renderViewTables();
        renderAvatar();
        renderLastImport();
    }

    /** 角色卡头像：选了图就显示选的；没选但已经绑了卡，显示那张卡现在的头像 */
    function renderAvatar() {
        const img = $('nim-avatar-img');
        if (!img) return;
        const m = State.meta;
        const bound = m.avatar && ST.avatarThumb(m.avatar);
        const picked = m.avatarImage || '';
        const src = picked || bound || '';
        if (src) {
            if (img.dataset.src !== (picked ? 'picked:' + picked.length : 'card:' + m.avatar)) {
                img.src = src;
                img.dataset.src = picked ? 'picked:' + picked.length : 'card:' + m.avatar;
            }
        } else {
            img.removeAttribute('src');
            delete img.dataset.src;
        }
        img.hidden = !src;
        $('nim-avatar-ph').hidden = !!src;
        $('nim-card-avatar').textContent = bound ? '已绑定上次导入的那张卡，这次会更新它并新建一个聊天。' : '导入时会新建一张角色卡。点左边选头像，不选就用酒馆默认的。';
        $('nim-avatar-acts').hidden = !picked;
        $('nim-avatar-state').textContent = picked ? (m.avatarDirty === false ? '这张头像已经用在角色卡上了' : bound ? '导入时把角色卡头像换成这张' : '导入时用这张做角色卡头像') : '';
    }

    /** 选的图缩到够用的大小存下来（存档里带着，下次打开还在） */
    function onAvatarFile(file) {
        if (!/^image\//.test(file.type)) return toast('请选一张图片', 'warning');
        const url = URL.createObjectURL(file);
        const im = new Image();
        im.onload = () => {
            const k = Math.min(1, 1024 / Math.max(im.width, im.height));
            const cv = document.createElement('canvas');
            cv.width = Math.max(1, Math.round(im.width * k));
            cv.height = Math.max(1, Math.round(im.height * k));
            cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
            URL.revokeObjectURL(url);
            State.meta.avatarImage = cv.toDataURL('image/png');
            State.meta.avatarDirty = true;
            saveProgress();
            renderAvatar();
            toast('头像选好了，导入酒馆时用上', 'success');
        };
        im.onerror = () => {
            URL.revokeObjectURL(url);
            toast('这张图读不出来，换一张试试', 'error');
        };
        im.src = url;
    }

    function fmtWhen(ts) {
        const d = new Date(ts);
        const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
        const diff = Math.round((day(new Date()) - day(d)) / 86400000);
        const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        return `${diff === 0 ? '今天' : diff === 1 ? '昨天' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`} ${hm}`;
    }

    function renderLastImport() {
        const box = $('nim-last-import');
        if (!box) return;
        const li = State.meta.lastImport;
        box.hidden = !li;
        if (!li) return;
        const T = { ok: '表格核对通过', diff: '表格和预期不一致，详情见日志', error: '表格没建成，可以点下面「只在当前聊天重建表格」', none: '' };
        box.className = `nim-last-import ${li.tables === 'diff' || li.tables === 'error' ? 'warn' : ''}`;
        box.innerHTML = `<span class="nim-last-mark">${li.tables === 'diff' || li.tables === 'error' ? '!' : '✓'}</span><span>上次导入：${esc(fmtWhen(li.at))}，${li.layers} 层${T[li.tables] ? `，${T[li.tables]}` : ''}。</span>`;
    }

    /** 导入酒馆页：这次会写进去什么，一眼看清 */
    function renderExportSum() {
        const box = $('nim-export-sum');
        if (!box) return;
        const e = State.engine;
        const s = State.settings;
        let done = 0;
        let chars = 0;
        if (e)
            e.results.forEach((r) => {
                if (!r || r.status !== 'done' || r.skipped) return;
                done++;
                for (const p of r.finalParas || []) chars += String(p || '').length;
            });
        const total = e ? e.layers.length : 0;
        let wbN = 0;
        try {
            const wb = e && done ? e.finalState().worldbook || {} : {};
            wbN = Object.values(wb).reduce((a, x) => a + Object.keys(x || {}).length, 0);
        } catch (err) {
            /* 数不出来就不写条数 */
        }
        const plotN = s.plotSummaryEntries && s.worldbookEnabled !== false ? done : 0;
        const tpl = State.tableTemplate;
        const imgs = s.imageMode === 'off' ? 0 : (State.images || []).length;
        const desc = (State.meta.description || '').trim();
        const row = (k, v, o = {}) => {
            const tag = o.attr ? 'button' : 'div';
            return `<${tag} class="nim-res nim-sum-row" ${o.attr || ''}><span class="nim-sum-k"><b>${k}</b>${o.sub ? `<span class="nim-sum-sub ${o.warn ? 'warn' : ''}">${esc(o.sub)}</span>` : ''}</span><span class="nim-sum-v ${o.act ? 'act' : ''}">${esc(v)}</span>${o.attr && !o.act ? '<span class="nim-chev r"></span>' : ''}</${tag}>`;
        };
        box.innerHTML = [
            row('聊天楼层', done ? `${done} 层 · ${fmtNum(chars)}字` : '还没有处理好的层', done && done < total ? { sub: `共 ${total} 层，还有 ${total - done} 层没处理` } : {}),
            row('世界书', wbN + plotN ? `${wbN + plotN} 条` : s.worldbookEnabled ? '还没有条目' : '没开', wbN + plotN ? { attr: 'data-goto="nim-view-wb"', sub: plotN ? `其中每层剧情 ${plotN} 条` : '' } : {}),
            row('记忆表格', s.tablesEnabled ? (tpl ? `${tpl.tables.length} 张 · 导入后逐层重建` : '没导入模板，这次不填') : '没开', s.tablesEnabled && tpl && done ? { attr: 'data-goto="nim-view-tb"' } : {}),
            row('插图', imgs ? `${imgs} 张` : s.imageMode === 'off' ? '设置里选了不导入' : '没有'),
            desc
                ? row('角色卡简介', `已写 ${desc.length} 字`, { attr: 'data-goto="nim-card-desc"' })
                : row('角色卡简介', '现在写', { attr: 'data-sum-act="desc"', act: true, sub: s.apiEndpoint ? '还是空的，导入时会先让 AI 写' : '还是空的', warn: true }),
        ].join('');
        const btn = $('nim-import');
        if (btn && !btn.disabled) btn.textContent = done ? `导入已处理的 ${done} 层` : '一键导入酒馆';
    }

    /** 导出页：全部世界书条目（合并后、导出时的样子） */
    function renderViewWorldbook() {
        const box = $('nim-view-wb-body');
        if (!box) return;
        const e = State.engine;
        let entries = [];
        try {
            entries = e ? Object.values(e.exportWorldbook().entries || {}) : [];
        } catch (err) {
            box.innerHTML = `<div class="nim-alert warn">${esc(err.message || String(err))}</div>`;
            return;
        }
        const badge = $('nim-view-wb-badge');
        if (badge) badge.textContent = entries.length ? `（${entries.length} 条）` : '';
        if (!entries.length) {
            box.innerHTML = '<div class="nim-muted">还没有世界书条目</div>';
            return;
        }
        const q = ($('nim-view-wb-q')?.value || '').trim();
        const hit = (x) => !q || [x.comment, (x.key || []).join(' '), x.content].some((t) => String(t || '').includes(q));
        const groups = new Map();
        for (const x of entries.filter(hit)) {
            const cat = splitWbComment(x.comment).cat || '其他';
            if (!groups.has(cat)) groups.set(cat, []);
            groups.get(cat).push(x);
        }
        if (!groups.size) {
            box.innerHTML = '<div class="nim-muted">没有搜到</div>';
            return;
        }
        const fixedComments = new Set(entries.filter((x) => String(x.comment || '').startsWith('剧情 - ')).map((x) => x.comment));
        for (const d of State.settings.wbDefaultEntries || []) fixedComments.add(`${d.category || '默认'} - ${d.name}`);
        const edits = e.listWbEdits ? e.listWbEdits().length : 0;
        const defs = (State.settings.wbDefaultEntries || []).length;
        const tools = `<div class="nim-row" style="flex-wrap:wrap"><button class="nim-btn sm" data-wbt-dup="1">检查同一角色</button><button class="nim-btn sm" data-wbt-pick="1">手动合并</button><button class="nim-btn sm" data-wbt-cons="1">整理条目</button><button class="nim-btn sm" data-wbt-kw="1">精简关键词</button><button class="nim-btn sm" data-wbt-clean="1">清理标签</button><button class="nim-btn sm ghost" data-wbt-defs="1">默认条目（${defs}）</button>${edits ? `<button class="nim-btn sm ghost" data-wbt-edits="1">手动修改记录（${edits}）</button>` : ''}</div>`;
        box.innerHTML =
            tools +
            [...groups.entries()]
                .map(
                    ([cat, list]) =>
                        `<div class="nim-sub">${esc(cat)}（${list.length}）</div><ul class="nim-wb-list">` +
                        list
                            .map((x) => {
                                const name = splitWbComment(x.comment).name;
                                const fixed = fixedComments.has(x.comment);
                                return `<li><details class="nim-fold"><summary><b>${esc(name)}</b> <span class="nim-muted">${fmtNum(String(x.content || '').length)} 字${x.constant ? ' · 常驻' : ''}${x.disable ? ' · 已关闭' : ''}</span></summary>${(x.key || []).length ? `<div class="nim-muted">关键词：${esc(x.key.join('、'))}</div>` : ''}<div class="nim-wb-content">${esc(String(x.content || ''))}</div>${fixed ? `<div class="nim-muted">${cat === '剧情' ? '剧情摘要条目，跟着每层摘要走' : '默认条目，在「默认条目」里改'}</div>` : `<div class="nim-row" style="flex-wrap:wrap"><button class="nim-btn sm" data-wbt-hist="1" data-cat="${esc(cat)}" data-name="${esc(name)}">修改 / 历史版本</button><button class="nim-btn sm" data-wbt-roll="1" data-cat="${esc(cat)}" data-name="${esc(name)}">重新生成</button><button class="nim-btn sm" data-wbt-cfg="1" data-cat="${esc(cat)}" data-name="${esc(name)}">单独设置</button><button class="nim-btn sm ghost" data-wbt-del="1" data-cat="${esc(cat)}" data-name="${esc(name)}">删除</button></div>`}</details></li>`;
                            })
                            .join('') +
                        '</ul>',
                )
                .join('');
    }

    // ============================================
    // 整理世界书：历史版本、回退、AI 合并、同一角色合并
    // ============================================

    const wbtUi = { cons: [], consRes: [], cat: '', name: '', keys: [], hist: [], groups: [], draft: null, rolls: [], rollReq: '', pick: [], kw: [], tags: '', defEdit: null };
    const KIND = { new: '新建', replace: '整条替换', append: '接在后面', edit: '手动修改' };

    /** 收起整理世界书的面板。AI 干活的那一会儿用户可能已经切到别的书或关了窗口，这时界面元素不在了，不能因此报错把后面的保存跳过 */
    function hideWbt() {
        const el = $('nim-wbt');
        if (el) el.hidden = true;
    }

    function openWbt(title, html) {
        if (!$('nim-wbt')) return; // 窗口关了，或者屏幕上是别的书
        $('nim-wbt-title').textContent = title;
        $('nim-wbt-body').innerHTML = html;
        $('nim-wbt').hidden = false;
    }

    function wbtBusy() {
        const e = State.engine;
        if (!e) return '还没有处理结果';
        if (e.running) return '正在处理中，先暂停再整理世界书';
        return '';
    }

    function afterWbEdit(msg) {
        saveProgress();
        toast(msg, 'success');
        log(msg);
        renderAll();
        if ($('nim-view-wb')?.open) renderViewWorldbook();
    }

    /** 列表里显示的那条（关键词是换过主角名的写法） */
    function shownEntry(cat, name) {
        const e = State.engine;
        return Object.values(e.exportWorldbook().entries || {}).find((x) => x.comment === `${cat} - ${name}`) || null;
    }

    function openWbHistory(cat, name) {
        const e = State.engine;
        wbtUi.cat = cat;
        wbtUi.name = name;
        wbtUi.draft = null;
        wbtUi.keys = (shownEntry(cat, name) || {}).key || [];
        wbtUi.hist = e.entryHistory(cat, name);
        renderWbHistory();
    }

    // ---- 单条重新生成：按它出现过的几层原文 + 用户要求重写，可以多来几次挑一个 ----
    function openWbRoll(cat, name) {
        wbtUi.cat = cat;
        wbtUi.name = name;
        wbtUi.rolls = [];
        wbtUi.rollReq = '';
        renderWbRoll();
    }

    function renderWbRoll() {
        const e = State.engine;
        const src = e.entrySources(wbtUi.cat, wbtUi.name);
        const cur = (shownEntry(wbtUi.cat, wbtUi.name) || {}).content || '';
        const rolls = wbtUi.rolls
            .map((r, k) => ({ r, k }))
            .reverse()
            .map(({ r, k }) => `<details class="nim-fold"${k === wbtUi.rolls.length - 1 ? ' open' : ''}><summary>第 ${k + 1} 次 · ${fmtNum(r.length)} 字</summary><div class="nim-wb-content">${esc(r)}</div><div class="nim-row"><button class="nim-btn primary sm" data-wbt-rollpick="${k}">用这一版</button></div></details>`)
            .join('');
        openWbt(
            `重新生成 / ${wbtUi.name}`,
            `<div class="nim-muted">把这条出现、改动过的 ${src.length} 层原文（${src.map((x) => x.layer + 1).join('、') || '无'} 层）和现有内容发给 AI，重新写完整的一条。可以多来几次，挑一版再保存；保存后可以在「手动修改记录」里撤销。</div>
            <div class="nim-field"><label>你的要求 <span class="nim-hint">· 可以不写，比如「补全外貌和说话风格」「年龄写错了，是 17 岁」</span></label><textarea id="nim-wbt-req" class="nim-input nim-textarea" rows="3">${esc(wbtUi.rollReq)}</textarea></div>
            <div class="nim-row"><button class="nim-btn primary sm" data-wbt-rollgo="1">${wbtUi.rolls.length ? '再来一次' : '开始生成'}</button></div>
            ${rolls ? `<div class="nim-sub">生成的版本（${wbtUi.rolls.length}）</div>${rolls}` : ''}
            <details class="nim-fold"><summary>现在的内容 · ${fmtNum(cur.length)} 字</summary><div class="nim-wb-content">${esc(cur)}</div></details>`,
        );
    }

    // ---- 单条设置：常驻 / 关键词触发、位置、深度、顺序、关闭 ----
    function openWbCfg(cat, name) {
        const e = State.engine;
        wbtUi.cat = cat;
        wbtUi.name = name;
        const { own, category: cc } = e.entryConfig(cat, name);
        const posName = (v) => (POS_OPTIONS.find(([x]) => Number(x) === Number(v)) || [, String(v)])[1];
        const lamp = own.constant === true ? 'blue' : own.constant === false ? 'green' : '';
        openWbt(
            `单独设置 / ${name}`,
            `<div class="nim-muted">只改这一条导出到酒馆时的设置，留空的跟分类走（分类现在是：${cc.constant ? '常驻' : '关键词触发'}、${esc(posName(cc.position))}、深度 ${cc.depth}、顺序 ${cc.order} 起）。</div>
            <div class="nim-field"><label>触发方式</label><select id="nim-wbc-lamp" class="nim-input"><option value="">跟分类</option><option value="blue"${lamp === 'blue' ? ' selected' : ''}>常驻（蓝灯）</option><option value="green"${lamp === 'green' ? ' selected' : ''}>关键词触发（绿灯）</option></select></div>
            <div class="nim-grid">
              <div class="nim-field"><label>位置</label><select id="nim-wbc-pos" class="nim-input"><option value="">跟分类</option>${POS_OPTIONS.map(([v, l]) => `<option value="${v}"${own.position !== undefined && Number(own.position) === Number(v) ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
              <div class="nim-field"><label>深度</label><input id="nim-wbc-depth" class="nim-input" type="number" min="0" max="999" placeholder="跟分类" value="${own.depth ?? ''}"></div>
              <div class="nim-field"><label>顺序</label><input id="nim-wbc-order" class="nim-input" type="number" placeholder="跟分类" value="${own.order ?? ''}"></div>
            </div>
            <label class="nim-check"><input type="checkbox" id="nim-wbc-off"${own.disable ? ' checked' : ''}><span class="nim-switch"></span><span>关闭这条<span class="nim-hint">导出时带上但不启用，酒馆里随时能打开</span></span></label>
            <div class="nim-row"><button class="nim-btn primary sm" data-wbt-cfgsave="1">保存</button><button class="nim-btn sm ghost" data-wbt-cfgreset="1">全部跟分类</button></div>`,
        );
    }

    // ---- 手动合并：勾几条同一分类的 ----
    function openWbPick() {
        const e = State.engine;
        const groups = new Map();
        for (const x of Object.values(e.exportWorldbook().entries || {})) {
            const [cat, ...rest] = String(x.comment || '').split(' - ');
            if (!rest.length || (State.settings.wbDefaultEntries || []).some((d) => `${d.category || '默认'} - ${d.name}` === x.comment) || cat === '剧情') continue;
            if (!groups.has(cat)) groups.set(cat, []);
            groups.get(cat).push(rest.join(' - '));
        }
        wbtUi.pick = [...groups.entries()];
        openWbt(
            '手动合并',
            `<div class="nim-muted">勾上同一个分类里要合成一条的几条，再选保留哪个名字。AI 会把内容合成完整的一条，其他名字留在关键词里。可以在「手动修改记录」里撤销。</div>` +
                wbtUi.pick
                    .map(
                        ([cat, names], ci) =>
                            `<details class="nim-fold"><summary>${esc(cat)}（${names.length}）</summary>${names.map((n, k) => `<label class="nim-check"><input type="checkbox" data-wbt-pk="${ci}:${k}"><span class="nim-switch"></span><span>${esc(n)}</span></label>`).join('')}</details>`,
                    )
                    .join('') +
                `<div class="nim-field"><label>保留的名字 <span class="nim-hint">· 不填就用勾的第一条</span></label><input id="nim-wbt-main" class="nim-input"></div><div class="nim-row"><button class="nim-btn primary sm" data-wbt-pickgo="1">合并勾上的</button></div>`,
        );
    }

    // ---- 关键词精简 ----
    function openWbKw() {
        const e = State.engine;
        const cats = Object.keys(e.finalState().worldbook || {}).filter((c) => Object.keys(e.finalState().worldbook[c] || {}).length);
        openWbt(
            '精简关键词',
            `<div class="nim-muted">让 AI 把关键词里的描述词（外貌、身份、性格、关系这类不能直接叫出来的词）删掉，只留名字、简称、外号。乱触发少了，条目更准。先列出来给你看，勾选后再改；之后各层新加的关键词照样会加进来。</div>` +
                cats.map((c) => `<label class="nim-check"><input type="checkbox" data-wbt-kwcat="${esc(c)}"${/角色|人物/.test(c) ? ' checked' : ''}><span class="nim-switch"></span><span>${esc(c)}</span></label>`).join('') +
                `<div class="nim-row"><button class="nim-btn primary sm" data-wbt-kwgo="1">让 AI 精简</button></div>`,
        );
    }

    function renderWbKwResult() {
        const list = wbtUi.kw || [];
        openWbt(
            '精简关键词',
            list.length
                ? `<div class="nim-muted">${list.length} 条可以精简，删掉的词标了删除线。勾上要改的。</div>` +
                      list
                          .map(
                              (x, k) =>
                                  `<label class="nim-check" style="margin:6px 0"><input type="checkbox" data-wbt-kwi="${k}" checked><span class="nim-switch"></span><span>${esc(x.category)} / <b>${esc(x.name)}</b><span class="nim-hint">${x.before.map((w) => (x.removed.includes(w) ? `<s>${esc(w)}</s>` : esc(w))).join('、')}</span></span></label>`,
                          )
                          .join('') +
                      `<div class="nim-row"><button class="nim-btn primary sm" data-wbt-kwapply="1">应用勾上的</button></div>`
                : '<div class="nim-muted">关键词都已经很干净，没什么要删的。</div>',
        );
    }

    // ---- 整理条目：AI 去掉重复信息、合并相似描述（和 TXT转世界书 一样），先看结果再应用 ----
    function openWbCons() {
        const e = State.engine;
        const wb = e.finalState().worldbook || {};
        const st = e.exportWorldbook().entries || {};
        const groups = new Map();
        for (const x of Object.values(st)) {
            const [cat, ...rest] = String(x.comment || '').split(' - ');
            if (!rest.length || !wb[cat]) continue;
            if (!groups.has(cat)) groups.set(cat, []);
            groups.get(cat).push({ name: rest.join(' - '), len: String(x.content || '').length });
        }
        wbtUi.cons = [...groups.entries()];
        const tpl = State.settings.wbConsolidatePrompt || C.DEFAULT_CONSOLIDATE_PROMPT;
        openWbt(
            '整理条目',
            `<div class="nim-muted">让 AI 把条目里重复的信息去掉、相似的描述合在一起，独特的细节都保留。一条发一次请求，整理完先列出来给你看，勾选后再换上；换上后可以在「手动修改记录」里一起撤销。</div>
            <div class="nim-row"><button class="nim-btn sm ghost" data-wbt-consall="1">全选</button><button class="nim-btn sm ghost" data-wbt-consnone="1">全不选</button><button class="nim-btn sm ghost" data-wbt-conslong="1">只选 1500 字以上的</button></div>` +
                wbtUi.cons
                    .map(
                        ([cat, list], ci) =>
                            `<details class="nim-fold"><summary>${esc(cat)}（${list.length}）</summary>${list.map((x, k) => `<label class="nim-check"><input type="checkbox" data-wbt-ck="${ci}:${k}" data-len="${x.len}"><span class="nim-switch"></span><span>${esc(x.name)} <span class="nim-hint">${fmtNum(x.len)} 字</span></span></label>`).join('')}</details>`,
                    )
                    .join('') +
                `<details class="nim-fold"><summary>整理用的提示词（可以改，{CONTENT} 会换成条目内容）</summary><textarea id="nim-wbt-constpl" class="nim-input nim-textarea" rows="10">${esc(tpl)}</textarea><div class="nim-row"><button class="nim-btn sm ghost" data-wbt-constplreset="1">恢复默认</button></div></details>
                <div class="nim-row"><button class="nim-btn primary sm" data-wbt-consgo="1">开始整理勾上的</button></div><div id="nim-wbt-consout"></div>`,
        );
    }

    function renderWbConsResult() {
        const list = wbtUi.consRes || [];
        const ok = list.filter((x) => x.after);
        openWbt(
            '整理条目',
            `<div class="nim-muted">整理好 ${ok.length} 条${list.length > ok.length ? `，${list.length - ok.length} 条失败（原样保留）` : ''}。变短很多的标了黄色，展开看看有没有丢信息再勾。</div>` +
                list
                    .map((x, k) =>
                        x.after
                            ? `<details class="nim-fold"><summary><label class="nim-check" style="display:inline-flex;margin:0" onclick="event.stopPropagation()"><input type="checkbox" data-wbt-cri="${k}"${x.after.length < x.before.length * 0.5 ? '' : ' checked'}><span class="nim-switch"></span></label> ${esc(x.category)} / <b>${esc(x.name)}</b> <span class="nim-hint"${x.after.length < x.before.length * 0.5 ? ' style="color:var(--warn,#e0a030)"' : ''}>${fmtNum(x.before.length)} → ${fmtNum(x.after.length)} 字</span></summary><div class="nim-sub">整理后</div><div class="nim-wb-content">${esc(x.after)}</div><div class="nim-sub">原来</div><div class="nim-wb-content">${esc(x.before)}</div></details>`
                            : `<div class="nim-muted">${esc(x.category)} / ${esc(x.name)}：失败（${esc(x.error || '')}）</div>`,
                    )
                    .join('') +
                (ok.length ? `<div class="nim-row"><button class="nim-btn primary sm" data-wbt-consapply="1">换上勾选的</button></div>` : ''),
        );
    }

    // ---- 清理标签 ----
    function openWbClean() {
        openWbt(
            '清理标签',
            `<div class="nim-muted">AI 有时把思考过程或别的标签写进条目内容。写上标签名，整段（从 &lt;标签&gt; 到 &lt;/标签&gt;）删掉，落单的标签也删。</div>
            <div class="nim-field"><label>标签名 <span class="nim-hint">· 逗号隔开</span></label><input id="nim-wbt-tags" class="nim-input" value="${esc(wbtUi.tags || 'thinking, think')}"></div>
            <div class="nim-row"><button class="nim-btn sm" data-wbt-cleanscan="1">先看看有哪些</button></div><div id="nim-wbt-cleanout"></div>`,
        );
    }

    // ---- 默认条目：设置里写好，导出时固定加进去 ----
    function renderWbDefs() {
        const list = State.settings.wbDefaultEntries || [];
        const k = wbtUi.defEdit;
        const d = k === null || k === undefined ? null : list[k] || { category: '默认', name: '', keys: '', content: '', constant: true, position: 0, depth: 4, order: 100 };
        const form = d
            ? `<div class="nim-sub">${k < list.length ? '改这条' : '新加一条'}</div>
            <div class="nim-grid"><div class="nim-field"><label>分类</label><input id="nim-wbd-cat" class="nim-input" value="${esc(d.category || '默认')}"></div><div class="nim-field"><label>条目名</label><input id="nim-wbd-name" class="nim-input" value="${esc(d.name || '')}"></div></div>
            <div class="nim-field"><label>关键词 <span class="nim-hint">· 逗号隔开，常驻的可以不写</span></label><input id="nim-wbd-keys" class="nim-input" value="${esc(Array.isArray(d.keys) ? d.keys.join('、') : d.keys || '')}"></div>
            <div class="nim-field"><label>内容</label><textarea id="nim-wbd-content" class="nim-input nim-textarea" rows="6">${esc(d.content || '')}</textarea></div>
            <div class="nim-grid">
              <div class="nim-field"><label>位置</label><select id="nim-wbd-pos" class="nim-input">${POS_OPTIONS.map(([v, l]) => `<option value="${v}"${Number(d.position ?? 0) === Number(v) ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
              <div class="nim-field"><label>深度</label><input id="nim-wbd-depth" class="nim-input" type="number" min="0" max="999" value="${d.depth ?? 4}"></div>
              <div class="nim-field"><label>顺序</label><input id="nim-wbd-order" class="nim-input" type="number" value="${d.order ?? 100}"></div>
            </div>
            <label class="nim-check"><input type="checkbox" id="nim-wbd-const"${d.constant ? ' checked' : ''}><span class="nim-switch"></span><span>常驻（蓝灯）</span></label>
            <div class="nim-row"><button class="nim-btn primary sm" data-wbt-defsave="1">保存</button><button class="nim-btn sm ghost" data-wbt-defcancel="1">取消</button></div>`
            : '';
        openWbt(
            '默认条目',
            `<div class="nim-muted">这里的条目每次导出世界书都会原样加进去（不经过 AI），适合放世界观总述、写作要求这类固定内容。存在设置里，换书也还在。</div>` +
                (list.length
                    ? list
                          .map(
                              (x, i) =>
                                  `<div class="nim-row" style="justify-content:space-between"><span>${esc(x.category || '默认')} / <b>${esc(x.name)}</b> <span class="nim-muted">${fmtNum(String(x.content || '').length)} 字${x.constant ? ' · 常驻' : ''}</span></span><span><button class="nim-btn sm" data-wbt-defedit="${i}">改</button><button class="nim-btn sm ghost" data-wbt-defdel="${i}">删</button></span></div>`,
                          )
                          .join('')
                    : '<div class="nim-muted">还没有</div>') +
                (d ? form : '<div class="nim-row"><button class="nim-btn sm" data-wbt-defadd="1">新加一条</button></div>'),
        );
    }

    function renderWbHistory() {
        const h = wbtUi.hist;
        const cur = h.length ? h[h.length - 1].content : '';
        const draft = wbtUi.draft;
        const top = `<div class="nim-muted">这条在每一层处理完后的样子（只列有变化的层，新的在上面）。回退或保存修改后，后面的层在改好的内容上接着改，不用重跑。改错了可以在「手动修改记录」里撤销。</div>
          <div class="nim-field"><label>条目名</label><input id="nim-wbt-name" class="nim-input" value="${esc(wbtUi.name)}"></div>
          <div class="nim-field"><label>关键词 <span class="nim-hint">· 逗号或顿号隔开，整组换掉</span></label><input id="nim-wbt-keys" class="nim-input" value="${esc(wbtUi.keys.join('、'))}"></div>
          <div class="nim-field"><label>${draft ? 'AI 写的结果（可以再改，确认后点保存）' : '当前内容（可以直接改）'}</label><textarea id="nim-wbt-text" class="nim-input nim-textarea" rows="8">${esc(draft ?? cur)}</textarea></div>
          <div class="nim-row"><button class="nim-btn primary sm" data-wbt-save="1">保存成这条的内容</button>${draft ? '<button class="nim-btn sm" data-wbt-cancel="1">不用 AI 的结果</button>' : ''}</div>`;
        const list = h
            .map((v, k) => ({ v, k }))
            .reverse()
            .map(
                ({ v, k }) =>
                    `<details class="nim-fold"><summary>第 ${v.layer + 1} 层之后 · ${KIND[v.kind] || v.kind} · ${fmtNum(v.content.length)} 字${v.name !== h[h.length - 1].name ? ` · 当时叫 ${esc(v.name)}` : ''}</summary><div class="nim-wb-content">${esc(v.content)}</div><div class="nim-row"><button class="nim-btn sm" data-wbt-back="${k}">回退到这个版本</button>${k < h.length - 1 ? `<button class="nim-btn sm" data-wbt-ai="${k}">用 AI 合并（这个版本 + 之后的内容）</button>` : ''}</div></details>`,
            )
            .join('');
        openWbt(`${wbtUi.cat} / ${wbtUi.name}`, top + `<div class="nim-sub">历史版本（${h.length}）</div>` + (list || '<div class="nim-muted">没有找到历史</div>'));
    }

    async function startDupCheck() {
        const e = State.engine;
        const groups = e.findDuplicateGroups();
        if (!groups.length) return toast('没找到名字或关键词相近的条目', 'info');
        if (!confirm(`找到 ${groups.length} 组名字或关键词相近的条目，让 AI 判断哪些是同一个吗？（发一次请求）`)) return;
        State.stopped = false;
        toast('AI 判断中…', 'info');
        try {
            wbtUi.groups = await e.verifyDuplicateGroups(groups);
        } catch (err) {
            return toast(`判断失败：${err.message}`, 'error');
        }
        if (!wbtUi.groups.length) return toast(`${groups.length} 组都不是同一个`, 'success');
        renderDupGroups();
    }

    function renderDupGroups() {
        const html =
            `<div class="nim-muted">AI 认为下面每组是同一个人（或同一个东西）。勾上要合并的，合并时会让 AI 把几条的内容合成完整的一条，名字都留在关键词里。改错了可以在「手动修改记录」里撤销。</div>` +
            wbtUi.groups
                .map(
                    (g, k) =>
                        `<label class="nim-check" style="margin:8px 0"><input type="checkbox" data-wbt-g="${k}" checked><span class="nim-switch"></span><span>${esc(g.category)}：${esc(g.display.join(' + '))} → 保留「${esc(g.display[g.names.indexOf(g.mainName)] || g.mainName)}」${g.reason ? `<span class="nim-hint">${esc(g.reason)}</span>` : ''}</span></label>`,
                )
                .join('') +
            `<div class="nim-row"><button class="nim-btn primary sm" data-wbt-merge="1">合并勾上的</button></div>`;
        openWbt('同一角色检查', html);
    }

    function renderWbEdits() {
        const e = State.engine;
        const list = e.listWbEdits();
        const desc = (ed) => {
            if (ed.type === 'merge') return `合并 ${ed.names.join(' + ')} → ${ed.mainName}`;
            if (ed.type === 'batch') return ed.label || `批量修改 ${(ed.edits || []).length} 条`;
            if (ed.type === 'delete') return `删除「${ed.name}」`;
            if (ed.type === 'config') return `改了「${ed.name}」的单独设置`;
            if (ed.type === 'edit') return `改了「${ed.name}」的${[ed.content !== undefined ? '内容' : '', ed.newName ? `名字（→ ${ed.newName}）` : '', ed.newKeys ? '关键词' : ''].filter(Boolean).join('、')}`;
            return `改了「${ed.name}」的内容`;
        };
        openWbt(
            '手动修改记录',
            `<div class="nim-muted">这些修改在对应那层算完后套上。撤销后这条世界书按 AI 原来的结果重新算。</div>` +
                (list.length
                    ? list
                          .slice()
                          .reverse()
                          .map((ed) => `<div class="nim-row" style="justify-content:space-between"><span>${ed.category ? esc(ed.category) + ' · ' : ''}${esc(desc(ed))} <span class="nim-muted">（第 ${ed.layer + 1} 层之后）</span></span><button class="nim-btn sm ghost" data-wbt-undo="${ed.index}">撤销</button></div>`)
                          .join('')
                    : '<div class="nim-muted">没有</div>'),
        );
    }

    async function onWbtClick(ev) {
        const t = ev.target;
        const e = State.engine;
        if (t === $('nim-wbt') || t.closest('[data-wbt="close"]')) {
            hideWbt();
            return;
        }
        if (onCarryViewClick(t)) return;
        const busy = () => {
            const b = wbtBusy();
            if (b) toast(b, 'warning');
            return !!b;
        };
        const back = t.closest('[data-wbt-back]');
        if (back) {
            if (busy()) return;
            const v = wbtUi.hist[Number(back.dataset.wbtBack)];
            if (!confirm(`把这条改回第 ${v.layer + 1} 层之后的版本吗？之后各层写的内容不会合进来（要合进来用「用 AI 合并」）。`)) return;
            e.setEntryContent(wbtUi.cat, wbtUi.name, v.content);
            afterWbEdit(`世界书「${wbtUi.name}」回退到第 ${v.layer + 1} 层之后的版本`);
            openWbHistory(wbtUi.cat, wbtUi.name);
            return;
        }
        const ai = t.closest('[data-wbt-ai]');
        if (ai) {
            if (busy()) return;
            const v = wbtUi.hist[Number(ai.dataset.wbtAi)];
            State.stopped = false;
            ai.disabled = true;
            ai.textContent = 'AI 合并中…';
            try {
                wbtUi.draft = await e.aiMergeEntry(wbtUi.cat, wbtUi.name, v.layer);
                renderWbHistory();
                toast('合好了，看一下没问题就点保存', 'success');
            } catch (err) {
                ai.disabled = false;
                ai.textContent = '用 AI 合并（这个版本 + 之后的内容）';
                toast(`合并失败：${err.message}`, 'error');
            }
            return;
        }
        if (t.closest('[data-wbt-cancel]')) {
            wbtUi.draft = null;
            renderWbHistory();
            return;
        }
        if (t.closest('[data-wbt-save]')) {
            if (busy()) return;
            const text = $('nim-wbt-text').value;
            if (!text.trim()) return toast('内容是空的', 'warning');
            const cur = wbtUi.hist.length ? wbtUi.hist[wbtUi.hist.length - 1].content : '';
            const newName = $('nim-wbt-name').value.trim();
            const keys = $('nim-wbt-keys').value;
            const changed = e.editEntry(wbtUi.cat, wbtUi.name, {
                content: text !== cur || wbtUi.draft !== null ? text : undefined,
                newName: newName && newName !== wbtUi.name ? newName : undefined,
                newKeys: keys.trim() && C.splitKeys(keys).join('、') !== wbtUi.keys.join('、') ? keys : undefined,
            });
            if (!changed) return toast('没有改动', 'info');
            afterWbEdit(`世界书「${wbtUi.name}」已手动修改`);
            const nn = newName && newName !== wbtUi.name ? newName : wbtUi.name;
            if (shownEntry(wbtUi.cat, nn)) openWbHistory(wbtUi.cat, nn);
            else hideWbt();
            return;
        }
        const rollgo = t.closest('[data-wbt-rollgo]');
        if (rollgo) {
            if (busy()) return;
            wbtUi.rollReq = $('nim-wbt-req').value;
            State.stopped = false;
            rollgo.disabled = true;
            rollgo.textContent = '生成中…';
            try {
                wbtUi.rolls.push(await e.rerollEntry(wbtUi.cat, wbtUi.name, wbtUi.rollReq));
                renderWbRoll();
            } catch (err) {
                rollgo.disabled = false;
                rollgo.textContent = wbtUi.rolls.length ? '再来一次' : '开始生成';
                toast(`生成失败：${err.message}`, 'error');
            }
            return;
        }
        const rollpick = t.closest('[data-wbt-rollpick]');
        if (rollpick) {
            if (busy()) return;
            e.editEntry(wbtUi.cat, wbtUi.name, { content: wbtUi.rolls[Number(rollpick.dataset.wbtRollpick)] });
            afterWbEdit(`世界书「${wbtUi.name}」已换成重新生成的版本`);
            hideWbt();
            return;
        }
        if (t.closest('[data-wbt-cfgsave]') || t.closest('[data-wbt-cfgreset]')) {
            if (busy()) return;
            let cfg = {};
            if (t.closest('[data-wbt-cfgsave]')) {
                const lamp = $('nim-wbc-lamp').value;
                const num = (id) => ($(id).value.trim() === '' ? undefined : Number($(id).value));
                cfg = { constant: lamp === 'blue' ? true : lamp === 'green' ? false : undefined, position: num('nim-wbc-pos'), depth: num('nim-wbc-depth'), order: num('nim-wbc-order'), disable: $('nim-wbc-off').checked || undefined };
            }
            e.setEntryConfig(wbtUi.cat, wbtUi.name, cfg);
            afterWbEdit(`世界书「${wbtUi.name}」的单独设置已保存`);
            hideWbt();
            return;
        }
        if (t.closest('[data-wbt-pickgo]')) {
            if (busy()) return;
            const picked = [...$('nim-wbt-body').querySelectorAll('[data-wbt-pk]')].filter((c) => c.checked).map((c) => c.dataset.wbtPk.split(':').map(Number));
            const cats = [...new Set(picked.map(([ci]) => ci))];
            if (picked.length < 2) return toast('至少勾两条', 'warning');
            if (cats.length > 1) return toast('只能合并同一个分类里的', 'warning');
            const [cat, names] = wbtUi.pick[cats[0]];
            const list = picked.map(([, k]) => names[k]);
            const main = $('nim-wbt-main').value.trim();
            if (main && !list.includes(main)) return toast('保留的名字要是勾上的其中一条', 'warning');
            State.stopped = false;
            t.disabled = true;
            t.textContent = '合并中…';
            try {
                await e.mergeEntries(cat, list, main || list[0]);
                hideWbt();
                afterWbEdit(`手动合并了 ${list.length} 条：${list.join(' + ')}`);
            } catch (err) {
                t.disabled = false;
                t.textContent = '合并勾上的';
                toast(`合并失败：${err.message}`, 'error');
            }
            return;
        }
        if (t.closest('[data-wbt-kwgo]')) {
            if (busy()) return;
            const cats = [...$('nim-wbt-body').querySelectorAll('[data-wbt-kwcat]')].filter((c) => c.checked).map((c) => c.dataset.wbtKwcat);
            if (!cats.length) return toast('没选分类', 'warning');
            State.stopped = false;
            t.disabled = true;
            t.textContent = 'AI 精简中…';
            try {
                wbtUi.kw = await e.simplifyKeywords(cats);
                renderWbKwResult();
            } catch (err) {
                t.disabled = false;
                t.textContent = '让 AI 精简';
                toast(`精简失败：${err.message}`, 'error');
            }
            return;
        }
        if (t.closest('[data-wbt-kwapply]')) {
            if (busy()) return;
            const items = [...$('nim-wbt-body').querySelectorAll('[data-wbt-kwi]')].filter((c) => c.checked).map((c) => wbtUi.kw[Number(c.dataset.wbtKwi)]);
            const n = e.applyKeywordSimplify(items);
            hideWbt();
            if (n) afterWbEdit(`精简了 ${n} 条的关键词`);
            return;
        }
        if (t.closest('[data-wbt-consall]') || t.closest('[data-wbt-consnone]') || t.closest('[data-wbt-conslong]')) {
            const mode = t.closest('[data-wbt-consall]') ? 'all' : t.closest('[data-wbt-consnone]') ? 'none' : 'long';
            $('nim-wbt-body').querySelectorAll('[data-wbt-ck]').forEach((c) => (c.checked = mode === 'all' || (mode === 'long' && Number(c.dataset.len) >= 1500)));
            $('nim-wbt-body').querySelectorAll('details.nim-fold').forEach((d) => d.querySelector('[data-wbt-ck]') && (d.open = true));
            return;
        }
        if (t.closest('[data-wbt-constplreset]')) {
            $('nim-wbt-constpl').value = C.DEFAULT_CONSOLIDATE_PROMPT;
            return;
        }
        if (t.closest('[data-wbt-consgo]')) {
            if (busy()) return;
            const picked = [...$('nim-wbt-body').querySelectorAll('[data-wbt-ck]')].filter((c) => c.checked).map((c) => c.dataset.wbtCk.split(':').map(Number));
            if (!picked.length) return toast('没勾选条目', 'warning');
            const tpl = $('nim-wbt-constpl').value.trim();
            State.settings.wbConsolidatePrompt = tpl === C.DEFAULT_CONSOLIDATE_PROMPT.trim() ? '' : tpl;
            saveSettings();
            if (picked.length > 5 && !confirm(`要整理 ${picked.length} 条，每条发一次请求，确定吗？`)) return;
            State.stopped = false;
            t.disabled = true;
            const res = [];
            for (let k = 0; k < picked.length; k++) {
                if (State.stopped) break;
                const [ci, ii] = picked[k];
                const [cat, list] = wbtUi.cons[ci];
                const name = list[ii].name;
                t.textContent = `整理中 ${k + 1} / ${picked.length}…`;
                try {
                    const r = await e.consolidateEntry(cat, name, tpl);
                    res.push({ category: cat, name, ...r });
                } catch (err) {
                    if (String(err.message) === 'ABORTED') break;
                    res.push({ category: cat, name, before: '', after: '', error: err.message });
                }
            }
            wbtUi.consRes = res;
            if (!res.length) {
                t.disabled = false;
                t.textContent = '开始整理勾上的';
                return toast('已停止', 'info');
            }
            renderWbConsResult();
            return;
        }
        if (t.closest('[data-wbt-consapply]')) {
            if (busy()) return;
            const items = [...$('nim-wbt-body').querySelectorAll('[data-wbt-cri]')].filter((c) => c.checked).map((c) => wbtUi.consRes[Number(c.dataset.wbtCri)]);
            const n = e.applyConsolidated(items.map((x) => ({ category: x.category, name: x.name, content: x.after })));
            hideWbt();
            if (n) afterWbEdit(`整理了 ${n} 条世界书`);
            return;
        }
        if (t.closest('[data-wbt-cleanscan]')) {
            wbtUi.tags = $('nim-wbt-tags').value;
            const list = e.cleanEntryTags(wbtUi.tags, false);
            $('nim-wbt-cleanout').innerHTML = list.length
                ? `<div class="nim-muted">${list.length} 条里有：</div>${list.map((x) => `<div>${esc(x.category)} / ${esc(x.name)} <span class="nim-muted">删 ${fmtNum(x.removedChars)} 字</span></div>`).join('')}<div class="nim-row"><button class="nim-btn primary sm" data-wbt-cleango="1">全部清理</button></div>`
                : '<div class="nim-muted">没有条目里有这些标签</div>';
            return;
        }
        if (t.closest('[data-wbt-cleango]')) {
            if (busy()) return;
            const n = e.cleanEntryTags(wbtUi.tags, true).length;
            hideWbt();
            if (n) afterWbEdit(`清理了 ${n} 条里的标签`);
            return;
        }
        const defedit = t.closest('[data-wbt-defedit]');
        if (defedit || t.closest('[data-wbt-defadd]')) {
            wbtUi.defEdit = defedit ? Number(defedit.dataset.wbtDefedit) : (State.settings.wbDefaultEntries || []).length;
            return renderWbDefs();
        }
        if (t.closest('[data-wbt-defcancel]')) {
            wbtUi.defEdit = null;
            return renderWbDefs();
        }
        if (t.closest('[data-wbt-defsave]')) {
            const name = $('nim-wbd-name').value.trim();
            const content = $('nim-wbd-content').value.trim();
            if (!name || !content) return toast('条目名和内容都要写', 'warning');
            const list = (State.settings.wbDefaultEntries || []).slice();
            list[wbtUi.defEdit] = {
                category: $('nim-wbd-cat').value.trim() || '默认',
                name,
                keys: C.splitKeys($('nim-wbd-keys').value),
                content,
                constant: $('nim-wbd-const').checked,
                position: Number($('nim-wbd-pos').value),
                depth: Number($('nim-wbd-depth').value) || 0,
                order: Number($('nim-wbd-order').value) || 0,
            };
            State.settings.wbDefaultEntries = list;
            saveSettings();
            wbtUi.defEdit = null;
            renderWbDefs();
            if ($('nim-view-wb')?.open) renderViewWorldbook();
            return toast('默认条目已保存', 'success');
        }
        const defdel = t.closest('[data-wbt-defdel]');
        if (defdel) {
            const list = (State.settings.wbDefaultEntries || []).slice();
            const x = list[Number(defdel.dataset.wbtDefdel)];
            if (!x || !confirm(`删掉默认条目「${x.name}」吗？`)) return;
            list.splice(Number(defdel.dataset.wbtDefdel), 1);
            State.settings.wbDefaultEntries = list;
            saveSettings();
            wbtUi.defEdit = null;
            renderWbDefs();
            if ($('nim-view-wb')?.open) renderViewWorldbook();
            return;
        }
        if (t.closest('[data-wbt-merge]')) {
            if (busy()) return;
            const picked = [...$('nim-wbt-body').querySelectorAll('[data-wbt-g]')].filter((c) => c.checked).map((c) => wbtUi.groups[Number(c.dataset.wbtG)]);
            if (!picked.length) return toast('没勾选', 'warning');
            State.stopped = false;
            t.disabled = true;
            t.textContent = '合并中…';
            let n = 0;
            for (const g of picked) {
                try {
                    await e.mergeDuplicateGroup(g);
                    n++;
                } catch (err) {
                    toast(`${g.display.join(' + ')} 合并失败：${err.message}`, 'error');
                }
            }
            hideWbt();
            if (n) afterWbEdit(`同一角色合并了 ${n} 组`);
            return;
        }
        const undo = t.closest('[data-wbt-undo]');
        if (undo) {
            if (busy()) return;
            e.removeWbEdit(Number(undo.dataset.wbtUndo));
            afterWbEdit('已撤销一条世界书手动修改');
            renderWbEdits();
        }
    }

    function onViewWbClick(ev) {
        const t = ev.target;
        const b = wbtBusy();
        const hist = t.closest('[data-wbt-hist]');
        if (hist) {
            if (b) return toast(b, 'warning');
            openWbHistory(hist.dataset.cat, hist.dataset.name);
        } else if (t.closest('[data-wbt-dup]')) {
            if (b) return toast(b, 'warning');
            startDupCheck();
        } else if (t.closest('[data-wbt-edits]')) {
            if (b) return toast(b, 'warning');
            renderWbEdits();
        } else if (t.closest('[data-wbt-defs]')) {
            wbtUi.defEdit = null;
            renderWbDefs();
        } else if (b && t.closest('[data-wbt-roll],[data-wbt-cfg],[data-wbt-del],[data-wbt-pick],[data-wbt-kw],[data-wbt-clean],[data-wbt-cons]')) {
            toast(b, 'warning');
        } else if (t.closest('[data-wbt-roll]')) {
            const x = t.closest('[data-wbt-roll]');
            openWbRoll(x.dataset.cat, x.dataset.name);
        } else if (t.closest('[data-wbt-cfg]')) {
            const x = t.closest('[data-wbt-cfg]');
            openWbCfg(x.dataset.cat, x.dataset.name);
        } else if (t.closest('[data-wbt-del]')) {
            const x = t.closest('[data-wbt-del]');
            if (!confirm(`删掉世界书「${x.dataset.name}」吗？可以在「手动修改记录」里撤销。之后的层如果又写到它，会重新出现。`)) return;
            try {
                State.engine.deleteEntry(x.dataset.cat, x.dataset.name);
                afterWbEdit(`删除了世界书「${x.dataset.name}」`);
            } catch (err) {
                toast(err.message, 'error');
            }
        } else if (t.closest('[data-wbt-pick]')) openWbPick();
        else if (t.closest('[data-wbt-kw]')) openWbKw();
        else if (t.closest('[data-wbt-cons]')) openWbCons();
        else if (t.closest('[data-wbt-clean]')) openWbClean();
    }

    /** 导出页：最新表格（处理完的最后一层之后的状态）。这里只列表名和行数，内容在单独的表格窗口里看：
     *  长单元格一次全铺开，几十层后就有几千个大格子，手机上打开会卡住 */
    function renderViewTables() {
        const box = $('nim-view-tb-body');
        if (!box) return;
        const e = State.engine;
        let tables = [];
        try {
            tables = e ? e.exportTables() : [];
        } catch (err) {
            box.innerHTML = `<div class="nim-alert warn">${esc(err.message || String(err))}</div>`;
            return;
        }
        const badge = $('nim-view-tb-badge');
        if (badge) badge.textContent = tables.length ? `（${tables.length} 张）` : '';
        if (!tables.length) {
            box.innerHTML = '<div class="nim-muted">没有启用表格，或者还没有处理完的层</div>';
            return;
        }
        box.innerHTML = `<div class="nim-row" style="flex-wrap:wrap">${tables
            .map((t, i) => `<button class="nim-chip" data-tbv-open="${i}">${esc(t.name)} <span class="nim-chip-n">${Math.max(0, (t.data || []).length - 1)}</span></button>`)
            .join('')}</div><div class="nim-muted">点表名打开表格窗口：长内容先折叠，点一行才展开，能搜索。</div>`;
    }

    // ---- 表格窗口：一次只显示一张表、一页行，长单元格先截短，点了才展开 ----
    const TBV_PAGE = 30;
    const TBV_CUT = 60;
    const tbvUi = { tables: [], cur: 0, q: '', shown: TBV_PAGE, open: new Set(), all: false, mode: 'card' };

    function openTableView(idx = 0) {
        if (!$('nim-tbv')) return;
        try {
            tbvUi.tables = State.engine ? State.engine.exportTables() : [];
        } catch (err) {
            return toast(err.message || String(err), 'error');
        }
        if (!tbvUi.tables.length) return toast('没有启用表格，或者还没有处理完的层', 'warning');
        tbvUi.cur = Math.min(Math.max(0, Number(idx) || 0), tbvUi.tables.length - 1);
        tbvUi.shown = TBV_PAGE;
        tbvUi.open = new Set();
        // 每次打开都从头看：上次搜的词不留着（窗口重新打开后搜索框是空的，留着词会莫名其妙少行）
        tbvUi.q = '';
        if ($('nim-tbv-q')) $('nim-tbv-q').value = '';
        $('nim-tbv').hidden = false;
        renderTableView();
        $('nim-tbv-rows').scrollTop = 0;
    }

    function hideTableView() {
        const el = $('nim-tbv');
        if (el) el.hidden = true;
        tbvUi.tables = []; // 别一直占着内存
    }

    /** 截短到 n 字：只截文字，不让几千字的格子进页面 */
    function tbvCut(v, n = TBV_CUT) {
        const s = String(v ?? '');
        return s.length > n ? `${esc(s.slice(0, n))}<span class="nim-muted">…（${fmtNum(s.length)} 字）</span>` : esc(s);
    }

    function tbvRows() {
        const t = tbvUi.tables[tbvUi.cur];
        const [, ...rows] = (t && t.data) || [];
        const q = tbvUi.q.trim();
        const list = rows.map((r, k) => ({ r, k }));
        return q ? list.filter(({ r }) => r.some((c) => String(c ?? '').includes(q))) : list;
    }

    function renderTableView() {
        const t = tbvUi.tables[tbvUi.cur];
        if (!t || !$('nim-tbv')) return;
        $('nim-tbv-tabs').innerHTML = tbvUi.tables
            .map((x, i) => `<button class="nim-chip ${i === tbvUi.cur ? 'on' : ''}" data-tbv-tab="${i}">${esc(x.name)} <span class="nim-chip-n">${Math.max(0, (x.data || []).length - 1)}</span></button>`)
            .join('');
        $('nim-tbv-mode').textContent = tbvUi.mode === 'card' ? '表格样式' : '卡片样式';
        $('nim-tbv-all').textContent = tbvUi.all ? '长内容折叠' : '全部展开';
        // 表多的时候表名排成一行能左右滑：选中的那张滑到看得见的地方
        $('nim-tbv-tabs').querySelector('.nim-chip.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        renderTableViewRows();
    }

    function renderTableViewRows() {
        const box = $('nim-tbv-rows');
        const t = tbvUi.tables[tbvUi.cur];
        if (!box || !t) return;
        const cols = (t.data && t.data[0]) || [];
        const list = tbvRows();
        const page = list.slice(0, tbvUi.shown);
        const q = tbvUi.q.trim();
        const head = `<div class="nim-muted">${q ? `搜到 ${list.length} 行 / 共 ${(t.data || []).length - 1} 行` : `共 ${list.length} 行`}${list.length > page.length ? `，先显示前 ${page.length} 行` : ''}。点一行展开全部内容，再点收起。</div>`;
        let body;
        if (!list.length) body = `<div class="nim-muted">${q ? '没有搜到' : '空表'}</div>`;
        else if (tbvUi.mode === 'grid') body = `<div class="nim-tb-scroll"><table class="nim-bd nim-tb-view nim-tbv-grid"><tr><th class="nim-num">#</th>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>${page.map(({ r, k }) => tbvRowHtml(r, k, cols)).join('')}</table></div>`;
        else body = page.map(({ r, k }) => tbvRowHtml(r, k, cols)).join('');
        const more = list.length > page.length ? `<div class="nim-row"><button class="nim-btn sm" data-tbv-more="1">再显示 ${Math.min(TBV_PAGE, list.length - page.length)} 行（还有 ${list.length - page.length} 行）</button><button class="nim-btn sm ghost" data-tbv-more="all">显示全部</button></div>` : '';
        box.innerHTML = head + body + more;
    }

    /** 一行：卡片（每格一行，超长的截短）或表格的一行；展开时才放全文 */
    function tbvRowHtml(r, k, cols) {
        const open = tbvUi.all || tbvUi.open.has(k);
        if (tbvUi.mode === 'grid') return `<tr data-tbv-row="${k}" class="${open ? 'is-open' : ''}"><td class="nim-num">${k}</td>${cols.map((_, j) => `<td>${open ? esc(r[j] ?? '') : tbvCut(r[j], 30)}</td>`).join('')}</tr>`;
        const cells = cols
            .map((c, j) => {
                if (j === 0) return '';
                const v = String(r[j] ?? '');
                if (open) return `<div class="nim-tbv-cell"><span class="nim-tbv-k">${esc(c)}</span>${esc(v)}</div>`;
                const n = v.length > 30 ? `<span class="nim-tbv-n">${fmtNum(v.length)} 字</span>` : '';
                return `<div class="nim-tbv-cell"><span class="nim-tbv-k">${esc(c)}</span><span class="nim-tbv-v">${esc(v.slice(0, 120))}${v.length > 120 ? '…' : ''}</span>${n}</div>`;
            })
            .join('');
        return `<div class="nim-tbv-card ${open ? 'is-open' : ''}" data-tbv-row="${k}"><div class="nim-tbv-title"><span class="nim-muted nim-tbv-i">#${k}</span><span class="nim-tbv-v">${open ? esc(r[0] ?? '') : tbvCut(r[0], 40)}</span><span class="nim-tbv-chev">${open ? '收起' : '展开'}</span></div>${cells}</div>`;
    }

    function onTableViewClick(ev) {
        const t = ev.target;
        if (t === $('nim-tbv') || t.closest('[data-tbv="close"]')) return hideTableView();
        const tab = t.closest('[data-tbv-tab]');
        if (tab) {
            tbvUi.cur = Number(tab.dataset.tbvTab);
            tbvUi.shown = TBV_PAGE;
            tbvUi.open = new Set();
            renderTableView();
            $('nim-tbv-rows').scrollTop = 0;
            return;
        }
        if (t.closest('#nim-tbv-mode')) {
            tbvUi.mode = tbvUi.mode === 'card' ? 'grid' : 'card';
            return renderTableView();
        }
        if (t.closest('#nim-tbv-all')) {
            tbvUi.all = !tbvUi.all;
            tbvUi.open = new Set();
            return renderTableView();
        }
        const more = t.closest('[data-tbv-more]');
        if (more) {
            tbvUi.shown = more.dataset.tbvMore === 'all' ? Infinity : tbvUi.shown + TBV_PAGE;
            return renderTableViewRows();
        }
        const row = t.closest('[data-tbv-row]');
        if (row && !tbvUi.all) {
            // 选中文字复制时别把行收起来
            if (String(window.getSelection?.() || '').length) return;
            const k = Number(row.dataset.tbvRow);
            if (tbvUi.open.has(k)) tbvUi.open.delete(k);
            else tbvUi.open.add(k);
            // 只换这一行，别的行不动，滚动位置也不跳
            const t = tbvUi.tables[tbvUi.cur];
            const r = t && t.data[k + 1];
            if (!r) return renderTableViewRows();
            const tmp = document.createElement(tbvUi.mode === 'grid' ? 'tbody' : 'div');
            tmp.innerHTML = tbvRowHtml(r, k, t.data[0] || []);
            row.replaceWith(tmp.firstElementChild);
        }
    }

    function readMetaInputs() {
        if (!$('nim-card-name')) return;
        State.meta.cardName = $('nim-card-name').value.trim() || baseName();
        State.meta.worldName = $('nim-world-name').value.trim() || State.meta.cardName;
        State.meta.description = $('nim-card-desc').value;
    }

    function setRes(id, ok, text) {
        const el = $(id);
        if (!el) return;
        el.textContent = text;
        el.closest('.nim-res')?.classList.toggle('ok', !!ok);
    }

    function renderInfo() {
        const e = State.engine;
        const st = e ? e.stats : null;
        const head = $('nim-info');
        if (head) head.textContent = State.fileName ? `${fmtNum(State.text.length)} 字${e ? ` · ${e.layers.length} 层` : ''}` : '把小说一层层导入成角色卡、世界书和聊天';
        // 标题写这本书的名字（设置页的标题是「设置」或某一组的名字，不动它）
        if ($('nim-head-title') && State.tab !== 'settings') $('nim-head-title').textContent = headTitle();
        const drop = $('nim-drop-text');
        if (drop) drop.textContent = !State.fileName ? '点这里选择小说，或把文件拖进来' : e && e.results.some((r) => r && r.status === 'done') ? '再加一本小说（这本不受影响）' : '换一本小说';
        const upd = $('nim-file-update');
        if (upd) upd.hidden = !(e && e.layers.length && e.results.some((r) => r && r.status === 'done'));
        const chips = $('nim-file-stats');
        if (chips) {
            const c = [];
            if (State.fileName) c.push(['字数', fmtNum(State.text.length)]);
            if (e) c.push(['层数', e.layers.length]);
            if (st && st.chapterUnit) c.push(['标题', `第X${st.chapterUnit}`]);
            if (st) c.push(['翻译', st.translate ? '整本翻译' : State.compareText ? '对照原文校对' : '不需要']);
            if (State.images.length) c.push(['插图', `${State.images.length} 张`]);
            if (st && st.cleanedLines + st.repeatedLines + st.inlineAds) c.push(['清掉广告 ›', `${st.cleanedLines + st.repeatedLines + st.inlineAds} 处`, 'link']);
            if (st && st.emptyChapters.length) c.push(['空章 ›', `${st.emptyChapters.length} 章`, 'warn link toc']);
            chips.innerHTML = c
                .map(([k, v, cls]) => {
                    const tag = (cls || '').includes('link') ? 'button' : 'div';
                    const act = (cls || '').includes('toc') ? 'data-find-open="toc" title="看是哪几章"' : 'data-cleanlog title="查看清掉的内容"';
                    return `<${tag} class="nim-stat ${cls || ''}" ${tag === 'button' ? act : ''}><div class="nim-stat-v">${esc(v)}</div><div class="nim-stat-k">${esc(k)}</div></${tag}>`;
                })
                .join('');
        }
        renderFileExtras();
        renderHome();
        const apiOk = !!(State.settings.apiEndpoint && State.settings.apiModel);
        setRes('nim-res-api', apiOk, apiOk ? State.settings.apiModel : '还没填接口地址和模型');
        const tpl = State.tableTemplate;
        const tplText = tpl ? `${tpl.tables.length} 张表${State.settings.tableMessageTemplate ? ' · 有消息模板' : ''}` : '还没导入';
        setRes('nim-res-tpl', tpl, tplText);
        if ($('nim-tpl-state2')) $('nim-tpl-state2').textContent = `表格模板：${tplText}`;
        const wbN = State.seedWorldbook ? Object.values(State.seedWorldbook).reduce((a, x) => a + Object.keys(x).length, 0) : 0;
        setRes('nim-res-wb', wbN, wbN ? `${wbN} 条` : '可选，从头建');
        try {
            const ac = aliasCounts();
            setRes('nim-res-alias', ac.on, ac.on ? `${ac.on} 个会换成 ${ac.target}${ac.off ? `，${ac.off} 个不换` : ''}` : 'AI 处理时会自己认，认出来的在这里看、删');
        } catch (err) {
            /* 算不出来就不显示 */
        }
        const gNow = e ? (e.finalState().glossary || []).length : 0;
        const gSeed = (State.seedGlossary || []).length;
        const facts = currentLedgerRows();
        setRes('nim-res-ledger', facts.length, facts.length ? `${facts.length} 条${State.ledgerManual.length ? `，手动 ${State.ledgerManual.length} 条` : ''}` : '剧情改写后自动记录，也可以手动加');
        const ci = State.compareText && e ? e.compareInfo() : null;
        setRes(
            'nim-res-cmp',
            !!State.compareText,
            !State.compareText
                ? '小说是外文的中文译文时，导入外文原文，每层对照原文改误译、漏译和（）里拿不准的句子'
                : ci
                  ? `${State.compareName}：对上 ${ci.pairs.length} 章${ci.onlyTarget.length ? `，${ci.onlyTarget.length} 章没有原文` : ''}${ci.pairs.some((x) => x.odd) ? `，${ci.pairs.filter((x) => x.odd).length} 章字数可疑` : ''}`
                  : `${State.compareName}，${State.compareText.length} 字`,
        );
        setRes('nim-res-gloss', gSeed || gNow, gNow || gSeed ? `${gSeed} 条初始${gNow > gSeed ? `，已积累到 ${gNow} 条` : ''}` : st && st.translate ? '会边翻译边积累' : '翻译外文小说时用');
    }

    /** 小说页：空章提醒和「下一步做什么」 */
    function renderFileExtras() {
        const e = State.engine;
        const st = e ? e.stats : null;
        const drop = $('nim-drop');
        if (drop) drop.classList.toggle('has-file', !!State.fileName);
        const iss = $('nim-file-issues');
        if (iss) {
            const n = st ? st.emptyChapters.length : 0;
            iss.innerHTML = n ? `<button class="nim-issue" data-find-open="toc"><span>⚠️</span><span><b>${n} 章没有正文</b><br><span class="nim-muted">原文可能被盗版站替换了，点这里看是哪几章、在哪里</span></span><span class="nim-chev r"></span></button>` : '';
        }
        const g = $('nim-guide');
        if (!g) return;
        const s = State.settings;
        const layers = e ? e.layers.length : 0;
        const done = e ? e.results.filter((r) => r && r.status === 'done').length : 0;
        const scanned = layers ? e.layers.filter((l) => PM.layerPlan(State.plan, l.index).scan).length : 0;
        const planned = layers ? e.layers.filter((l) => PM.hasRewritePlan(PM.layerPlan(State.plan, l.index))).length : 0;
        const apiOk = !!(s.apiEndpoint && s.apiModel);
        const steps = [
            [!!State.fileName, '选小说', State.fileName ? `${fmtNum(State.text.length)} 字，分成 ${layers} 层` : '点上面选 TXT 或 EPUB', ''],
            [apiOk, '填 API', apiOk ? s.apiModel : '还没填接口地址和模型', 'data-goto="nim-sec-api"'],
            [planned > 0, '剧情地图（可选）', scanned ? `已扫描 ${scanned}/${layers} 层，${planned} 层有改写安排` : '先摸清每层剧情，标出要改的地方', 'data-tab-go="map"'],
            [layers > 0 && done === layers, '开始处理', done ? `已处理 ${done}/${layers} 层` : '点底部「开始」，在「处理」页看每层结果', 'data-tab-go="run"'],
            [false, '导入酒馆', '生成角色卡、世界书和聊天', 'data-tab-go="export"'],
        ];
        g.innerHTML =
            '<div class="nim-sub nim-sec-title">步骤</div>' +
            steps
                .map(([ok, t, d, act], k) => `<${act ? 'button' : 'div'} class="nim-step ${ok ? 'ok' : ''}" ${act}><span class="nim-step-no">${ok ? '✓' : k + 1}</span><span class="nim-step-main"><b>${t}</b><span class="nim-muted">${esc(d)}</span></span>${act ? '<span class="nim-chev r"></span>' : ''}</${act ? 'button' : 'div'}>`)
                .join('');
    }

    /** 有没有要用户看一眼的地方：失败、JSON 坏了、补丁没对上 */
    function layerWarn(r) {
        return !!(r && (r.status === 'failed' || (r.status === 'done' && r.patchStats && r.patchStats.failed && r.patchStats.failed.length) || jsonBroken(r).length));
    }

    /** 总览页：现在到哪了、下一步点哪、有什么要看一下 */
    function renderHome() {
        const hero = $('nim-hero');
        const inbox = $('nim-inbox');
        if (!hero || !inbox) return;
        const e = State.engine;
        const s = State.settings;
        const total = e ? e.layers.length : 0;
        const head = $('nim-res-head');
        if (head) head.textContent = State.fileName ? '这本书用的东西' : '可以先准备的东西（可选）';
        hero.hidden = !total;
        if (!total) {
            hero.innerHTML = '';
            inbox.innerHTML = '';
            return;
        }
        const done = e.results.filter((r) => r && r.status === 'done').length;
        const pct = Math.round((done / total) * 100);
        const running = !!e.running;
        const apiOk = !!(s.apiEndpoint && s.apiModel);
        const allDone = e.reviewing === null && done === total;
        const next = e.results.findIndex((r) => !r || r.status !== 'done');
        const eta = done < total ? e.estimateRemaining() : 0;
        let status;
        let acts;
        const btn = (act, text, cls = '') => `<button class="nim-btn ${cls}" data-hero="${act}">${text}</button>`;
        if (running) {
            status = `正在处理第 ${Math.max(0, next) + 1} 层`;
            acts = btn('run', '去看处理', 'primary') + btn('pause', '这层后暂停') + btn('stop', '停止', 'danger-ghost');
        } else if (e.reviewing !== null) {
            status = `停在第 ${e.reviewing + 1} 层，等你审阅`;
            acts = btn('review', `去审阅第 ${e.reviewing + 1} 层`, 'primary') + btn('start', '不看了，继续');
        } else if (allDone) {
            status = '全部处理完了';
            acts = btn('export', '去导入酒馆', 'primary') + btn('run', '回看每一层');
        } else if (!apiOk) {
            status = '还没填 API，填好就能开始';
            acts = btn('api', '去填 API', 'primary') + btn('map', '先看剧情地图');
        } else if (done) {
            status = `停在第 ${next + 1} 层`;
            acts = btn('start', '继续处理', 'primary') + btn('run', '看已处理的层');
        } else {
            status = '分好层了，可以开始';
            acts = btn('start', '开始处理', 'primary') + btn('map', '先扫剧情地图（可选）');
        }
        const tk = e.stats.inputTokens || e.stats.outputTokens ? `${e.stats.estimated ? '估算 ' : ''}输入 ${fmtNum(e.stats.inputTokens)} · 输出 ${fmtNum(e.stats.outputTokens)} tokens` : '';
        const live = $('nim-status') ? $('nim-status').textContent : '';
        hero.innerHTML = `<div class="nim-hero-top">
            <div class="nim-ring" style="--p:${pct}" role="img" aria-label="已处理 ${pct}%"><span>${pct}<small>%</small></span></div>
            <div class="nim-hero-main"><div class="nim-hero-status">${esc(status)}</div><div class="nim-hero-sub">${done} / ${total} 层${eta ? ` · 约剩 ${fmtDuration(eta)}` : ''}</div>${tk ? `<div class="nim-hero-sub">${tk}</div>` : ''}<div class="nim-hero-sub nim-live">${esc(live)}</div></div>
          </div><div class="nim-hero-acts">${acts}</div>`;

        // 需要你看一下：以前靠一闪而过的提示，现在留在这里
        const items = [];
        const row = (attr, title, sub, cls = '') => `<button class="nim-inbox-item ${cls}" ${attr}><span class="nim-inbox-dot"></span><span class="nim-inbox-main"><b>${esc(title)}</b>${sub ? `<span class="nim-muted">${esc(sub)}</span>` : ''}</span><span class="nim-chev r"></span></button>`;
        const pick = (list) => (list.length === 1 ? `data-jump-layer="${list[0]}"` : 'data-inbox="warn"');
        const where = (list) => (list.length === 1 ? `第 ${list[0] + 1} 层` : `第 ${list.slice(0, 4).map((x) => x + 1).join('、')}${list.length > 4 ? ' 等' : ''} 层`);
        if (e.reviewing !== null && !running) items.push(row('data-hero="review"', `第 ${e.reviewing + 1} 层等你审阅`, '看完点「可以，继续下一层」，或者写意见让 AI 改', 'warn'));
        const failed = [];
        const broken = [];
        const patch = [];
        e.results.forEach((r, k) => {
            if (!r) return;
            if (r.status === 'failed') failed.push(k);
            else if (jsonBroken(r).length) broken.push(k);
            else if (r.status === 'done' && r.patchStats && r.patchStats.failed && r.patchStats.failed.length) patch.push(k);
        });
        if (failed.length) items.push(row(pick(failed), `${failed.length} 层处理失败`, `${where(failed)}，点进去重 roll 或看原因`, 'bad'));
        if (broken.length) items.push(row(pick(broken), `${broken.length} 层的世界书或表格没更新`, `${where(broken)}的 JSON 格式坏了，点进去只重新输出那部分`, 'warn'));
        if (patch.length) items.push(row(pick(patch), `${patch.length} 层有补充的句子没放进去`, `${where(patch)}，点进去看是哪几句`));
        if (!apiOk && done) items.push(row('data-goto="nim-sec-api"', '还没填 API 地址和模型', '填好才能继续处理', 'warn'));
        if (s.tablesEnabled && !State.tableTemplate) items.push(row('data-goto="nim-res-tpl"', '还没导入记忆表格模板', '不导入的话这次不填表格'));
        const empty = e.stats && e.stats.emptyChapters ? e.stats.emptyChapters.length : 0;
        if (empty) items.push(row('data-find-open="toc"', `${empty} 章没有正文`, '原文可能被盗版站替换了，点这里看是哪几章', 'warn'));
        inbox.innerHTML = items.length ? `<div class="nim-sub nim-sec-title">需要你看一下</div><div class="nim-inbox-list">${items.join('')}</div>` : '';
    }

    function onHomeClick(ev) {
        const e = State.engine;
        const jl = ev.target.closest('[data-jump-layer]');
        if (jl && e) {
            State.selected = Number(jl.dataset.jumpLayer);
            switchTab('run');
            openDetail(true);
            return renderAll();
        }
        const ib = ev.target.closest('[data-inbox]');
        if (ib) {
            State.layerFilter = ib.dataset.inbox;
            switchTab('run');
            openDetail(false);
            return renderAll();
        }
        const h = ev.target.closest('[data-hero]');
        if (!h) return;
        const act = h.dataset.hero;
        if (act === 'review' && e && e.reviewing !== null) {
            State.selected = e.reviewing;
            switchTab('run');
            openDetail(true);
            renderAll();
        } else if (act === 'start') $('nim-start').click();
        else if (act === 'pause') $('nim-pause').click();
        else if (act === 'stop') $('nim-stop').click();
        else if (act === 'api') goToEl($('nim-sec-api'), 'settings');
        else switchTab(act);
    }

    function renderButtons() {
        if (!$('nim-start')) return; // 窗口关了，或者屏幕上是别的书
        const e = State.engine;
        const editing = !!(e && e.editing && e.editing.size);
        const running = !!(e && e.running) || editing || State.queued;
        const allDone = !!(e && e.layers.length && e.reviewing === null && e.results.every((r) => r && r.status === 'done'));
        $('nim-start').disabled = running || allDone;
        $('nim-start').textContent = State.queued ? '排队中…' : editing && !e.running ? '等改完…' : running ? '处理中…' : allDone ? '已完成' : e && e.results.some((r) => r && r.status === 'done') ? '继续' : '开始';
        if (!running && !State.importing) setStatus('');
        $('nim-pause').disabled = !(e && e.running);
        $('nim-stop').disabled = !running;
        $('nim-modal').classList.toggle('is-running', running);
        const badge = $('nim-run-badge');
        if (badge) badge.hidden = !(e && e.reviewing !== null);
    }

    /** 处理、扫描过程中顺带刷新剧情地图：正在地图里打字就等焦点离开再画 */
    function renderMapSoft() {
        const box = $('nim-map');
        if (!box) return renderMap();
        if (deferWhileTyping(box, renderMapSoft)) return;
        const keep = snapshotUi(box, '');
        renderMap();
        restoreUi(box, keep, '');
    }

    function renderAll() {
        if (!$('nim-modal')) return; // 窗口关了，后台还在跑
        if (State.tab === 'map') renderMapSoft();
        renderInfo();
        renderProgress();
        renderLayers();
        renderDetail();
        renderExportDir();
        renderButtons();
        renderExportSum();
        if (State.tab === 'settings') renderSetHub();
    }

    // ============================================
    // 弹窗
    // ============================================

    function card(id, title, desc, inner, open = false) {
        return `<details class="nim-card" ${open ? 'open' : ''} id="nim-sec-${id}">
          <summary><div class="nim-card-head"><div class="nim-card-title">${title}</div>${desc ? `<div class="nim-card-desc" data-sum="${id}">${desc}</div>` : ''}</div><span class="nim-chg-badge" data-chg="${id}" hidden></span><span class="nim-chev"></span></summary>
          <div class="nim-card-body">${inner}</div></details>`;
    }

    function res(id, icon, title, inner) {
        return `<div class="nim-res">${icon ? `<div class="nim-res-icon">${icon}</div>` : ''}<div class="nim-res-main"><div class="nim-res-title">${title}</div><div class="nim-res-state" id="${id}"></div></div><div class="nim-res-actions">${inner}</div></div>`;
    }

    const ICONS = {
        home: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11.5 12 5l8 6.5"/><path d="M6.5 10v8.5h11V10"/></svg>',
        gear: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4 18 18M6 18l1.6-1.6M16.4 7.6 18 6"/></svg>',
        back: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m14.5 5-7 7 7 7"/></svg>',
        file: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H11v16H5.5A1.5 1.5 0 0 1 4 18.5z"/><path d="M20 5.5A1.5 1.5 0 0 0 18.5 4H13v16h5.5a1.5 1.5 0 0 0 1.5-1.5z"/></svg>',
        map: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2z"/><path d="M9 4v14M15 6v14"/></svg>',
        settings: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
        run: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6h14M5 12h14M5 18h9"/></svg>',
        export: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M5 14v4.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V14"/></svg>',
    };

    function buildHtml() {
        const f = fieldsHtml;
        const resetAll = (g) => `<div class="nim-row nim-reset-all"><button type="button" class="nim-btn ghost sm" data-reset-group="${g}">这一页全部恢复默认</button></div>`;
        const tabs = [
            ['file', '1', ICONS.home, '总览'],
            ['run', '2', ICONS.run, '处理'],
            ['map', '3', ICONS.map, '剧情地图'],
            ['export', '4', ICONS.export, '导入酒馆'],
        ];
        return `
<div id="nim-modal" class="nim-overlay"><div class="nim-modal" role="dialog" aria-label="小说导入改写">
  <header class="nim-header">
    <button id="nim-head-back" class="nim-icon-btn nim-head-back" aria-label="返回" hidden>${ICONS.back}</button>
    <button id="nim-shelf-btn" class="nim-shelf-back" title="回书架：所有小说">‹ 书架<span id="nim-shelf-badge" class="nim-badge" hidden></span></button>
    <div class="nim-brand">
      <div class="nim-brand-text"><div class="nim-title"><button type="button" id="nim-book-switch" class="nim-book-switch" title="切到别的小说" aria-haspopup="true"><span id="nim-head-title">小说导入改写</span><span class="nim-caret" aria-hidden="true">▾</span></button> <span class="nim-ver">v${C.VERSION}</span></div><div id="nim-info" class="nim-subtitle"></div></div>
    </div>
    <div class="nim-head-actions"><button class="nim-icon-btn" data-find-open="text" title="搜索原文、目录、功能" aria-label="搜索"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg></button><button id="nim-gear" class="nim-icon-btn" data-tab-go="settings" title="设置" aria-label="设置">${ICONS.gear}</button><button id="nim-close" class="nim-icon-btn" title="关闭" aria-label="关闭">✕</button></div>
  </header>
  <div id="nim-book-menu" class="nim-book-menu" hidden></div>
  <div id="nim-bg-strip" class="nim-bg-strip" hidden></div>
  <nav class="nim-tabs">${tabs
      .map(([k, n, ic, t]) => `<button class="nim-tab ${k === State.tab ? 'active' : ''}" data-tab="${k}"><span class="nim-tab-no">${n}</span><span class="nim-tab-ico">${ic}</span><span class="nim-tab-lbl">${t}</span>${k === 'run' ? '<span id="nim-run-badge" class="nim-badge" hidden>审阅</span>' : ''}</button>`)
      .join('')}</nav>
  <main class="nim-body">

    <section class="nim-panel" data-panel="file">
      <div id="nim-hero" class="nim-hero" hidden></div>
      <label class="nim-drop" id="nim-drop">
        <input type="file" id="nim-file" accept=".txt,.epub" multiple hidden>
        <div class="nim-drop-icon">${ICONS.file}</div>
        <div class="nim-drop-main" id="nim-drop-text"></div>
        <div class="nim-muted">TXT 或 EPUB，按 1000 万字设计；EPUB 的插图会留在原位置。分好几卷的可以一次多选，排好顺序合成一本</div>
      </label>
      <div id="nim-inbox" class="nim-inbox"></div>
      <div id="nim-file-stats" class="nim-stats"></div>
      <div class="nim-sub nim-sec-title" id="nim-res-head">这本书用的东西</div>
      <div class="nim-res-list">
        ${res('nim-res-api', '', '模型和接口', `<button class="nim-btn sm" data-goto="nim-sec-api">去设置</button>`)}
        ${res('nim-res-tpl', '', '记忆表格模板', `<label class="nim-btn sm">导入文件<input type="file" id="nim-tpl" accept=".json" hidden></label><button id="nim-tpl-live" class="nim-btn sm">从记忆插件读取</button>`)}
        ${res('nim-res-wb', '', '初始世界书', `<label class="nim-btn sm">导入<input type="file" id="nim-seed-wb" accept=".json" hidden></label><button id="nim-clear-wb" class="nim-btn ghost sm">清除</button>`)}
        ${res(
            'nim-res-gloss',
            '',
            '术语表',
            `<button id="nim-gloss-edit" class="nim-btn sm">查看和编辑</button><button id="nim-gloss-nt" class="nim-btn sm">从小说翻译读取</button><label class="nim-btn sm">导入<input type="file" id="nim-gloss-file" accept=".json,.txt" hidden></label><button id="nim-gloss-clear" class="nim-btn ghost sm">清除</button>`,
        )}
        ${res('nim-res-cmp', '', '对照原文（校对译文）', `<label class="nim-btn sm">导入<input type="file" id="nim-cmp-file" accept=".txt,.epub" multiple hidden></label><button id="nim-cmp-view" class="nim-btn sm">看章节对齐</button><button id="nim-cmp-clear" class="nim-btn ghost sm">清除</button>`)}
        ${res('nim-res-alias', '', '主角称呼（哪些会换掉）', `<button id="nim-alias-edit" class="nim-btn sm">查看和删改</button>`)}
        ${res('nim-res-ledger', '', '和原文不同的事实', `<button id="nim-ledger-edit" class="nim-btn sm">查看和编辑</button>`)}
        ${res('nim-res-layer', '', '分层与清洗', `<button id="nim-cleanlog" class="nim-btn sm">查看清掉的内容</button><button class="nim-btn sm" data-goto="nim-sec-file">设置</button>`)}
      </div>
      <div id="nim-file-update" class="nim-row nim-file-update" hidden><span class="nim-muted">小说更新了？已处理的层不动，新增的章节接在后面</span><label class="nim-btn sm">导入完整新版本<input type="file" id="nim-file-new" accept=".txt,.epub" multiple hidden></label><label class="nim-btn sm">只导入新章节<input type="file" id="nim-file-chap" accept=".txt,.epub" multiple hidden></label></div>
    </section>

    <section class="nim-panel" data-panel="map">
      ${mapPanelHtml()}
    </section>

    <section class="nim-panel" data-panel="settings">
      <div class="nim-set-search"><div class="nim-search-in"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg><input id="nim-set-q" type="search" placeholder="搜设置，搜到直接改" aria-label="搜设置" enterkeyhint="search"></div></div>
      <div id="nim-set-results" class="nim-set-results" hidden></div>
      <div class="nim-set-tasks">
        <div class="nim-set-scope">
          <div class="nim-muted">下面分两块：「所有小说共用」的改一次每本都生效；「只管这本」的换一本互不影响（里面个别带<span class="nim-shared-tag">共用</span>标记的除外）。新加的小说先照最近保存的设置来。</div>
          <div class="nim-row" id="nim-set-copy-row" hidden><select id="nim-set-copy-from" class="nim-input" aria-label="从哪本小说抄设置"></select><button type="button" id="nim-set-copy" class="nim-btn sm">把这本的设置抄过来</button></div>
        </div>
        <div class="nim-set-gtitle">我想……</div>
        <div class="nim-task-grid">${[
            ['让 AI 少加点字或多加点', '改写与剧情改写', 'nim-f-expansionRatio'],
            ['每层都停下来让我看', '改写与剧情改写', 'nim-f-reviewMode'],
            ['换一种改写规则', '改写与剧情改写', 'nim-f-divergenceRules'],
            ['广告和水印没清干净', '分层与清洗', 'nim-f-adPatterns'],
            ['标题格式不是我要的', '翻译、标题与插图', 'nim-f-titleFormat'],
            ['主角名字没换对', '主角与标签', 'nim-f-protagonistName'],
        ]
            .map(([want, where, id]) => `<button class="nim-task" data-goto="${id}"><span class="nim-task-want">${want}</span><span class="nim-muted">在「${where}」</span></button>`)
            .join('')}</div>
      </div>
      <div class="nim-set-gtitle nim-set-alltitle nim-set-scope-shared"><span>所有小说共用</span><span class="nim-muted">改一次，每本都生效</span></div>
      <div class="nim-set-list">
      ${card(
          'api',
          'API',
          'OpenAI 兼容接口',
          `${f('api')}
           <div class="nim-row">
             <button id="nim-models" class="nim-btn sm">拉取模型列表</button>
             <select id="nim-model-list" class="nim-input nim-grow"></select>
             <button id="nim-test" class="nim-btn sm">测试</button>
           </div>`,
      )}
      ${card(
          'multi',
          '同时最多跑几本',
          '超出的自动排队；等审阅、暂停的不占名额',
          `<div class="nim-row" id="nim-set-maxrun"><span class="nim-muted nim-grow">几本小说同时一层层往下跑。本数多了同一个接口容易被限速。书架底部也能改。</span><div class="nim-stepper"><button type="button" class="nim-btn sm" data-maxrun="-1" aria-label="减少">−</button><b id="nim-set-maxrun-n"></b><button type="button" class="nim-btn sm" data-maxrun="1" aria-label="增加">+</button></div></div>`,
      )}
      ${card(
          'cfg',
          '导入导出配置、导出文件夹',
          '配置的备份、导出文件夹、恢复默认提示词；这本书的任务进度也在这导出',
          `<div class="nim-row">
             <button id="nim-cfg-export" class="nim-btn sm">导出配置</button>
             <label class="nim-btn sm">导入配置<input type="file" id="nim-cfg-import" accept=".json" hidden></label>
             <button id="nim-cfg-reset" class="nim-btn ghost sm">恢复默认提示词</button>
           </div>
           <div class="nim-row"><span class="nim-muted nim-grow">导出文件夹：<span id="nim-exportdir-state"></span></span><button id="nim-exportdir-pick" class="nim-btn sm">选主文件夹</button><button id="nim-exportdir-clear" class="nim-btn ghost sm" hidden>改回浏览器下载</button></div>
           <div class="nim-row" id="nim-exportdir-srv" hidden><input id="nim-exportdir-path" class="nim-input nim-grow" type="text" placeholder="/storage/emulated/0/Download/小说导出"><button id="nim-exportdir-save" class="nim-btn sm">保存</button></div>
           <div class="nim-row">
             <button id="nim-task-export" class="nim-btn sm">导出任务进度</button>
             <label class="nim-btn sm">导入任务进度<input type="file" id="nim-task-import" accept=".json" hidden></label>
           </div>`,
      )}
      </div>
      <div class="nim-set-gtitle nim-set-alltitle nim-set-scope-book"><span>只管这本</span><span class="nim-muted">换一本互不影响</span></div>
      <div class="nim-set-list">
      ${card('preset', '酒馆预设', '导入后每个条目可以开关、拖动排序、编辑；预设方案库所有小说共用', presetHtml())}
      ${card('rewrite', '改写与剧情改写', '扩写比例、改写要求、剧情改写规则、审阅', f('rewrite') + '<div class="nim-row"><button id="nim-ledger-edit2" class="nim-btn sm">查看和编辑「和原文不同的事实」</button></div>' + resetAll('rewrite'))}
      ${card('alias', '主角与标签', '主角替换、词语替换、标题和正文标签', '<div class="nim-row"><button id="nim-alias-edit2" class="nim-btn sm">查看和删改主角称呼清单</button></div>' + f('alias') + resetAll('alias'))}
      ${card('translate', '翻译、标题与插图', '外文翻译、术语表、标题格式、EPUB 插图', f('translate') + '<div class="nim-row"><button id="nim-gloss-edit2" class="nim-btn sm">查看和编辑术语表</button></div>' + resetAll('translate'))}
      ${card('wb', '世界书', '提取分类、每层摘要', f('worldbook') + '<div class="nim-sub">提取哪些分类</div>' + categoriesHtml() + resetAll('worldbook'))}
      ${card('stwb', '酒馆世界书（输出要求）', '把酒馆里开着的世界书当作写作要求发给 AI', f('stwb') + stWorldsHtml())}
      ${card(
          'table',
          '记忆表格',
          '表格模板、消息模板、大总结',
          `<div class="nim-row nim-tpl-row"><span id="nim-tpl-state2" class="nim-muted nim-grow"></span><label class="nim-btn sm">导入表格模板<input type="file" id="nim-tpl2" accept=".json" hidden></label><button id="nim-tpl-live2" class="nim-btn sm">从记忆插件读取</button></div>${f('table')}${resetAll('table')}`,
      )}
      ${card('file', '分层与清洗', '每层字数、章节识别、广告和水印规则', `${f('layer')}<div class="nim-row"><button id="nim-prepare" class="nim-btn">按当前设置重新分层</button><button id="nim-cleanlog2" class="nim-btn">查看清掉的内容</button></div>${resetAll('layer')}`)}
      ${mapCfgCard()}
      </div>
    </section>

    <section class="nim-panel" data-panel="run">
      <div class="nim-runbox">
        <div class="nim-run-tools">
        <details class="nim-fold" id="nim-stream-box"><summary>实时输出</summary><pre id="nim-stream" class="nim-pre"></pre></details>
        <details class="nim-fold" id="nim-log-box"><summary>日志</summary><pre id="nim-log" class="nim-pre nim-log"></pre></details>
        </div>
        <div class="nim-split">
          <div class="nim-col"><div class="nim-col-head"><div id="nim-layer-filters" class="nim-layer-filters"></div></div><div id="nim-layers" class="nim-layers"></div><div class="nim-col-foot"><button id="nim-preview" class="nim-btn ghost sm">预览下一层要发的提示词</button></div></div>
          <div class="nim-col nim-col-wide"><div id="nim-detail" class="nim-detail"></div></div>
        </div>
      </div>
    </section>

    <section class="nim-panel" data-panel="export" id="nim-sec-export">
      <div class="nim-exp-head"><h2>导入酒馆</h2><button class="nim-linkbtn" data-goto="nim-exp-dl">只下载文件</button></div>
      <div class="nim-card static"><div class="nim-card-body">
        <div class="nim-exp-cardrow">
          <label class="nim-avatar" id="nim-avatar-box" title="点这里选角色卡头像">
            <input type="file" id="nim-avatar-file" accept="image/*" hidden>
            <img id="nim-avatar-img" alt="角色卡头像" hidden>
            <span id="nim-avatar-ph">角色卡<br>头像</span>
          </label>
          <div class="nim-exp-names">
            <div class="nim-field"><label for="nim-card-name">角色卡名</label><input id="nim-card-name" class="nim-input"></div>
            <div class="nim-field"><label for="nim-world-name">世界书名</label><input id="nim-world-name" class="nim-input"></div>
          </div>
        </div>
        <div id="nim-card-avatar" class="nim-muted"></div>
        <div class="nim-row nim-avatar-acts" id="nim-avatar-acts" hidden><span id="nim-avatar-state" class="nim-muted nim-grow"></span><button id="nim-avatar-clear" class="nim-btn ghost sm">不用这张头像</button></div>
      </div></div>
      <div class="nim-sub nim-sec-title">这次会写进酒馆的东西</div>
      <div id="nim-export-sum" class="nim-res-list nim-export-sum"></div>
      <div class="nim-card static" id="nim-exp-desc"><div class="nim-card-body">
        <div class="nim-field"><label>角色卡简介 <button id="nim-gen-desc" class="nim-btn ghost xs">让 AI 写</button></label><textarea id="nim-card-desc" class="nim-input nim-textarea" rows="5"></textarea></div>
      </div></div>
      <details class="nim-card nim-carry-card" id="nim-carry"><summary><div class="nim-card-head"><div class="nim-card-title">从旧聊天搬东西（插图、玩出来的楼层）</div><div class="nim-card-desc" id="nim-carry-badge">没开。改了剧情重新导入时用</div></div><span class="nim-chev"></span></summary>
        <div class="nim-card-body">
          <div class="nim-muted">改了剧情重新导入时，把旧聊天里柏宝绘画的图搬到新聊天（记忆表格 v2 资料卡里的人物头像、置顶、标签、备注也一起搬）：没改过的段落原样放回去，改过的段落按这一层里的大概位置放。图片文件不动，旧聊天也不动。</div>
          <div class="nim-field"><label>旧角色卡</label><select id="nim-carry-char" class="nim-input"></select></div>
          <div class="nim-field"><label>旧聊天</label><select id="nim-carry-chat" class="nim-input"></select></div>
          <label class="nim-check"><input type="checkbox" id="nim-carry-changed" checked><span class="nim-switch"></span><span>改过的段落也按大概位置搬<span class="nim-hint">不勾就只搬能对上原段落的图，改过的地方之后自己重画</span></span></label>
          <label class="nim-check"><input type="checkbox" id="nim-carry-resume"><span class="nim-switch"></span><span>接续导入：把旧聊天里玩出来的楼层接在新版小说后面<span class="nim-hint">小说部分换成现在这版，后面你在酒馆里玩出来的楼层原样接上；表格交给记忆表格 v2 一层层接（要 v2.51 以上）；世界书和酒馆里现有的合并，玩的时候加的条目保留。旧聊天不动，写成一个新聊天</span></span></label>
          <div class="nim-row"><button id="nim-carry-load" class="nim-btn sm">读取并预览</button><label class="nim-btn sm">从文件选 .jsonl<input type="file" id="nim-carry-file" accept=".jsonl,.json" hidden></label><button id="nim-carry-clear" class="nim-btn ghost sm">不搬了</button><button id="nim-carry-view" class="nim-btn sm" hidden>看按大概位置放的</button></div>
          <div id="nim-carry-info" class="nim-muted"></div>
        </div>
      </details>
      <div id="nim-last-import" class="nim-last-import" hidden></div>
      <div id="nim-import-result" class="nim-alert" hidden></div>
      <div class="nim-card static"><div class="nim-card-body">
        <details class="nim-fold" id="nim-view-wb"><summary>查看全部世界书条目<span id="nim-view-wb-badge" class="nim-muted"></span></summary>
          <div class="nim-row"><input id="nim-view-wb-q" class="nim-input" placeholder="搜条目名、关键词或内容"></div>
          <div id="nim-view-wb-body"></div>
        </details>
        <details class="nim-fold" id="nim-view-tb"><summary>查看最新表格<span id="nim-view-tb-badge" class="nim-muted"></span></summary>
          <div id="nim-view-tb-body"></div>
        </details>
        <div class="nim-muted">按已经处理完的层合并后的样子，和导入酒馆时写进去的一样。</div>
      </div></div>
      <div class="nim-card static" id="nim-exp-dl"><div class="nim-card-body">
        <div class="nim-sub">只下载文件</div>
        <div class="nim-dl">
          <button class="nim-btn sm" data-export="chat">聊天 JSONL</button>
          <button class="nim-btn sm" data-export="world">世界书</button>
          <button class="nim-btn sm" data-export="card">角色卡 JSON</button>
          <button class="nim-btn sm" data-export="persona">用户人设</button>
          <button class="nim-btn sm" data-export="tables">表格</button>
          <button class="nim-btn sm" data-export="glossary">术语表</button>
          <button class="nim-btn sm" data-export="txt">改写后的 TXT</button>
        </div>
        <div class="nim-sub">其他操作</div>
        <div class="nim-row">
          <button id="nim-rebuild" class="nim-btn sm">只在当前聊天重建表格</button>
          <button id="nim-persona" class="nim-btn sm">主角人设写入当前用户人设</button>
        </div>
      </div></div>
    </section>
  </main>
  <footer class="nim-footer nim-footer-map">
    <div class="nim-foot-info">
      <div class="nim-foot-line"><span id="nim-foot-maptext"></span><span class="nim-muted">剧情地图</span></div>
      <div class="nim-bar"><div id="nim-foot-mapbar" class="nim-bar-fill"></div></div>
    </div>
    <div class="nim-foot-actions"><button id="nim-foot-scan" class="nim-btn primary">扫描</button><button id="nim-foot-rescan" class="nim-btn">全部扫描</button><button id="nim-foot-scanstop" class="nim-btn danger-ghost" hidden>停止扫描</button></div>
  </footer>
  <footer class="nim-footer nim-footer-export">
    <button id="nim-import" class="nim-btn primary block">一键导入酒馆</button>
    <div class="nim-live nim-center nim-import-live"></div>
    <div class="nim-muted nim-center">表格那一步出错不影响角色卡和聊天，可以单独重建</div>
  </footer>
  <footer class="nim-footer nim-footer-main">
    <div class="nim-foot-info">
      <div class="nim-foot-line"><span id="nim-progress"></span><span id="nim-status" class="nim-status"></span></div>
      <div class="nim-bar"><div id="nim-progress-bar" class="nim-bar-fill"></div></div>
      <div class="nim-foot-line nim-foot-sub nim-muted"><span id="nim-last-log" class="nim-ellipsis"></span><span id="nim-tokens"></span></div>
    </div>
    <div class="nim-foot-actions">
      <button id="nim-start" class="nim-btn primary">开始</button>
      <button id="nim-pause" class="nim-btn" title="暂停本书：当前这层写完后停下，让你审阅（别的书不受影响）" aria-label="暂停本书，这层写完后停下"><span class="nim-ico"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg></span><span class="nim-lbl">暂停本书</span></button>
      <button id="nim-stop" class="nim-btn danger-ghost" title="停止" aria-label="停止"><span class="nim-ico"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg></span><span class="nim-lbl">停止</span></button>
    </div>
  </footer>
  ${presetEditHtml()}
  ${catEditHtml()}
  ${cleanLogHtml()}
  ${wbToolHtml()}
  ${tableViewHtml()}
  ${replacePreviewHtml()}
  ${glossaryHtml()}
  ${ledgerHtml()}
  ${aliasHtml()}
  ${findSheetHtml()}
  ${sourceSheetHtml()}
  ${liveViewerHtml()}
</div></div>`;
    }

    const STYLE = `
.nim-shared-tag{display:inline-block;margin:0 4px;padding:0 6px;border-radius:6px;font-size:11px;line-height:18px;font-weight:500;color:var(--accent);border:1px solid currentColor;opacity:.85;vertical-align:middle;white-space:nowrap;}
.nim-set-scope{display:flex;flex-direction:column;gap:8px;margin-bottom:14px;}
.nim-set-scope .nim-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
.nim-set-scope select{flex:1;min-width:160px;}
.nim-shelf-back{position:relative;flex:none;min-height:40px;padding:0 12px;border-radius:10px;border:1px solid var(--line2);background:var(--surface);color:var(--accent);font:inherit;font-size:14px;font-weight:600;cursor:pointer;white-space:nowrap;}
.nim-shelf-back .nim-badge{position:absolute;top:-6px;right:-6px;}
#nim-modal.on-settings .nim-shelf-back,#nim-modal.on-settings .nim-caret{display:none;}
.nim-modal .nim-title{display:flex;align-items:center;gap:6px;min-width:0;}
.nim-modal .nim-brand-text{min-width:0;}
.nim-book-switch{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;font-weight:inherit;cursor:pointer;text-align:left;}
.nim-book-switch #nim-head-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-caret{flex:none;font-size:12px;color:var(--muted);}
.nim-book-menu{position:absolute;top:56px;left:12px;right:12px;max-width:420px;z-index:30;display:flex;flex-direction:column;gap:2px;padding:6px;border-radius:14px;border:1px solid var(--line2);background:var(--surface2);box-shadow:0 12px 36px rgba(0,0,0,.5);max-height:60%;overflow:auto;}
.nim-book-menu[hidden]{display:none;}
.nim-book-item{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:44px;padding:0 10px;border:0;border-radius:10px;background:transparent;color:var(--text);font:inherit;font-size:14px;cursor:pointer;text-align:left;}
.nim-book-item:hover,.nim-book-item.cur{background:var(--surface);}
.nim-book-item.all{color:var(--accent);border-top:1px solid var(--line);border-radius:0 0 10px 10px;}
.nim-book-item-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-stepper{display:flex;align-items:center;gap:4px;flex:none;}
.nim-stepper b{min-width:26px;text-align:center;font-size:15px;}
.nim-set-scope-shared>span:first-child{color:var(--accent);}
.nim-set-scope-book>span:first-child{color:var(--warn);}
.nim-bg-strip{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 14px;border-bottom:1px solid var(--line2);font-size:12px;}
.nim-bg-strip[hidden]{display:none;}
.nim-bg-chip{min-height:32px;padding:0 10px;border-radius:10px;border:1px solid var(--line2);background:transparent;color:inherit;font-size:12px;cursor:pointer;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-bg-chip.review{border-color:var(--warn);color:var(--warn);}
.nim-bg-chip.run{border-color:var(--accent);color:var(--accent);}
.nim-shelf-body{flex:1;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:10px;}
.nim-shelf-actions{display:flex;gap:8px;flex-wrap:wrap;}
.nim-shelf-actions>*{flex:1;min-width:120px;justify-content:center;text-align:center;}
.nim-book{background:var(--surface);border:1px solid var(--line2);border-radius:14px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;cursor:pointer;}
.nim-book.review{border-color:var(--warn);}
.nim-book-head{display:flex;justify-content:space-between;align-items:center;gap:8px;}
.nim-book-name{font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-book-tag{padding:1px 8px;border-radius:8px;font-size:12px;white-space:nowrap;border:1px solid currentColor;opacity:.9;}
.nim-book-tag.run{color:var(--accent);}
.nim-book-tag.review{color:var(--warn);}
.nim-book-tag.fail{color:var(--bad);}
.nim-book-sub{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-book-bar{height:4px;border-radius:2px;background:rgba(127,127,127,.25);overflow:hidden;}
.nim-book-bar>i{display:block;height:100%;background:var(--accent);}
.nim-book.review .nim-book-bar>i{background:var(--warn);}
.nim-book-btns{display:flex;gap:8px;flex-wrap:wrap;}
.nim-shelf-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 14px;border-top:1px solid var(--line2);}
.nim-shelf-foot .nim-stepper{display:flex;align-items:center;gap:4px;}
.nim-shelf-foot .nim-stepper b{min-width:26px;text-align:center;font-size:15px;}
.nim-shelf-empty{padding:28px 8px;text-align:center;opacity:.75;}
.nim-vol-name{display:flex;flex-direction:column;gap:4px;}
.nim-vol-warn{font-size:12px;color:var(--warn);background:rgba(242,180,65,.08);border:1px solid rgba(242,180,65,.3);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:2px;}
.nim-vol-warn[hidden]{display:none;}
.nim-vol-list{display:flex;flex-direction:column;gap:6px;}
.nim-vol-row{display:flex;align-items:center;gap:6px;padding:6px 8px;border:1px solid var(--line);border-radius:10px;background:var(--surface);}
.nim-vol-row.dragging{border-color:var(--accent);box-shadow:0 6px 18px rgba(0,0,0,.35);opacity:.92;}
.nim-vol-row.flash{border-color:var(--accent);}
.nim-vol-handle{flex:none;width:30px;height:34px;display:grid;place-items:center;font-size:18px;color:var(--muted);cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;}
.nim-vol-idx{flex:none;min-width:22px;text-align:right;font-size:12px;color:var(--muted);}
.nim-vol-main{flex:1;min-width:0;display:flex;flex-direction:column;}
.nim-vol-file{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-vol-meta{font-size:11px;color:var(--muted);}
.nim-vol-meta.bad{color:var(--warn);}
.nim-vol .nim-sheet-foot{flex-wrap:wrap;}
.nim-vol .nim-icon-btn:disabled{opacity:.3;cursor:default;}

/* 手机版酒馆会改写弹窗的尺寸，inset:0 在手机上高度会变成 0，所以写死宽高并加 !important */
.nim-overlay{position:fixed !important;top:0 !important;left:0 !important;right:0 !important;bottom:0 !important;width:100vw !important;height:100vh !important;height:100dvh !important;max-height:none !important;display:flex !important;align-items:center;justify-content:center;background:rgba(8,8,14,.62);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);z-index:99999 !important;box-sizing:border-box;padding:24px;}
.nim-modal{--bg:#15161c;--surface:#1c1d25;--surface2:#242530;--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.14);--text:#ececf2;--muted:#9496a8;--accent:#8b7cf6;--accent2:#6aa8ff;--ok:#3ccf91;--warn:#f2b441;--bad:#f06464;
  position:relative;display:flex;flex-direction:column;width:min(1080px,100%);height:min(900px,100%);background:var(--bg);color:var(--text);border:1px solid var(--line2);border-radius:18px;box-shadow:0 24px 80px rgba(0,0,0,.55);overflow:hidden;overflow:clip;font-size:14px;line-height:1.5;text-align:left;}
.nim-modal *{box-sizing:border-box;}
.nim-modal{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC","Source Han Sans SC",system-ui,sans-serif;-webkit-font-smoothing:antialiased;}
.nim-head-actions{display:flex;gap:8px;flex:none;}
.nim-icon-btn{display:inline-grid;place-items:center;}
/* 搜索入口 */
.nim-searchbar{display:flex;align-items:center;gap:10px;width:100%;padding:12px 14px;border-radius:14px;border:1px solid var(--line2);background:var(--surface);color:var(--muted);font:inherit;font-size:14px;cursor:pointer;text-align:left;}
.nim-searchbar:hover{border-color:var(--accent);color:var(--text);}
.nim-search-in{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:0 12px;border-radius:12px;background:var(--bg);border:1px solid var(--line2);color:var(--muted);}
.nim-search-in:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px rgba(98,214,181,.22);}
.nim-search-in input{flex:1;min-width:0;border:0;background:transparent;color:var(--text);font:inherit;font-size:15px;padding:10px 0;outline:none;}
.nim-sec-title{margin:6px 2px 0 !important;font-size:12px;letter-spacing:.5px;}
/* 小说页：空章提醒、步骤 */
.nim-issue{display:flex;align-items:center;gap:12px;width:100%;padding:12px 14px;border-radius:14px;border:1px solid rgba(242,180,65,.4);background:rgba(242,180,65,.10);color:var(--text);font:inherit;font-size:14px;text-align:left;cursor:pointer;}
.nim-issue>span:nth-child(2){flex:1;min-width:0;}
.nim-guide{display:flex;flex-direction:column;gap:6px;}
.nim-guide:empty{display:none;}
.nim-step{display:flex;align-items:center;gap:12px;width:100%;padding:11px 14px;border-radius:14px;border:1px solid var(--line);background:var(--surface);color:var(--text);font:inherit;text-align:left;}
button.nim-step{cursor:pointer;}
button.nim-step:hover{border-color:var(--line2);background:var(--surface2);}
.nim-step-no{flex:none;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-size:12px;font-weight:700;background:var(--surface2);color:var(--muted);}
.nim-step.ok .nim-step-no{background:rgba(60,207,145,.18);color:var(--ok);}
.nim-step-main{flex:1;min-width:0;display:flex;flex-direction:column;}
.nim-step-main b{font-size:14px;font-weight:600;}
.nim-step-main .nim-muted{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nim-chev.r{transform:rotate(-45deg);}
.nim-drop.has-file{flex-direction:row;justify-content:flex-start;gap:12px;padding:12px 14px;border-style:solid;border-width:1px;text-align:left;}
.nim-drop.has-file .nim-drop-icon{font-size:22px;}
.nim-drop.has-file .nim-drop-main{font-size:14px;}
.nim-drop.has-file .nim-muted{display:none;}
/* 设置页目录 */
.nim-setnav{position:sticky;top:-16px;z-index:5;display:flex;gap:6px;overflow-x:auto;scrollbar-width:none;margin:-16px -18px 0;padding:12px 18px 10px;background:var(--bg);border-bottom:1px solid var(--line);}
.nim-setnav::-webkit-scrollbar{display:none;}
.nim-setnav .nim-chip{flex:none;}
.nim-flash{animation:nimFlash 1.8s ease-out;}
.nim-card,.nim-res,.nim-field,.nim-check{scroll-margin-top:64px;}
.nim-field>.nim-hint{font-size:11px;color:var(--muted);margin-top:4px;line-height:1.5;}
.nim-stats{display:flex !important;gap:8px;overflow-x:auto;scrollbar-width:none;}
.nim-stats::-webkit-scrollbar{display:none;}
.nim-stats .nim-stat{flex:none;min-width:84px;padding:8px 12px;}
.nim-stats .nim-stat-v{font-size:15px;}
@keyframes nimFlash{0%,40%{box-shadow:0 0 0 3px var(--accent);}100%{box-shadow:0 0 0 3px transparent;}}
/* 搜索面板 */
.nim-findbox{height:min(760px,100%);}
.nim-find-head{gap:10px;}
.nim-seg{display:flex;gap:4px;margin:10px 16px 0;padding:4px;border-radius:12px;background:var(--surface);border:1px solid var(--line);}
.nim-seg button{flex:1;padding:8px 6px;border:0;border-radius:9px;background:transparent;color:var(--muted);font:inherit;font-size:13px;font-weight:600;cursor:pointer;}
.nim-seg button.on{background:var(--surface2);color:var(--text);box-shadow:0 1px 0 rgba(255,255,255,.06) inset;}
.nim-find-body{gap:6px;}
.nim-find-sum{font-size:12px;color:var(--muted);padding:2px 2px 4px;}
.nim-find-group{display:flex;flex-direction:column;gap:6px;margin-bottom:10px;}
.nim-find-gtitle{font-size:12px;font-weight:700;color:var(--accent2);padding:4px 2px 0;}
.nim-hit{display:flex;flex-direction:column;gap:3px;width:100%;padding:10px 12px;border-radius:12px;border:1px solid var(--line);background:var(--surface);color:var(--text);font:inherit;text-align:left;cursor:pointer;}
.nim-hit:hover{border-color:var(--line2);background:var(--surface2);}
.nim-hit.warn{border-color:rgba(242,180,65,.35);}
.nim-hit-where{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--muted);}
.nim-hit-where b{color:var(--text);font-size:13px;}
.nim-hit-text{font-size:13px;line-height:1.6;word-break:break-word;}
.nim-toc{display:flex;justify-content:space-between;align-items:center;gap:10px;width:100%;padding:10px 12px;border:0;border-bottom:1px solid var(--line);background:transparent;color:var(--text);font:inherit;font-size:14px;text-align:left;cursor:pointer;}
.nim-toc:hover{background:var(--surface);}
.nim-toc-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-toc .nim-muted{flex:none;}
/* 原文阅读 */
.nim-reader{height:min(820px,100%);}
.nim-reader-title{min-width:0;flex:1;}
.nim-reader-bar{display:flex;align-items:center;gap:6px;padding:10px 16px;border-bottom:1px solid var(--line);}
.nim-src-count{flex:none;min-width:3.5em;text-align:center;font-variant-numeric:tabular-nums;}
.nim-src-body{flex:1;min-height:0;overflow-y:auto;padding:14px 18px 24px;font-size:16px;line-height:1.9;position:relative;}
.nim-src-body p{margin:0 0 .7em;text-indent:2em;}
.nim-src-chap{margin:1.2em 0 .6em;font-size:17px;font-weight:700;text-indent:0;color:var(--accent2);}
.nim-src-chap:first-child{margin-top:0;}
#nim-src-nav{justify-content:space-between;}
#nim-src-nav[hidden]{display:none;}
#nim-src-goto{display:none;}
#nim-src-nav.excerpt>*{display:none;}
#nim-src-nav.excerpt>#nim-src-goto{display:inline-flex;flex:1;}
.nim-header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;border-bottom:1px solid var(--line);background:linear-gradient(180deg,rgba(98,214,181,.10),transparent);}
.nim-brand{display:flex;align-items:center;gap:12px;min-width:0;}
.nim-logo{width:38px;height:38px;flex:none;border-radius:11px;display:grid;place-items:center;font-size:20px;background:linear-gradient(135deg,var(--accent),var(--accent2));box-shadow:0 6px 18px rgba(98,214,181,.35);}
.nim-brand-text{min-width:0;}
.nim-title{font-size:16px;font-weight:650;letter-spacing:.2px;}
.nim-ver{font-size:11px;font-weight:500;color:var(--muted);margin-left:4px;}
.nim-subtitle{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nim-icon-btn{flex:none;width:34px;height:34px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--muted);font-size:15px;cursor:pointer;}
.nim-icon-btn:hover{background:var(--surface2);color:var(--text);}
.nim-tabs{display:flex;gap:6px;padding:10px 14px;border-bottom:1px solid var(--line);overflow-x:auto;scrollbar-width:none;}
.nim-tabs::-webkit-scrollbar{display:none;}
.nim-tab{flex:none;display:flex;align-items:center;gap:8px;padding:8px 14px;border-radius:999px;border:1px solid transparent;background:transparent;color:var(--muted);font-size:13px;font-weight:550;cursor:pointer;white-space:nowrap;}
.nim-tab:hover{color:var(--text);background:var(--surface);}
.nim-tab.active{color:var(--text);background:var(--surface2);border-color:var(--line2);}
.nim-tab-ico,.nim-ico,.nim-back{display:none;}
.nim-header{order:0;}.nim-tabs{order:1;}.nim-body{order:2;}.nim-footer{order:3;}
.nim-tab-no{width:20px;height:20px;border-radius:50%;display:grid;place-items:center;font-size:11px;background:var(--surface2);color:var(--muted);}
.nim-tab.active .nim-tab-no{background:var(--accent);color:#fff;}
.nim-badge{font-size:10px;padding:1px 7px;border-radius:999px;background:var(--warn);color:#1b1404;}
.nim-body{flex:1;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:16px 18px 20px;}
.nim-panel{display:none;flex-direction:column;gap:14px;}
.nim-panel.active{display:flex;}
.nim-muted{color:var(--muted);font-size:12px;}
.nim-center{text-align:center;margin-top:8px;}
.nim-ellipsis{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-empty{padding:28px 12px;text-align:center;color:var(--muted);font-size:13px;}
/* 选文件 */
.nim-drop{display:flex;flex-direction:column;align-items:center;gap:6px;padding:28px 16px;border:1.5px dashed var(--line2);border-radius:16px;background:var(--surface);cursor:pointer;text-align:center;transition:border-color .15s,background .15s;}
.nim-drop:hover,.nim-drop.over{border-color:var(--accent);background:rgba(98,214,181,.08);}
.nim-drop-icon{font-size:30px;}
.nim-drop-main{font-size:15px;font-weight:600;}
.nim-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:10px;}
.nim-stats:empty{display:none;}
.nim-stat{padding:10px 12px;border-radius:12px;background:var(--surface);border:1px solid var(--line);}
.nim-stat-v{font-size:16px;font-weight:650;}
.nim-stat-k{font-size:11px;color:var(--muted);}
.nim-stat.warn .nim-stat-v{color:var(--warn);}
button.nim-stat{font:inherit;color:inherit;text-align:left;cursor:pointer;}
button.nim-stat .nim-stat-k{color:var(--accent2);}
.nim-res-list{display:flex;flex-direction:column;border:1px solid var(--line);border-radius:14px;background:var(--surface);overflow:hidden;}
.nim-res{display:flex;align-items:center;gap:12px;padding:12px 14px;flex-wrap:wrap;}
.nim-res+.nim-res{border-top:1px solid var(--line);}
.nim-res-icon{width:34px;height:34px;flex:none;border-radius:10px;display:grid;place-items:center;background:var(--surface2);}
.nim-res-main{flex:1 1 140px;min-width:0;}
.nim-res-title{font-weight:600;font-size:13px;}
.nim-res-state{font-size:12px;color:var(--muted);}
.nim-res.ok .nim-res-state{color:var(--ok);}
.nim-res-actions{display:flex;gap:6px;flex-wrap:wrap;}
/* 卡片 */
.nim-card{border:1px solid var(--line);border-radius:14px;background:var(--surface);}
.nim-card>summary{list-style:none;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 16px;cursor:pointer;}
.nim-card>summary::-webkit-details-marker{display:none;}
.nim-card-title{font-weight:600;}
.nim-card-desc{font-size:12px;color:var(--muted);}
.nim-card-all{font-size:11px;color:var(--muted);opacity:.8;margin-top:3px;line-height:1.5;}
.nim-chev{flex:none;width:8px;height:8px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(45deg);transition:transform .2s;margin-right:4px;}
.nim-card[open]>summary .nim-chev{transform:rotate(225deg);}
.nim-card[open]>summary{border-bottom:1px solid var(--line);}
.nim-card-body{padding:14px 16px 16px;}
.nim-card.static .nim-card-body{display:flex;flex-direction:column;gap:10px;}
.nim-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 14px;}
.nim-field{min-width:0;}
.nim-field.wide{grid-column:1/-1;}
.nim-field>label{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;font-weight:550;color:var(--muted);margin-bottom:5px;}
.nim-hint{font-weight:400;opacity:.8;}
.nim-input{width:100%;background:var(--bg);border:1px solid var(--line2);border-radius:10px;color:var(--text);padding:9px 11px;font-size:13px;outline:none;transition:border-color .15s,box-shadow .15s;font-family:inherit;}
.nim-input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(98,214,181,.22);}
select.nim-input{appearance:auto;}
.nim-textarea{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;resize:vertical;line-height:1.55;}
.nim-bad{border-color:var(--bad) !important;}
.nim-grow{flex:1 1 160px;width:auto;}
/* 开关 */
.nim-check{grid-column:1/-1;position:relative;display:flex;align-items:center;gap:10px;font-size:13px;cursor:pointer;user-select:none;}
.nim-check input{position:absolute;left:0;top:0;width:1px;height:1px;margin:0;opacity:0;pointer-events:none;}
.nim-switch{flex:none;position:relative;width:38px;height:22px;border-radius:999px;background:var(--surface2);border:1px solid var(--line2);transition:background .15s;}
.nim-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#cfd0dc;transition:transform .15s;}
.nim-check input:checked+.nim-switch{background:var(--accent);border-color:transparent;}
.nim-check input:checked+.nim-switch::after{transform:translateX(16px);background:#fff;}
.nim-check input:focus-visible+.nim-switch{box-shadow:0 0 0 3px rgba(98,214,181,.3);}
.nim-check .nim-hint{display:block;font-size:11px;color:var(--muted);}
/* 按钮 */
.nim-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px;}
.nim-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:9px 16px;border-radius:10px;border:1px solid var(--line2);background:var(--surface2);color:var(--text);font-size:13px;font-weight:550;cursor:pointer;white-space:nowrap;transition:background .15s,border-color .15s,opacity .15s;font-family:inherit;}
.nim-btn:hover{border-color:var(--accent);}
.nim-btn:disabled{opacity:.4;cursor:not-allowed;border-color:var(--line2);}
.nim-btn.sm{padding:6px 12px;font-size:12px;border-radius:9px;}
.nim-btn.xs{padding:2px 8px;font-size:11px;border-radius:7px;}
.nim-btn.ghost{background:transparent;}
.nim-btn.primary{background:linear-gradient(135deg,var(--accent),#6f62e8);border-color:transparent;color:#fff;box-shadow:0 6px 16px rgba(98,214,181,.3);}
.nim-btn.primary:hover{filter:brightness(1.08);}
.nim-btn.danger-ghost{background:transparent;color:var(--bad);border-color:rgba(240,100,100,.35);}
.nim-btn.block{width:100%;padding:13px;font-size:15px;margin-top:4px;}
.nim-dl{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;}
.nim-sub{font-size:12px;font-weight:650;color:var(--muted);margin:12px 0 6px;text-transform:none;}
.nim-card.static .nim-sub:first-child{margin-top:0;}
/* 处理 */
.nim-split{display:grid;grid-template-columns:minmax(260px,1fr) 2fr;gap:14px;min-height:0;}
.nim-col{min-width:0;display:flex;flex-direction:column;border:1px solid var(--line);border-radius:14px;background:var(--surface);overflow:hidden;}
.nim-col-head{padding:10px 14px;font-size:12px;font-weight:650;color:var(--muted);border-bottom:1px solid var(--line);}
.nim-layers{max-height:520px;overflow-y:auto;padding:6px;}
.nim-layer{display:flex;align-items:center;gap:10px;width:100%;padding:9px 10px;border:0;border-radius:10px;background:transparent;color:var(--text);font-size:13px;text-align:left;cursor:pointer;font-family:inherit;}
.nim-layer:hover{background:var(--surface2);}
.nim-layer.sel{background:rgba(98,214,181,.16);box-shadow:inset 0 0 0 1px rgba(98,214,181,.45);}
.nim-layer-no{flex:none;min-width:28px;font-variant-numeric:tabular-nums;color:var(--muted);font-size:12px;}
.nim-layer-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-layer-meta{flex:none;display:flex;gap:3px;align-items:center;}
.nim-layer-meta .nim-tag{padding:0 4px;font-size:10px;line-height:16px;}
.nim-layer-chars{font-size:10px;color:var(--muted);min-width:30px;text-align:right;font-variant-numeric:tabular-nums;}
.nim-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--line2);}
.nim-dot.done{background:var(--ok);}.nim-dot.running{background:var(--accent2);animation:nimPulse 1s infinite;}.nim-dot.failed{background:var(--bad);}.nim-dot.review{background:var(--warn);}
@keyframes nimPulse{50%{opacity:.35;}}
.nim-more{padding:6px 10px;font-size:11px;color:var(--muted);text-align:center;}
.nim-fix-old{text-decoration:line-through;opacity:.75;}
.nim-chg.reverted{opacity:.55;}
.nim-warn-line{font-size:12px;color:var(--warn);margin-top:6px;}
.nim-cmp-list{display:flex;flex-direction:column;font-size:12px;}
.nim-dock-src{display:inline-flex;align-items:center;gap:4px;font-size:12px;white-space:nowrap;}
.nim-carry-item{border-top:1px solid var(--line2);padding:8px 0;}
.nim-carry-cols{display:grid;grid-template-columns:1fr 1fr;gap:10px;}
.nim-carry-q{font-size:12px;opacity:.85;word-break:break-all;}
.nim-carry-pin{font-size:12px;color:var(--accent2);margin:2px 0;}
.nim-carry-pick{margin-top:8px;padding:8px;border:1px solid var(--line2);border-radius:10px;}
.nim-carry-lines{max-height:50vh;overflow-y:auto;margin-top:6px;display:flex;flex-direction:column;}
.nim-carry-line{display:block;width:100%;text-align:left;font-size:12px;padding:7px 6px;border:0;border-bottom:1px solid var(--line);background:none;color:inherit;word-break:break-all;cursor:pointer;}
.nim-carry-line.near{background:var(--surface2);}
.nim-carry-line.cur{background:rgba(98,214,181,.16);}
.nim-cmp-row{display:grid;grid-template-columns:1fr 1fr auto;gap:8px;padding:5px 0;border-bottom:1px solid var(--line);}
.nim-cmp-row span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-cmp-row.odd{color:var(--warn);}
.nim-tag{font-size:10px;padding:1px 6px;border-radius:6px;background:var(--surface2);color:var(--muted);white-space:nowrap;}
.nim-tag.red{background:rgba(240,100,100,.18);color:#ff9a9a;}.nim-tag.orange{background:rgba(242,180,65,.18);color:#ffcf75;}.nim-tag.blue{background:rgba(106,168,255,.18);color:#9cc5ff;}.nim-tag.violet{background:rgba(98,214,181,.18);color:#bdb3ff;}
.nim-detail{padding:14px;max-height:620px;overflow-y:auto;}
.nim-detail-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px;}
.nim-detail-title{font-size:15px;font-weight:650;}
.nim-pre{white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6;background:var(--bg);border:1px solid var(--line);padding:10px 12px;border-radius:10px;max-height:340px;overflow-y:auto;margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;}
.nim-stwb-book{border-bottom:1px solid var(--line);padding:4px 0;}
.nim-stwb-entry{padding-left:12px;}
.nim-hl{background:rgba(242,180,65,.35);color:inherit;border-radius:3px;padding:0 1px;}
.nim-hl.cur{background:rgba(242,140,40,.75);outline:2px solid rgba(242,140,40,.9);}
.nim-hl-nav{align-items:center;justify-content:space-between;margin:4px 0;}
.nim-hl-nav[hidden]{display:none;}
.nim-log{max-height:200px;}
.nim-fold{margin-top:10px;}
.nim-fold>summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--muted);padding:4px 0;}
.nim-runbox .nim-fold{border:1px solid var(--line);border-radius:14px;background:var(--surface);padding:8px 12px;}
.nim-alert{padding:9px 12px;border-radius:10px;font-size:12px;margin:6px 0;}
.nim-alert.warn{background:rgba(242,180,65,.12);border:1px solid rgba(242,180,65,.3);}
.nim-alert.danger{background:rgba(240,100,100,.12);border:1px solid rgba(240,100,100,.3);}
.nim-alert.ok{background:rgba(80,200,120,.12);border:1px solid rgba(80,200,120,.3);}
.nim-alert:not(.ok):not(.warn):not(.danger){background:var(--surface2);border:1px solid var(--line);}
.nim-review{border:1px solid rgba(242,180,65,.45);background:rgba(242,180,65,.06);border-radius:12px;padding:12px;margin:8px 0;}
.nim-review .nim-sub{margin-top:0;}
/* 底栏 */
.nim-footer{display:flex;align-items:center;gap:16px;padding:12px 18px;border-top:1px solid var(--line);background:var(--surface);}
.nim-foot-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px;}
.nim-foot-line{display:flex;justify-content:space-between;gap:10px;font-size:12px;min-width:0;}
.nim-status{color:var(--accent2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nim-bar{height:6px;border-radius:999px;background:var(--surface2);overflow:hidden;}
.nim-bar-fill{height:100%;width:0;border-radius:999px;background:linear-gradient(90deg,var(--accent),var(--accent2));transition:width .3s;}
.is-running .nim-bar-fill{background-size:200% 100%;animation:nimFlow 1.6s linear infinite;background-image:linear-gradient(90deg,var(--accent),var(--accent2),var(--accent));}
@keyframes nimFlow{to{background-position:-200% 0;}}
.nim-foot-actions{flex:none;display:flex;gap:8px;}
/* 条目列表（预设、世界书分类） */
.nim-pr-bar{display:flex;align-items:center;gap:10px;margin-bottom:6px;}
.nim-pr-title{flex:1;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nim-pr-list{list-style:none;margin:10px 0;padding:0;display:flex;flex-direction:column;gap:6px;}
.nim-pr{display:flex;align-items:center;gap:8px;padding:4px 8px 4px 4px;border:1px solid var(--line);border-radius:12px;background:var(--surface2);min-height:48px;}
.nim-pr.is-slot{border-color:rgba(98,214,181,.6);background:rgba(98,214,181,.12);}
.nim-pr.is-off .nim-pr-open{opacity:.5;}
.nim-pr.is-dragging{border-color:var(--accent);box-shadow:0 4px 14px rgba(0,0,0,.35);}
.nim-pr.is-picked{border-color:var(--bad);}
.nim-pr.is-picked .nim-pr-open{opacity:1;}
.nim-pr-handle{flex:none;width:36px;height:40px;display:inline-flex;align-items:center;justify-content:center;color:var(--muted);cursor:grab;touch-action:none;user-select:none;}
.nim-pr.is-dragging .nim-pr-handle{cursor:grabbing;color:var(--accent);}
.nim-pr-pin{flex:none;width:38px;text-align:center;}
.nim-pr-toggle{flex:none;position:relative;display:inline-flex;align-items:center;cursor:pointer;}
.nim-pr-toggle input{position:absolute;left:0;top:0;width:1px;height:1px;margin:0;opacity:0;pointer-events:none;}
.nim-pr-toggle input:checked+.nim-switch{background:var(--accent);border-color:transparent;}
.nim-pr-toggle input:checked+.nim-switch::after{transform:translateX(16px);background:#fff;}
.nim-pr-check{flex:none;width:20px;height:20px;margin:0 9px;accent-color:var(--bad);}
.nim-pr-open{flex:1;min-width:0;display:flex;align-items:center;gap:6px;padding:8px 0;border:0;background:none;color:inherit;text-align:left;cursor:pointer;font-family:inherit;}
.nim-pr-open:disabled{cursor:default;}
.nim-pr-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600;}
.nim-pr-tag{flex:none;font-size:11px;padding:1px 7px;border-radius:999px;color:var(--muted);border:1px solid var(--line2);}
.nim-pr-tag.is-depth{color:#bdb3ff;border-color:rgba(98,214,181,.6);}
.nim-chev.up{transform:rotate(225deg);}
.nim-icon-btn.sm{width:34px;height:34px;font-size:13px;}
.nim-icon-btn:disabled{opacity:.3;cursor:not-allowed;}
/* 编辑弹层：电脑上居中，手机上从底部弹出 */
/* 用 fixed 而不是 absolute：弹窗本身 overflow:hidden，输入框聚焦时会把它整体卷上去 */
.nim-sheet{position:fixed;top:0;left:0;width:100vw;height:100vh;height:100dvh;z-index:100000;display:flex;align-items:center;justify-content:center;background:rgba(8,8,14,.6);padding:20px;}
.nim-sheet[hidden]{display:none;}
.nim-gl-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;}
.nim-gl-row{display:grid;grid-template-columns:1fr auto 1fr auto;gap:6px;align-items:center;padding:8px;border-radius:10px;background:var(--surface);border:1px solid var(--line);}
.nim-gl-row .nim-gl-note{grid-column:1/-1;font-size:12px;}
.nim-lg-row{display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:10px;background:var(--surface);border:1px solid var(--line);}
.nim-lg-row textarea{resize:vertical;min-height:2.6em;}
.nim-lg-from{width:4.5em;}
.nim-chip{padding:5px 11px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--muted);font-size:12px;cursor:pointer;}
.nim-chip.on{background:var(--accent);border-color:var(--accent);color:#fff;}
.nim-map{display:flex;flex-direction:column;gap:10px;margin-top:12px;}
.nim-map-summary{font-size:13px;color:var(--muted);}
.nim-vol-cards{display:flex;gap:8px;overflow-x:auto;padding-bottom:4px;scroll-snap-type:x mandatory;}
.nim-vol-card{flex:none;width:200px;scroll-snap-align:start;display:flex;flex-direction:column;gap:4px;text-align:left;padding:10px;border-radius:12px;border:1px solid var(--line);background:var(--surface);color:var(--text);cursor:pointer;}
.nim-vol-card.on{border-color:var(--accent);}
.nim-vol-lines{font-size:12px;color:var(--muted);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;}
.nim-map-filters{margin-top:0;}
.nim-map-char{width:auto;min-width:8em;}
.nim-map-vol{border:1px solid var(--line);border-radius:12px;background:var(--surface);overflow:hidden;}
.nim-map-volhead{all:unset;box-sizing:border-box;display:flex;gap:10px;align-items:baseline;width:100%;padding:10px 12px;cursor:pointer;color:var(--text);}
.nim-map-list{list-style:none;margin:0;padding:0;}
.nim-map-row{border-top:1px solid var(--line);}
.nim-map-row.open{background:var(--bg);}
.nim-map-head{all:unset;box-sizing:border-box;display:grid;grid-template-columns:2.6em 1fr;gap:8px;width:100%;padding:9px 12px;cursor:pointer;color:var(--text);}
.nim-map-no{font-variant-numeric:tabular-nums;color:var(--muted);font-weight:600;}
.nim-map-main{display:flex;flex-direction:column;gap:4px;min-width:0;}
.nim-map-title{font-size:13px;}
.nim-map-chips{display:flex;flex-wrap:wrap;gap:4px;}
.nim-map-detail{padding:4px 12px 14px;display:flex;flex-direction:column;gap:8px;font-size:13px;}
.nim-map-detail .nim-row{margin-top:0;}
.nim-map-tpl{width:auto;max-width:60%;margin-left:6px;font-size:12px;padding:2px 6px;}
.nim-map-outline{padding:8px;border-radius:10px;border:1px solid var(--line);display:flex;flex-direction:column;gap:4px;}
.nim-map-sugg{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;}
.nim-map-sugg li{padding:10px;border-radius:10px;border:1px solid var(--line);background:var(--surface);font-size:13px;}
.nim-map-sugg li.nim-sugg-changed{border-color:rgba(242,180,65,.75);background:rgba(242,180,65,.10);border-left-width:4px;}
.nim-map-sugg li.nim-sugg-new{border-color:rgba(106,168,255,.75);background:rgba(106,168,255,.10);border-left-width:4px;}
.nim-sugg-old{margin-top:6px;font-size:12px;opacity:.85;}.nim-sugg-old summary{cursor:pointer;color:var(--muted);}
.nim-sugg-diff{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin:4px 0 8px;font-size:12px;}.nim-sugg-diff details{flex-basis:100%;}
.nim-map-num{width:5em;}
.nim-heat-wrap{overflow-x:auto;}
.nim-heat{border-collapse:collapse;font-size:11px;font-variant-numeric:tabular-nums;}
.nim-heat th{padding:3px 6px;color:var(--muted);font-weight:500;white-space:nowrap;text-align:left;}
.nim-heat td{min-width:26px;padding:3px 4px;text-align:center;background:rgba(106,168,255,calc(var(--h) * .75));color:var(--text);border:1px solid var(--line);}
.nim-gl-arrow{color:var(--muted);}
.nim-al-row{display:flex;gap:10px;align-items:center;padding:8px 10px;border-radius:10px;background:var(--surface);border:1px solid var(--line);}
.nim-al-row.off{opacity:.8;}
.nim-al-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.nim-al-main b{word-break:break-all;}
.nim-al-main .nim-muted{font-size:12px;}
.nim-al-fixed{font-size:12px;flex:none;}
.nim-al-addrow .nim-input{flex:1;min-width:0;}
.nim-al-addrow .nim-btn{flex:none;}
.nim-al-gen{flex-wrap:wrap;margin-top:6px;}
.nim-gl-pager{justify-content:center;align-items:center;}
.nim-wb-list{list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:8px;}
.nim-wb-list li{padding:8px 10px;border-radius:10px;background:var(--surface2);font-size:13px;word-break:break-word;}
.nim-wb-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:2px;}
.nim-wb-content{white-space:pre-wrap;margin-top:4px;}
.nim-cl-group{border:1px solid var(--line);border-radius:12px;background:var(--surface);padding:0 12px;}
.nim-cl-group>summary{display:flex;justify-content:space-between;gap:8px;padding:12px 0;cursor:pointer;font-weight:600;font-size:13px;list-style:none;}
.nim-cl-group>summary::-webkit-details-marker{display:none;}
.nim-cl-group[disabled]>summary{color:var(--muted);cursor:default;}
.nim-cl-list{list-style:none;margin:0 0 12px;padding:0;display:flex;flex-direction:column;gap:8px;}
.nim-cl-list li{padding:8px 10px;border-radius:8px;background:var(--surface2);font-size:13px;word-break:break-all;}
.nim-cl-chap{font-size:11px;color:var(--accent2);margin-bottom:2px;}
.nim-cl-line{display:flex;align-items:flex-start;gap:8px;justify-content:space-between;}
.nim-cl-line>div{flex:1;min-width:0;}
.nim-cl-line+.nim-cl-line{margin-top:6px;}
.nim-cl-line .nim-btn{flex:none;}
.nim-cl-line .nim-btn.is-on{background:var(--ok);border-color:transparent;color:#0b1a12;}
.nim-cl-prev{font-size:12px;color:var(--muted);}
.nim-bd{width:100%;border-collapse:collapse;font-size:12px;margin:6px 0;}
.nim-bd th,.nim-bd td{padding:4px 6px;border-bottom:1px solid var(--line);text-align:left;}
.nim-bd .nim-num{text-align:right;white-space:nowrap;}
.nim-tb-scroll{overflow-x:auto;max-width:100%;}
.nim-tb-view td,.nim-tb-view th{min-width:4em;max-width:16em;vertical-align:top;white-space:pre-wrap;word-break:break-word;}
.nim-tb-view tr[data-tbv-row]{cursor:pointer;}
.nim-tb-view tr.is-open td{background:var(--surface2);}
.nim-sheet-box.nim-tbv-box{width:min(1100px,100%);height:100%;}
.nim-tbv-bar{display:flex;flex-direction:column;gap:8px;padding:10px 16px;border-bottom:1px solid var(--line);}
.nim-tbv-tabs{display:flex;gap:6px;overflow-x:auto;padding-bottom:2px;}
.nim-tbv-tabs .nim-chip{flex:none;}
#nim-tbv-rows{gap:8px;}
#nim-tbv-rows>*{flex:none;}
.nim-tbv-grid td,.nim-tbv-grid th{min-width:9em;max-width:24em;}
.nim-tbv-grid td.nim-num,.nim-tbv-grid th.nim-num{min-width:2em;}
.nim-tbv-card{padding:8px 10px;border-radius:10px;background:var(--surface2);font-size:13px;word-break:break-word;cursor:pointer;flex:none;}
.nim-tbv-card.is-open{outline:1px solid var(--line2);}
.nim-tbv-title{display:flex;gap:6px;align-items:baseline;font-weight:600;margin-bottom:2px;min-width:0;}
.nim-tbv-title .nim-tbv-v{min-width:0;}
.nim-tbv-i{flex:none;white-space:nowrap;}
.nim-tbv-chev{margin-left:auto;font-weight:400;font-size:11px;color:var(--muted);flex:none;}
.nim-tbv-cell{line-height:1.5;display:flex;align-items:baseline;min-width:0;}
.nim-tbv-cell .nim-tbv-v{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nim-tbv-n{flex:none;margin-left:6px;font-size:11px;color:var(--muted);}
.nim-tbv-card.is-open .nim-tbv-cell{display:block;white-space:pre-wrap;margin-top:2px;}
.nim-tbv-k{flex:none;color:var(--accent2);margin-right:6px;font-size:12px;}
.nim-keep-later{display:flex;align-items:center;gap:6px;margin:6px 0;font-size:12px;}
.nim-cl-mark{background:rgba(240,100,100,.25);color:var(--text);border-radius:3px;padding:0 2px;}
.nim-wr-to{background:rgba(80,200,120,.25);color:var(--text);border-radius:3px;padding:0 2px;margin-left:2px;text-decoration:none;}
.nim-sheet-box{width:min(620px,100%);max-height:100%;display:flex;flex-direction:column;background:var(--bg);border:1px solid var(--line2);border-radius:16px;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.5);}
.nim-sheet-head{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid var(--line);}
.nim-sheet-body{flex:1;min-height:0;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px;}
.nim-sheet-foot{display:flex;gap:8px;align-items:center;padding:12px 16px;border-top:1px solid var(--line);}
.nim-grow-sp{flex:1;}
/* 手机：导航放到底部拇指够得着的地方，底栏压成一行，分层列表和详情分两屏 */
@media (max-width:760px){
  .nim-overlay{padding:0;align-items:stretch;}
  .nim-modal{width:100%;height:100%;border-radius:0;border:0;font-size:15px;}
  .nim-header{padding:10px 12px;padding-top:max(10px,env(safe-area-inset-top));}
  .nim-logo{width:34px;height:34px;font-size:18px;}
  .nim-icon-btn{width:40px;height:40px;}
  .nim-tabs{order:4;display:grid;grid-template-columns:repeat(5,1fr);gap:0;padding:4px;padding-bottom:max(4px,env(safe-area-inset-bottom));border-top:1px solid var(--line);border-bottom:0;background:var(--surface);overflow:visible;}
  .nim-tab{position:relative;flex-direction:column;gap:2px;padding:6px 2px;border-radius:12px;font-size:11px;min-height:52px;justify-content:center;}
  .nim-tab.active{background:rgba(98,214,181,.14);border-color:transparent;color:var(--text);}
  .nim-tab-no{display:none;}
  .nim-tab-ico{display:block;font-size:19px;line-height:1;}
  .nim-badge{position:absolute;top:2px;right:8px;}
  .nim-body{padding:12px;}
  .nim-grid{grid-template-columns:1fr;}
  .nim-card>summary{padding:14px;min-height:56px;}
  .nim-card-body{padding:12px 14px 16px;}
  .nim-footer{gap:10px;padding:8px 12px;}
  .nim-foot-sub{display:none;}
  .nim-foot-actions .nim-btn{min-height:42px;}
  #nim-start{min-width:86px;}
  .nim-foot-actions .nim-lbl{display:none;}
  .nim-foot-actions .nim-ico{display:inline-flex;}
  #nim-pause,#nim-stop{width:44px;padding:0;}
  .nim-btn{min-height:42px;}
  .nim-btn.sm{min-height:40px;font-size:13px;}
  .nim-btn.xs{min-height:28px;}
  .nim-input{font-size:16px;padding:11px 12px;}
  .nim-res-actions{width:100%;}
  .nim-res-actions .nim-btn{flex:1;}
  .nim-row .nim-btn{flex:1 1 auto;}
  .nim-split{grid-template-columns:1fr;}
  .nim-layers{max-height:none;padding:4px;}
  .nim-layer{min-height:50px;padding:10px;}
  .nim-col-wide{display:none;}
  .nim-runbox.detail-open .nim-col:not(.nim-col-wide),.nim-runbox.detail-open>.nim-fold{display:none;}
  .nim-runbox.detail-open .nim-col-wide{display:flex;}
  .nim-back{display:block;width:100%;padding:13px 14px;border:0;border-bottom:1px solid var(--line);background:transparent;color:var(--accent2);font-size:14px;text-align:left;cursor:pointer;font-family:inherit;}
  .nim-detail{max-height:none;}
  .nim-pre{max-height:50vh;}
  .nim-dl{grid-template-columns:1fr 1fr;}
  .nim-sheet{padding:0;align-items:flex-end;}
  .nim-sheet-box{width:100%;max-height:92%;border-radius:18px 18px 0 0;border-bottom:0;}
  .nim-sheet-foot{padding-bottom:max(12px,env(safe-area-inset-bottom));}
  .nim-sheet-foot .nim-btn{flex:1;}
  .nim-sheet-foot .nim-grow-sp{display:none;}
}
/* ===== 简约主题：放在最后，覆盖上面的样式 ===== */
.nim-modal{--bg:#121316;--surface:#1a1b20;--surface2:#23242a;--line:rgba(255,255,255,.06);--line2:rgba(255,255,255,.10);--text:#e9e9ec;--muted:#8a8c97;--accent:#8c7ef5;--accent2:#8c7ef5;--ok:#4cc38a;--warn:#e5b04c;--bad:#e86a6a;border-color:var(--line2);box-shadow:0 20px 60px rgba(0,0,0,.5);}
.nim-overlay{background:rgba(0,0,0,.55);backdrop-filter:none;-webkit-backdrop-filter:none;}
.nim-header{background:var(--bg);border-bottom:1px solid var(--line);padding:12px 16px;}
.nim-title{font-size:16px;font-weight:600;letter-spacing:0;}
.nim-icon-btn{border:0;background:transparent;border-radius:10px;}
.nim-icon-btn:hover{background:var(--surface);}
.nim-tabs{border-bottom:1px solid var(--line);}
.nim-tab{border:0;font-weight:500;}
.nim-tab.active{background:var(--surface);border:0;}
.nim-tab-no{display:none;}
.nim-badge{background:var(--warn);}
.nim-body{padding:16px;}
.nim-panel{gap:12px;}
/* 卡片：去边框，靠底色分层 */
.nim-card{border:0;border-radius:14px;background:var(--surface);}
.nim-card[open]>summary{border-bottom:1px solid var(--line);}
.nim-card-title{font-weight:600;font-size:15px;}
.nim-card-desc{margin-top:2px;}
.nim-res-list{border:0;border-radius:14px;}
.nim-res-icon{display:none;}
.nim-stat{border:0;background:var(--surface);}
.nim-step{border:0;background:var(--surface);border-radius:12px;}
button.nim-step:hover{background:var(--surface2);}
.nim-step-no{background:transparent;border:1.5px solid var(--line2);}
.nim-step.ok .nim-step-no{background:transparent;border-color:var(--ok);}
.nim-searchbar{border:0;background:var(--surface);border-radius:12px;}
.nim-issue{border:0;background:rgba(229,176,76,.10);border-radius:12px;}
.nim-drop{border:1.5px dashed var(--line2);background:transparent;border-radius:14px;}
.nim-drop:hover,.nim-drop.over{background:var(--surface);border-color:var(--accent);}
.nim-drop.has-file{border:0;background:var(--surface);}
.nim-drop-icon{color:var(--muted);font-size:0;}
.nim-drop-icon svg{width:30px;height:30px;}
.nim-drop.has-file .nim-drop-icon svg{width:20px;height:20px;}
.nim-sub,.nim-sec-title{color:var(--muted);font-weight:600;}
/* 按钮：扁平，不发光 */
.nim-btn{border:0;background:var(--surface2);font-weight:500;}
.nim-btn:hover{border:0;background:#2c2d34;}
.nim-btn.primary{background:var(--accent);box-shadow:none;color:#fff;}
.nim-btn.primary:hover{filter:none;background:#9a8df7;}
.nim-btn.ghost{background:transparent;color:var(--muted);}
.nim-btn.ghost:hover{color:var(--text);background:var(--surface2);}
.nim-btn.danger-ghost{border:0;background:transparent;}
.nim-chip{border:0;background:var(--surface);}
.nim-chip.on{background:var(--accent);}
/* 输入框 */
.nim-input{background:var(--surface2);border:1px solid transparent;}
.nim-input:focus{border-color:var(--accent);box-shadow:none;}
.nim-search-in{background:var(--surface);border:0;}
.nim-search-in:focus-within{box-shadow:0 0 0 1.5px var(--accent);}
.nim-field>label{font-weight:500;}
.nim-switch{border:0;background:#33343c;}
/* 处理页 */
.nim-col{border:0;}
.nim-col-head{border-bottom:1px solid var(--line);}
.nim-layer.sel{background:var(--surface2);box-shadow:inset 3px 0 0 var(--accent);}
.nim-runbox .nim-fold{border:0;}
.nim-pre{background:var(--bg);border:0;}
/* 底栏 */
.nim-footer{background:var(--bg);border-top:1px solid var(--line);}
.nim-bar{height:4px;}
.nim-bar-fill{background:var(--accent);}
.is-running .nim-bar-fill{background-image:none;background:var(--accent);animation:none;}
.nim-status{color:var(--accent);}
/* 弹层 */
.nim-sheet{background:rgba(0,0,0,.55);}
.nim-sheet-box{border:0;background:var(--bg);box-shadow:0 -10px 40px rgba(0,0,0,.4);}
.nim-hit{border:0;background:var(--surface);}
.nim-hit:hover{background:var(--surface2);}
.nim-seg{border:0;}
.nim-map-vol,.nim-vol-card{border:0;}
.nim-vol-card.on{box-shadow:inset 0 0 0 1.5px var(--accent);}
.nim-pr{border:0;}
.nim-alert.warn{border:0;}.nim-alert.danger{border:0;}.nim-alert.ok{border:0;}
.nim-alert:not(.ok):not(.warn):not(.danger){border:0;}
/* 设置页：列表 → 二级页 */
.nim-set-search{margin-bottom:4px;}
.nim-set-results{display:flex;flex-direction:column;gap:6px;}
.nim-set-results[hidden]{display:none;}
.nim-panel[data-panel="settings"]{gap:0;}
.nim-panel[data-panel="settings"]>.nim-set-search{margin-bottom:6px;}
.nim-set-gtitle{font-size:12px;font-weight:600;color:var(--muted);padding:14px 4px 6px;}
.nim-set-list{display:flex;flex-direction:column;border-radius:14px;overflow:hidden;background:var(--surface);}
.nim-set-list>details.nim-card{border-radius:0;background:transparent;}
.nim-set-list>details.nim-card+details.nim-card{border-top:1px solid var(--line);}
.nim-set-list>details.nim-card>summary{min-height:58px;}
.nim-set-list>details.nim-card>summary .nim-chev{transform:rotate(-45deg);}
.nim-panel[data-panel="settings"].searching>.nim-set-gtitle,.nim-panel[data-panel="settings"].searching>.nim-set-list{display:none;}
.nim-panel[data-panel="settings"].sub>.nim-set-gtitle,.nim-panel[data-panel="settings"].sub>.nim-set-search,.nim-panel[data-panel="settings"].sub>.nim-set-results,.nim-panel[data-panel="settings"].sub .nim-set-list>details.nim-card:not([open]){display:none;}
.nim-panel[data-panel="settings"].sub>.nim-set-list:not(:has(details[open])){display:none;}
.nim-panel[data-panel="settings"].sub .nim-set-list{overflow:visible;background:transparent;border-radius:0;margin:-16px -16px 0;}
.nim-panel[data-panel="settings"].sub .nim-set-list>details.nim-card[open]>summary{position:sticky;top:-16px;z-index:5;background:var(--bg);min-height:52px;padding:10px 16px;justify-content:flex-start;gap:12px;border-bottom:1px solid var(--line);}
.nim-panel[data-panel="settings"].sub .nim-set-list>details.nim-card[open]>summary .nim-chev{order:-1;transform:rotate(135deg);margin:0 4px 0 6px;border-color:var(--accent);}
.nim-panel[data-panel="settings"].sub .nim-set-list>details.nim-card[open]>summary .nim-card-desc{display:none;}
.nim-panel[data-panel="settings"].sub .nim-set-list>details.nim-card[open]>.nim-card-body{padding:16px;}
.nim-modal [hidden]{display:none !important;}
.nim-card-body>.nim-field+.nim-field,.nim-card-body>.nim-field+.nim-grid,.nim-card-body>.nim-grid+.nim-field,.nim-card-body>.nim-row+.nim-field{margin-top:14px;}
#nim-modal .nim-footer-map{display:none;}
#nim-modal.on-map .nim-footer-map{display:flex;}
#nim-modal.on-map .nim-footer-main{display:none;}
.nim-mt{margin-top:8px;}
.nim-subfold{margin:14px 0;}
.nim-map-overall{padding:12px 14px;border-radius:12px;background:var(--bg2, rgba(127,127,127,.08));line-height:1.65;font-size:14px;}
.nim-map-overall ul{margin:4px 0 8px;padding-left:18px;}
.nim-sugg-fb{margin-top:8px;font-size:13px;}
.nim-sugg-foot{margin:6px 0 14px;align-items:center;}
.nim-map-brief{padding:0 14px 12px 50px;font-size:13px;line-height:1.6;color:var(--muted);cursor:pointer;}
.nim-map-nav{justify-content:space-between;margin-top:6px;}
.nim-subfold textarea.nim-textarea{min-height:84px;}
.nim-subfold>summary{font-size:13px;color:var(--muted);cursor:pointer;padding:4px 0;}
.nim-subfold[open]>summary{margin-bottom:10px;}
.nim-linkbtn{border:0;background:none;padding:0;color:var(--accent);font:inherit;cursor:pointer;text-decoration:underline;}
.nim-map-live{display:flex;flex-direction:column;gap:6px;margin-top:6px;}
.nim-live-item{background:var(--bg);border-radius:10px;padding:8px 10px;cursor:pointer;}
.nim-lv-box{height:92%;}
.nim-lv-text{flex:1;min-height:0;overflow-y:auto;margin:0;padding:14px 16px;white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.7;-webkit-overflow-scrolling:touch;}
#nim-stream{cursor:pointer;}
.nim-live-head{display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;margin-bottom:4px;}
.nim-live-head span{font-weight:400;color:var(--accent);font-variant-numeric:tabular-nums;}
.nim-live-item.done .nim-live-head span{color:var(--ok);}
.nim-live-text{height:4.8em;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end;font-size:12px;line-height:1.6;color:var(--muted);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all;}
.nim-live-item.done .nim-live-text{height:3.2em;}
.nim-tools-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;}
.nim-map-tools .nim-row{margin-top:4px;}
.nim-col-head{display:flex;align-items:center;justify-content:space-between;}
@media (max-width:760px){
  .nim-header{padding:8px 8px 8px 16px;padding-top:max(8px,env(safe-area-inset-top));}
  .nim-tabs{background:var(--bg);border-top:1px solid var(--line);padding-top:2px;}
  .nim-tab{min-height:54px;gap:3px;color:var(--muted);}
  .nim-tab.active{background:transparent;color:var(--accent);}
  .nim-tab-ico{font-size:0;}
  .nim-body{padding:12px;}
  .nim-panel[data-panel="settings"].sub .nim-set-list{margin:-12px -12px 0;}
  .nim-panel[data-panel="settings"].sub .nim-set-list>details.nim-card[open]>summary{top:-12px;}
  .nim-footer{background:var(--bg);}
}
/* ===== 1.6 新界面：深色底、薄荷绿主色、手机上按钮够大 ===== */
.nim-modal{--bg:#0f1115;--surface:#171a20;--surface2:#1f232b;--line:#262b34;--line2:#343a46;--text:#eef0f4;--muted:#a3aab8;--faint:#8a92a1;--accent:#62d6b5;--accent2:#62d6b5;--ink:#08231c;--ok:#62d6b5;--warn:#f2b65a;--bad:#f58c82;--info:#86b4ff;}
.nim-btn{border-radius:12px;}
.nim-btn:hover{background:#272c36;}
.nim-btn.primary{background:var(--accent);color:var(--ink);font-weight:700;}
.nim-btn.primary:hover{background:#7be0c3;}
.nim-btn.danger-ghost{color:var(--bad);}
.nim-chip{border:1px solid var(--line2);background:transparent;color:var(--muted);font-family:inherit;white-space:nowrap;}
.nim-chip.on{background:var(--accent);border-color:var(--accent);color:var(--ink);font-weight:700;}
.nim-chip-n{opacity:.8;font-variant-numeric:tabular-nums;}
.nim-badge{color:#2a1c02;}
.nim-switch{background:#4a5160;}
.nim-check input:checked+.nim-switch,.nim-pr-toggle input:checked+.nim-switch{background:#2f9d80;}
.nim-pr-tag.is-depth{color:var(--accent);}
.nim-status,.nim-live{color:var(--accent);}
.nim-live:empty{display:none;}
.nim-card,.nim-res-list,.nim-set-list,.nim-col{border:1px solid var(--line);border-radius:18px;}
.nim-set-list>details.nim-card{border:0;}
.nim-input{border-radius:12px;}
.nim-head-back{margin-right:-4px;}
.nim-header{gap:8px;}
.nim-brand{flex:1;}
/* 设置里的一项：名字一行，说明另起一行 */
.nim-field>label{font-size:14px;color:var(--text);}
.nim-field>label .nim-hint{flex-basis:100%;font-size:12px;color:var(--muted);opacity:1;line-height:1.5;}
.nim-field>.nim-hint{font-size:12px;}
.nim-check{flex-direction:row-reverse;justify-content:space-between;gap:12px;min-height:44px;font-size:14px;}
.nim-check>span:not(.nim-switch){flex:1;min-width:0;}
.nim-check .nim-hint{font-size:12px;opacity:1;line-height:1.5;}
.nim-hl{background:#1d3a33;color:#b9f0df;}
.nim-hl.cur{background:#2f9d80;color:#fff;outline:2px solid var(--accent);}
#nim-modal:not(.on-run) .nim-footer-main{display:none;}
.is-running .nim-tab[data-tab="run"] .nim-tab-lbl::after{content:'';display:inline-block;width:6px;height:6px;margin-left:5px;border-radius:50%;background:var(--accent);vertical-align:middle;animation:nimPulse 1s infinite;}
/* 总览 */
.nim-panel[data-panel="file"] .nim-drop.has-file{order:20;justify-content:center;border:1px solid var(--line2);background:transparent;min-height:48px;padding:10px 14px;}
.nim-panel[data-panel="file"] .nim-drop.has-file .nim-drop-icon{display:none;}
.nim-file-update{order:19;margin-top:0;padding:12px 14px;border:1px solid var(--line);border-radius:16px;background:var(--surface);}
.nim-file-update .nim-muted{flex-basis:100%;}
.nim-hero{display:flex;flex-direction:column;gap:14px;padding:16px;border:1px solid var(--line);border-radius:20px;background:var(--surface);}
.nim-hero-top{display:flex;align-items:center;gap:14px;}
.nim-ring{--p:0;position:relative;flex:none;width:76px;height:76px;border-radius:50%;display:grid;place-items:center;background:conic-gradient(var(--accent) calc(var(--p) * 1%),var(--surface2) 0);}
.nim-ring::before{content:'';position:absolute;inset:7px;border-radius:50%;background:var(--surface);}
.nim-ring span{position:relative;font-size:20px;font-weight:700;font-variant-numeric:tabular-nums;}
.nim-ring small{font-size:11px;font-weight:500;color:var(--muted);margin-left:1px;}
.nim-hero-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.nim-hero-status{font-size:17px;font-weight:700;line-height:1.35;}
.nim-hero-sub{font-size:13px;color:var(--muted);}
.nim-hero-sub.nim-live{color:var(--accent);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nim-hero-acts{display:flex;gap:8px;flex-wrap:wrap;}
.nim-hero-acts .nim-btn{flex:1 1 auto;min-height:46px;}
.nim-hero-acts .nim-btn.primary{flex:1 1 100%;min-height:50px;font-size:16px;}
.nim-inbox{display:flex;flex-direction:column;gap:8px;}
.nim-inbox:empty{display:none;}
.nim-inbox-list{display:flex;flex-direction:column;border:1px solid var(--line);border-radius:18px;background:var(--surface);overflow:hidden;}
.nim-inbox-item{display:flex;align-items:center;gap:12px;width:100%;min-height:58px;padding:11px 16px;border:0;border-top:1px solid var(--line);background:transparent;color:var(--text);font:inherit;text-align:left;cursor:pointer;}
.nim-inbox-item:first-child{border-top:0;}
.nim-inbox-item:hover{background:var(--surface2);}
.nim-inbox-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--info);}
.nim-inbox-item.warn .nim-inbox-dot{background:var(--warn);}
.nim-inbox-item.bad .nim-inbox-dot{background:var(--bad);}
.nim-inbox-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.nim-inbox-main b{font-size:15px;font-weight:500;}
.nim-inbox-main .nim-muted{line-height:1.5;}
.nim-res{padding:12px 16px;}
.nim-res-title{font-size:15px;font-weight:500;}
.nim-res.ok .nim-res-state{color:var(--muted);}
.nim-sum-mark{flex:none;width:22px;text-align:center;color:var(--faint);font-weight:700;}
.nim-res.ok .nim-sum-mark{color:var(--accent);}
.nim-export-sum .nim-res{flex-wrap:nowrap;}
/* 处理：分层列表 */
.nim-runbox{display:flex;flex-direction:column;gap:10px;}
.nim-run-tools{display:grid;grid-template-columns:1fr 1fr;gap:8px;}
.nim-run-tools>.nim-fold{margin-top:0;min-width:0;border:1px solid var(--line) !important;}
.nim-run-tools>.nim-fold[open]{grid-column:1/-1;}
.nim-run-tools>.nim-fold>summary{min-height:28px;display:flex;align-items:center;}
.nim-runbox.detail-open>.nim-run-tools{display:none;}
.nim-col-foot{display:flex;justify-content:center;padding:6px 10px 10px;border-top:1px solid var(--line);}
.nim-panel[data-panel="settings"].sub .nim-set-list>details.nim-card[open]>summary{display:none !important;}
.nim-col-head{gap:8px;padding:10px 12px;}
.nim-layer-filters{flex:1;min-width:0;display:flex;gap:6px;overflow-x:auto;scrollbar-width:none;}
.nim-layer-filters::-webkit-scrollbar{display:none;}
.nim-layer-filters .nim-chip{flex:none;}
.nim-layer{gap:12px;padding:10px 12px;min-height:56px;border-radius:12px;}
.nim-layer-no{min-width:30px;text-align:right;font-size:13px;}
.nim-layer-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;}
.nim-layer-title{flex:none;font-size:15px;}
.nim-layer-sub{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--muted);}
.nim-layer-chars{min-width:0;font-size:12px;text-align:left;}
.nim-layer.is-todo .nim-layer-title{color:var(--muted);}
.nim-layer.is-review .nim-layer-st{color:var(--warn);}
.nim-layer.is-failed .nim-layer-st{color:var(--bad);}
.nim-layer.is-running .nim-layer-st{color:var(--info);}
.nim-dot{width:10px;height:10px;background:#3a414d;}
.nim-dot.running{background:var(--info);}
.nim-review-card{display:flex;align-items:center;gap:12px;margin:4px 4px 8px;padding:12px 14px;border-radius:14px;background:#241f14;border:1px solid #5a4a22;}
.nim-review-card-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.nim-review-card-main b{font-size:15px;color:var(--warn);}
.nim-review-card-main .nim-muted{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
/* 单层审阅 */
.nim-detail{padding:0;display:flex;flex-direction:column;}
.nim-dhead{display:flex;align-items:center;gap:4px;padding:10px 10px 4px 14px;}
.nim-dback{display:none;}
.nim-dhead-main{flex:1;min-width:0;}
.nim-detail-title{display:flex;align-items:center;gap:8px;font-size:17px;font-weight:700;}
.nim-st-chip{font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:var(--surface2);color:var(--muted);white-space:nowrap;}
.nim-st-chip.is-done{background:#14201c;color:var(--accent);}
.nim-st-chip.is-review{background:#241f14;color:var(--warn);}
.nim-st-chip.is-failed{color:var(--bad);}
.nim-st-chip.is-running{color:var(--info);}
.nim-dtokens{padding:0 14px 4px;}
.nim-drun{display:flex;align-items:center;gap:8px;margin:4px 12px 0;padding:6px 6px 6px 12px;border-radius:12px;background:var(--bg);border:1px solid var(--line);font-size:13px;}
.nim-drun .nim-live{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nim-drun .nim-live:empty{display:block;}
.nim-drun .nim-live:empty::before{content:'正在处理…';}
.nim-dtabs{display:flex;gap:4px;margin:8px 12px 0;padding:4px;border-radius:14px;background:var(--bg);border:1px solid var(--line);}
.nim-dtab{flex:1;min-width:0;min-height:40px;padding:0 4px;border:0;border-radius:10px;background:transparent;color:var(--muted);font:inherit;font-size:14px;font-weight:500;white-space:nowrap;cursor:pointer;}
.nim-dtab.on{background:var(--surface2);color:var(--text);}
.nim-dpanes{flex:1;padding:12px 14px 20px;min-width:0;}
.nim-dpane{display:none;}
.nim-dpanes[data-dtab-cur="body"]>[data-dpane="body"],.nim-dpanes[data-dtab-cur="changes"]>[data-dpane="changes"],.nim-dpanes[data-dtab-cur="wb"]>[data-dpane="wb"],.nim-dpanes[data-dtab-cur="more"]>[data-dpane="more"]{display:block;}
.nim-dpane>.nim-sub:first-child,.nim-dpane>.nim-fold:first-child{margin-top:0;}
.nim-read-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:2px 0 6px;}
.nim-pre.nim-read{max-height:none;overflow:visible;padding:2px 0;border:0;background:transparent;font-family:inherit;font-size:15px;line-height:1.85;}
.nim-hl-nav{position:sticky;bottom:calc(var(--dock-h, 0px) + 12px);z-index:3;display:flex;align-items:center;gap:6px;width:max-content;max-width:100%;margin:10px auto 0;padding:4px;border-radius:999px;background:var(--surface2);border:1px solid var(--line2);box-shadow:0 6px 20px rgba(0,0,0,.45);font-size:13px;}
.nim-hl-nav .nim-icon-btn{width:40px;height:40px;border-radius:50%;color:var(--text);font-size:16px;}
.nim-chg-list{display:flex;flex-direction:column;gap:8px;}
.nim-chg{padding:10px 12px;border-radius:12px;background:var(--bg);border:1px solid var(--line);}
.nim-chg.bad{border-color:#5a4a22;background:#241f14;}
.nim-chg-where{font-size:12px;color:var(--muted);margin-bottom:4px;word-break:break-word;}
.nim-chg-why{color:var(--warn);}
.nim-chg-text{font-size:14px;line-height:1.7;color:#b9f0df;white-space:pre-wrap;word-break:break-word;user-select:text;-webkit-user-select:text;}
.nim-chg .nim-row{margin-top:8px;}
.nim-dpane .nim-fold{border:1px solid var(--line);border-radius:14px;padding:4px 12px;background:var(--bg);}
.nim-dpane .nim-fold .nim-fold{background:transparent;}
.nim-dpane .nim-fold>summary{min-height:40px;display:flex;align-items:center;gap:6px;font-size:14px;color:var(--text);font-weight:500;}
.nim-dpane .nim-fold[open]{padding-bottom:12px;}
.nim-more-danger{display:flex;flex-direction:column;align-items:flex-start;gap:8px;margin-top:16px;padding-top:14px;border-top:1px solid var(--line);}
.nim-dock{position:sticky;bottom:0;z-index:4;display:flex;flex-direction:column;gap:8px;padding:10px 12px;background:var(--surface);border-top:1px solid var(--line2);box-shadow:0 -10px 24px rgba(0,0,0,.3);}
.nim-dock-fb{display:flex;gap:8px;align-items:flex-end;}
.nim-dock-fb textarea{flex:1;min-width:0;min-height:44px;max-height:132px;resize:none;line-height:1.5;}
.nim-dock-fb .nim-btn{flex:none;min-height:44px;}
.nim-dock-acts{display:flex;gap:8px;align-items:center;}
.nim-dock-acts .nim-btn{min-height:44px;max-width:46%;overflow:hidden;text-overflow:ellipsis;}
.nim-dock-main{flex:1;max-width:none !important;}
.nim-dock-tip{flex:1;text-align:right;}
/* 设置首页 */
.nim-set-tasks{display:flex;flex-direction:column;}
.nim-task-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;}
.nim-task{display:flex;flex-direction:column;gap:3px;min-height:64px;padding:12px 14px;border-radius:16px;border:1px solid var(--line);background:var(--surface);color:var(--text);font:inherit;text-align:left;cursor:pointer;}
.nim-task:hover{border-color:var(--line2);background:var(--surface2);}
.nim-task-want{font-size:14px;font-weight:500;line-height:1.4;}
.nim-set-gtitle{font-size:14px;font-weight:700;color:var(--text);}
.nim-set-alltitle{display:flex;align-items:baseline;justify-content:space-between;gap:8px;}
.nim-set-alltitle .nim-muted{font-weight:400;}
.nim-search-in{min-height:48px;border-radius:16px;border:1px solid var(--line2);padding:0 14px;gap:10px;}
.nim-search-in:focus-within{border-color:var(--accent);box-shadow:none;}
.nim-search-in input{font-size:16px;}
.nim-card-head{flex:1;min-width:0;}
.nim-set-list .nim-card-desc{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nim-chg-badge{flex:none;font-size:11px;font-weight:700;color:var(--ink);background:var(--accent);border-radius:6px;padding:1px 6px;white-space:nowrap;}
.nim-panel[data-panel="settings"].sub .nim-chg-badge{display:none;}
.nim-panel[data-panel="settings"].searching>.nim-set-tasks,.nim-panel[data-panel="settings"].sub>.nim-set-tasks{display:none;}
.nim-panel[data-panel="settings"].sub .nim-set-list{border:0;}
.nim-set-results{gap:10px;}
.nim-sr{display:flex;flex-direction:column;gap:6px;padding:12px 16px;border:1px solid var(--line);border-radius:18px;background:var(--surface);}
.nim-sr-where{font-size:12px;color:var(--faint);}
.nim-sr-list{display:flex;flex-direction:column;border:1px solid var(--line);border-radius:18px;background:var(--surface);overflow:hidden;}
.nim-sr-go{flex-direction:row;align-items:center;gap:12px;min-height:56px;padding:10px 16px;border-radius:0;border-top:1px solid var(--line);background:transparent;}
.nim-sr-go:first-child{border-top:0;}
.nim-sr-go-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.nim-sr-go-main b{font-size:15px;font-weight:500;}
.nim-sr-go-act{flex:none;color:var(--accent);font-size:13px;}
.nim-adv{margin-top:14px;border:1px solid var(--line);border-radius:14px;background:var(--bg);}
.nim-adv>summary{list-style:none;display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:48px;padding:10px 14px;cursor:pointer;}
.nim-adv>summary::-webkit-details-marker{display:none;}
.nim-adv>summary b{display:block;font-size:14px;font-weight:500;}
.nim-adv-names{display:block;font-size:12px;color:var(--muted);line-height:1.5;}
.nim-adv[open]>summary .nim-chev{transform:rotate(225deg);}
.nim-adv>.nim-grid{padding:6px 14px 14px;}
.nim-calc{grid-column:1/-1;padding:8px 12px;border-radius:10px;background:#14201c;color:var(--accent);font-size:13px;line-height:1.5;}
.nim-segc{display:flex;gap:4px;padding:4px;border-radius:14px;background:var(--bg);border:1px solid var(--line);}
.nim-segc button{flex:1;min-width:0;min-height:40px;padding:0 4px;border:0;border-radius:10px;background:transparent;color:var(--muted);font:inherit;font-size:14px;white-space:nowrap;cursor:pointer;}
.nim-segc button.on{background:var(--accent);color:var(--ink);font-weight:700;}
.nim-seg-src{display:none;}
.nim-seg-exp{margin-top:6px;}
.nim-seg-exp:empty{display:none;}
.nim-dhead .nim-icon-btn[data-layer-nav]{font-size:22px;color:var(--text);}
@media (min-width:761px){
  .nim-detail{max-height:calc(min(900px,100dvh - 48px) - 300px);min-height:320px;}
  .nim-layers{max-height:calc(min(900px,100dvh - 48px) - 396px);min-height:224px;}
}
.nim-reset-all{justify-content:center;margin-top:18px;}
.nim-wr-scope{position:sticky;top:-14px;z-index:2;margin:-14px -16px 0;padding:12px 16px 10px;background:var(--bg);border-bottom:1px solid var(--line);}
.nim-wr-chips{display:flex;flex-wrap:wrap;gap:6px;}
.nim-wr-pick{display:flex;gap:10px;align-items:flex-start;cursor:pointer;}
.nim-wr-pick input{flex:none;width:20px;height:20px;margin-top:2px;accent-color:var(--accent);}
.nim-wr-pick .nim-cl-chap{display:block;}
.nim-wr-line{display:block;}
.nim-wr-hit.off .nim-wr-line{opacity:.45;}
.nim-wr-hit.off .nim-wr-to{display:none;}
.nim-wr-tools{margin:6px 0;}
.nim-chip:disabled{opacity:.4;cursor:default;}
/* 导入酒馆 */
.nim-exp-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:0 4px;}
.nim-exp-head h2{margin:0;font-size:19px;font-weight:700;}
.nim-exp-head .nim-linkbtn{color:var(--muted);text-decoration:none;font-size:13px;min-height:44px;padding:0 4px;}
.nim-exp-cardrow{display:flex;gap:14px;align-items:flex-start;}
.nim-avatar{flex:none;position:relative;width:84px;height:112px;border-radius:14px;border:1.5px dashed var(--line2);background:var(--surface2);display:grid;place-items:center;overflow:hidden;cursor:pointer;color:var(--muted);font-size:12px;line-height:1.5;text-align:center;}
.nim-avatar:hover{border-color:var(--accent);}
.nim-avatar img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;}
.nim-avatar:has(img:not([hidden])){border-style:solid;}
.nim-exp-names{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px;}
.nim-avatar-acts{margin-top:0;}
.nim-export-sum .nim-sum-row{width:100%;min-height:58px;gap:10px;border:0;border-top:1px solid var(--line);background:transparent;color:var(--text);font:inherit;text-align:left;}
.nim-export-sum .nim-sum-row:first-child{border-top:0;}
.nim-export-sum button.nim-sum-row{cursor:pointer;}
.nim-export-sum button.nim-sum-row:hover{background:var(--surface2);}
.nim-sum-k{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.nim-sum-k b{font-size:15px;font-weight:500;}
.nim-sum-sub{font-size:12px;color:var(--muted);}
.nim-sum-sub.warn{color:var(--warn);}
.nim-sum-v{flex:none;max-width:62%;text-align:right;font-size:14px;color:var(--muted);font-variant-numeric:tabular-nums;}
.nim-sum-v.act{color:var(--accent);}
.nim-carry-card>summary{min-height:58px;}
.nim-carry-card .nim-card-body{display:flex;flex-direction:column;gap:10px;}
.nim-carry-card .nim-row{margin-top:0;}
.nim-last-import{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border-radius:14px;background:#14201c;border:1px solid #1d3a33;font-size:13px;line-height:1.6;}
.nim-last-import.warn{background:#241f14;border-color:#5a4a22;}
.nim-last-mark{flex:none;color:var(--accent);font-weight:700;}
.nim-last-import.warn .nim-last-mark{color:var(--warn);}
#nim-modal .nim-footer-export{display:none;flex-direction:column;align-items:stretch;gap:6px;}
#nim-modal.on-export .nim-footer-export{display:flex;}
.nim-footer-export .nim-btn.block{margin-top:0;min-height:52px;font-size:16px;}
.nim-footer-export .nim-center{margin-top:0;}
/* 剧情地图：全书色块 */
.nim-strip-box{display:flex;flex-direction:column;gap:10px;padding:12px 14px;border:1px solid var(--line);border-radius:18px;background:var(--surface);}
.nim-strip-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:14px;}
.nim-strip{display:grid;grid-template-columns:repeat(auto-fill,minmax(16px,1fr));gap:4px;}
.nim-strip.dense{grid-template-columns:repeat(auto-fill,minmax(9px,1fr));gap:2px;}
.nim-cell{aspect-ratio:1;min-width:0;padding:0;border:0;border-radius:4px;background:#2a303a;cursor:pointer;}
.nim-strip.dense .nim-cell{border-radius:2px;}
.nim-cell.done{background:#2f9d80;}
.nim-cell.tox{background:var(--bad);}
.nim-cell.plan{background:var(--warn);}
.nim-cell.cur{outline:2px solid #fff;outline-offset:1px;}
.nim-strip-legend{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12px;color:var(--muted);}
.nim-strip-lg{display:inline-flex;align-items:center;gap:5px;}
.nim-strip-lg i.nim-cell{display:inline-block;width:10px;height:10px;cursor:default;}
.nim-map-filters{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;}
.nim-map-filters::-webkit-scrollbar{display:none;}
.nim-map-filters>*{flex:none !important;}
@media (max-width:760px){
  .nim-header{padding:8px 6px 8px 14px;padding-top:max(8px,env(safe-area-inset-top));}
  .nim-icon-btn{width:44px;height:44px;border-radius:14px;}
  .nim-tabs{grid-template-columns:repeat(4,1fr);}
  .nim-tab{min-height:56px;font-size:12px;}
  .nim-tab.active{color:var(--accent);}
  .nim-btn{min-height:44px;}
  .nim-btn.sm{min-height:40px;}
  .nim-btn.xs{min-height:32px;padding:2px 10px;}
  .nim-chip{min-height:36px;padding:6px 12px;font-size:13px;}
  .nim-switch{width:46px;height:26px;}
  .nim-switch::after{top:3px;left:3px;width:20px;height:20px;}
  .nim-check input:checked+.nim-switch::after,.nim-pr-toggle input:checked+.nim-switch::after{transform:translateX(20px);}
  #nim-modal.on-settings .nim-tabs{display:none;}
  #nim-modal.on-settings .nim-header{padding-left:6px;}
  /* 单层审阅占满一屏：只留它自己的标题和底部操作 */
  #nim-modal.on-run.in-detail .nim-tabs,#nim-modal.on-run.in-detail .nim-footer-main,#nim-modal.on-run.in-detail .nim-header{display:none;}
  #nim-modal.on-run.in-detail .nim-body{padding:0;}
  #nim-modal.on-run.in-detail .nim-runbox{gap:0;}
  .nim-runbox.detail-open .nim-col-wide{overflow:visible;border:0;border-radius:0;background:var(--bg);}
  .nim-runbox.detail-open .nim-detail{overflow:visible;min-height:100dvh;}
  .nim-dhead{padding:8px 6px 4px;padding-top:max(8px,env(safe-area-inset-top));position:sticky;top:0;z-index:5;background:var(--bg);}
  .nim-dback{display:inline-grid;}
  .nim-dock{padding-bottom:max(10px,env(safe-area-inset-bottom));}
  .nim-dock-fb textarea{font-size:16px;}
  .nim-col{border-radius:18px;}
  .nim-layers{padding:4px;}
  .nim-footer-main{padding:10px 12px;}
}
`;

    function bind() {
        const on = (id, ev, fn) => {
            const el = $(id);
            if (el) el.addEventListener(ev, fn);
        };
        const onFile = (id, fn) =>
            on(id, 'change', async (ev) => {
                const files = Array.from(ev.target.files || []);
                ev.target.value = '';
                if (files.length > 1 && ev.target.multiple) {
                    const pick = await pickVolumes(files, ev.target.closest('.nim-modal'));
                    if (pick) fn(pick);
                } else if (files[0]) fn(files[0]);
            });
        on('nim-close', 'click', () => hub.close());
        on('nim-shelf-btn', 'click', () => hub.showShelf());
        on('nim-book-switch', 'click', (ev) => {
            ev.stopPropagation();
            toggleBookMenu();
        });
        on('nim-book-menu', 'click', (ev) => {
            ev.stopPropagation();
            const b = ev.target.closest('[data-book]');
            if (ev.target.closest('[data-book-shelf]')) return hub.showShelf();
            if (!b) return;
            closeBookMenu();
            if (b.dataset.book !== ctx.id) hub.openBook(b.dataset.book);
        });
        // 点菜单外面的任何地方：收起菜单
        on('nim-modal', 'click', closeBookMenu);
        on('nim-set-maxrun', 'click', (ev) => {
            const b = ev.target.closest('[data-maxrun]');
            if (!b) return;
            hub.setMaxRun(hub.maxRun() + Number(b.dataset.maxrun));
            renderSetHub();
        });
        on('nim-bg-strip', 'click', (ev) => {
            const b = ev.target.closest('[data-book]');
            if (b) hub.openBook(b.dataset.book);
        });
        on('nim-set-copy', 'click', async () => {
            const sel = $('nim-set-copy-from');
            const id = sel && sel.value;
            if (!id) return toast('先选要从哪本小说抄设置', 'info');
            if (!confirm('把那本小说的设置抄到这本？这本现在的改写要求、主角称呼、分类这些会被换掉（接口和模型本来就是共用的，不受影响）；已经处理好的层不变。')) return;
            const from = await hub.bookSettings(id);
            if (!from) return toast('读不到那本小说的设置', 'error');
            applyBookSettings(from);
            toast('设置已抄过来', 'success');
        });
        on('nim-head-back', 'click', settingsBack);
        document.querySelector('#nim-modal [data-panel="file"]').addEventListener('click', onHomeClick);
        bindPreset();
        bindCategories();
        bindStWorlds();
        renderStWorlds();
        onFile('nim-preset-file', onPresetFile);
        $('nim-pe').addEventListener('click', (ev) => {
            const b = ev.target.closest('[data-pe]');
            if (!b) return;
            if (b.dataset.pe === 'save') closePresetEdit(true);
            else if (b.dataset.pe === 'remove') {
                if (confirm('删除这个条目？')) removePresetEditing();
            } else closePresetEdit(false);
        });
        on('nim-pe-pos', 'change', () => ($('nim-pe-depthrow').hidden = $('nim-pe-pos').value !== 'depth'));
        on('nim-layer-filters', 'click', (ev) => {
            const b = ev.target.closest('[data-layer-filter]');
            if (!b) return;
            State.layerFilter = b.dataset.layerFilter;
            renderLayers();
        });
        document.querySelectorAll('#nim-modal .nim-tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
        onFile('nim-file', onNovelFile);
        onFile('nim-file-new', (f) => onNovelUpdate(f));
        onFile('nim-file-chap', (f) => onNovelUpdate(f, { onlyNew: true }));
        const drop = $('nim-drop');
        ['dragenter', 'dragover'].forEach((t) =>
            drop.addEventListener(t, (ev) => {
                ev.preventDefault();
                drop.classList.add('over');
            }),
        );
        ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
        drop.addEventListener('drop', async (ev) => {
            ev.preventDefault();
            const files = Array.from((ev.dataTransfer && ev.dataTransfer.files) || []);
            if (files.length > 1) {
                const pick = await pickVolumes(files, drop.closest('.nim-modal'));
                if (pick) onNovelFile(pick);
            } else if (files[0]) onNovelFile(files[0]);
        });
        onFile('nim-tpl', onTemplateFile);
        onFile('nim-tpl2', onTemplateFile);
        onFile('nim-seed-wb', onWorldbookFile);
        onFile('nim-gloss-file', onGlossaryFile);
        onFile('nim-cmp-file', onCompareFile);
        on('nim-cmp-clear', 'click', clearCompare);
        on('nim-cmp-view', 'click', openCompareView);
        onFile('nim-cfg-import', importConfig);
        onFile('nim-task-import', importTask);
        on('nim-prepare', 'click', prepareLayers);
        on('nim-cleanlog', 'click', openCleanLog);
        on('nim-cleanlog2', 'click', openCleanLog);
        document.querySelector('#nim-modal [data-panel="settings"]').addEventListener('change', (ev) => {
            const t = ev.target;
            if (!t.dataset.mapSet) return;
            State.settings[t.dataset.mapSet] = t.type === 'number' ? Number(t.value) : t.dataset.mapSet === 'mapTemplates' ? t.value.split('\n').map((x) => x.trim()).filter(Boolean) : t.value;
            saveSettings();
            renderSetHub();
        });
        $('nim-file-stats').addEventListener('click', (ev) => {
            if (ev.target.closest('[data-cleanlog]')) openCleanLog();
        });
        $('nim-cl').addEventListener('click', async (ev) => {
            const keep = ev.target.closest('[data-keep]');
            if (keep) {
                const text = clUi.items[Number(keep.dataset.keep)];
                toggleCleanKeep(text);
                // 同一段可能在几个地方出现（例如连带删掉的那行），按钮一起更新
                $('nim-cl-body')
                    .querySelectorAll('[data-keep]')
                    .forEach((b) => {
                        const on = isCleanKept(clUi.items[Number(b.dataset.keep)]);
                        b.classList.toggle('is-on', on);
                        b.textContent = on ? '已保留' : '保留';
                    });
                renderCleanFoot();
            } else if (ev.target.closest('[data-cl="relayer"]')) {
                $('nim-cl').hidden = true;
                clUi.changed = false;
                await prepareLayers();
            } else if (ev.target === $('nim-cl') || ev.target.closest('[data-cl="close"]')) $('nim-cl').hidden = true;
        });
        on('nim-tpl-live', 'click', templateFromPlugin);
        on('nim-tpl-live2', 'click', templateFromPlugin);
        on('nim-gloss-nt', 'click', glossaryFromTranslator);
        on('nim-gloss-edit', 'click', openGlossary);
        on('nim-gloss-edit2', 'click', openGlossary);
        bindGlossaryEdit();
        on('nim-ledger-edit', 'click', openLedger);
        on('nim-alias-edit', 'click', openAliases);
        on('nim-alias-edit2', 'click', openAliases);
        bindAliasEdit();
        on('nim-ledger-edit2', 'click', openLedger);
        bindLedgerEdit();
        bindMap();
        bindSource();
        bindLiveViewer();
        bindFind();
        document.querySelectorAll('#nim-modal [data-panel="settings"] .nim-set-list > details.nim-card').forEach((d) => d.addEventListener('toggle', () => syncSettingsPage(d)));
        let setT = 0;
        $('nim-set-q').addEventListener('input', () => {
            clearTimeout(setT);
            setT = setTimeout(renderSetSearch, 120);
        });
        $('nim-set-results').addEventListener('click', (ev) => {
            const ft = ev.target.closest('[data-feat]');
            if (!ft) return;
            const it = findUi.index[Number(ft.dataset.feat)];
            $('nim-set-q').value = '';
            renderSetSearch();
            if (it.action) it.action();
            else goToEl(it.el, it.tab);
        });
        document.querySelectorAll('#nim-modal [data-reset-group]').forEach((b) =>
            b.addEventListener('click', () => {
                const g = b.dataset.resetGroup;
                if (!confirm('这一页的设置全部恢复成默认？你改过的会丢掉。')) return;
                const d = defaultSettings();
                for (const f of FIELDS[g]) setPath(State.settings, f.key, JSON.parse(JSON.stringify(getPath(d, f.key) ?? null)));
                if (g === 'worldbook') State.settings.worldbookCategories = d.worldbookCategories;
                saveSettings();
                fillFields();
                renderModelPickers();
                renderCategories();
                collectFields();
                renderSetHub();
                renderAll();
                toast('这一页已恢复默认', 'success');
            }),
        );
        // 各处的「去某个设置」「打开搜索」「去某一页」
        $('nim-modal').addEventListener('click', (ev) => {
            const sg = ev.target.closest('[data-seg-for] button');
            if (sg) {
                const sel = $(sg.parentElement.dataset.segFor);
                if (sel && sel.value !== sg.dataset.v) {
                    sel.value = sg.dataset.v;
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                }
                return syncSegs();
            }
            const go = ev.target.closest('[data-goto]');
            if (go) {
                const el = $(go.dataset.goto);
                const panel = el && el.closest('.nim-panel');
                if (el && panel) goToEl(el, panel.dataset.panel);
                return;
            }
            const fo = ev.target.closest('[data-find-open]');
            // 在剧情地图页点搜索，默认搜大纲
            if (fo && !fo.closest('#nim-find')) return openFind(fo.dataset.findOpen === 'text' && State.tab === 'map' ? 'outline' : fo.dataset.findOpen, '');
            const tg = ev.target.closest('[data-tab-go]');
            if (tg && !tg.closest('#nim-find')) switchTab(tg.dataset.tabGo);
        });
        on('nim-preset-use', 'click', usePresetFromLibrary);
        on('nim-preset-save', 'click', savePresetToLibrary);
        on('nim-preset-libdel', 'click', deletePresetFromLibrary);
        on('nim-gloss-clear', 'click', () => setSeedGlossary([], '已清除初始术语表'));
        on('nim-clear-wb', 'click', () => {
            if (runningBlock('清除初始世界书')) return;
            State.seedWorldbook = null;
            if (State.engine) State.engine = rebuildEngineKeepResults();
            saveProgress();
            renderAll();
        });
        on('nim-start', 'click', () => {
            switchTab('run');
            start();
        });
        on('nim-pause', 'click', () => {
            if (State.engine) State.engine.pauseAfterCurrentLayer();
            log('这一层写完后会暂停');
        });
        on('nim-stop', 'click', stop);
        on('nim-cfg-export', 'click', exportConfig);
        on('nim-cfg-reset', 'click', () => {
            if (!confirm('把改写要求、剧情改写规则、世界书分类恢复成默认？')) return;
            const d = defaultSettings();
            for (const k of ['rewritePrompt', 'divergenceRules', 'divergenceDirection', 'worldbookCategories', 'adPatterns', 'chapterRegex']) State.settings[k] = d[k];
            saveSettings();
            fillFields();
            renderModelPickers();
            renderCategories();
        });
        on('nim-task-export', 'click', exportTask);
        on('nim-exportdir-pick', 'click', pickExportDir);
        on('nim-exportdir-clear', 'click', clearExportDir);
        on('nim-exportdir-save', 'click', saveServerRoot);
        renderExportDir();
        document.querySelectorAll('#nim-modal [data-reset]').forEach((b) =>
            b.addEventListener('click', (ev) => {
                ev.preventDefault();
                const key = b.dataset.reset;
                if (!confirm('恢复成默认内容？你改过的会丢掉。')) return;
                State.settings[key] = defaultSettings()[key];
                fillFields();
                renderModelPickers();
                collectFields();
                toast('已恢复默认', 'success');
            }),
        );
        on('nim-wr-apply', 'click', (ev) => {
            ev.preventDefault();
            const e = State.engine;
            if (!e) return toast('请先选择小说', 'warning');
            if (e.running) return toast('正在处理中，先暂停再替换', 'warning');
            collectFields();
            const text = State.settings.wordReplace || '';
            if (!C.parseWordReplace(text).length) return toast('还没填替换规则', 'warning');
            openReplacePreview(text);
        });
        $('nim-wr').addEventListener('change', (ev) => {
            const box = ev.target.closest('[data-wr-hit-box]');
            if (!box) return;
            const id = Number(box.dataset.wrHitBox);
            if (box.checked) wrUi.off.delete(id);
            else wrUi.off.add(id);
            renderReplacePreview();
        });
        $('nim-wr').addEventListener('click', (ev) => {
            const grp = ev.target.closest('[data-wr-group]');
            if (grp) {
                ev.preventDefault();
                const ri = Number(grp.dataset.wrGroup);
                for (const h of wrUi.hits) if (h.rule === ri && wrUi.scope.has(h.where)) grp.dataset.v === 'on' ? wrUi.off.delete(h.id) : wrUi.off.add(h.id);
                return renderReplacePreview();
            }
            const sc = ev.target.closest('[data-wr-scope]');
            if (sc) {
                const k = sc.dataset.wrScope;
                if (wrUi.scope.has(k)) wrUi.scope.delete(k);
                else wrUi.scope.add(k);
                return renderReplacePreview();
            }
            if (ev.target.closest('[data-wr="apply"]')) {
                const e = State.engine;
                $('nim-wr').hidden = true;
                if (!e || e.running) return toast('正在处理中，先暂停再替换', 'warning');
                if (e.editing && e.editing.size) return toast(`第 ${[...e.editing].map((x) => x + 1).join('、')} 层正在单独修改，等改完再替换`, 'warning');
                if (!wrUi.total) return;
                const part = C.REPLACE_SCOPES.filter((k) => wrUi.scope.has(k) && wrUi.hits.some((h) => h.where === k));
                const whole = !wrUi.hits.some((h) => !wrUi.scope.has(h.where));
                // 有单独取消的：按预览一处一处换，没选的（范围外的、取消的）跳过
                const skip = new Set(wrUi.hits.filter((h) => !wrUi.scope.has(h.where) || wrUi.off.has(h.id)).map((h) => h.id));
                const n = wrUi.off.size ? e.applyReplaceToResults(wrUi.text, null, { skip }) : e.applyReplaceToResults(wrUi.text, whole ? undefined : part);
                saveProgress();
                renderAll();
                toast(`已替换 ${wrUi.total} 处，涉及 ${n} 层`, 'success');
                log(`词语替换已写入 ${n} 层${whole ? '' : `（只换了${part.join('、')}）`}${wrUi.off.size ? `（单独取消了 ${wrUi.off.size} 处）` : ''}：${wrUi.summary}`);
            } else if (ev.target === $('nim-wr') || ev.target.closest('[data-wr="close"]')) $('nim-wr').hidden = true;
        });
        on('nim-preview', 'click', async () => {
            if (!State.engine) return toast('请先选择小说', 'warning');
            collectFields();
            if (State.settings.stWorldEnabled) await refreshStWorlds().catch((e) => toast(`读取酒馆世界书失败：${e.message}`, 'error'));
            const i = State.selected ?? State.engine.results.findIndex((r) => !r || r.status !== 'done');
            const req = State.engine.buildRequestFor(Math.max(0, i));
            $('nim-stream').textContent = req.messages.map((m) => `【${m.role}】\n${m.content}`).join('\n\n');
            $('nim-stream-box').open = true;
            switchTab('run');
        });
        on('nim-models', 'click', async () => {
            collectFields();
            try {
                const list = await fetchModels();
                State.settings.apiModels = [...new Set(list)].sort();
                saveSettings();
                renderModelPickers();
                toast(`拉到 ${list.length} 个模型，已保存；剧情地图的模型也能直接选了`, 'success');
            } catch (e) {
                toast(`拉取失败：${e.message}`, 'error');
            }
        });
        on('nim-model-list', 'change', (ev) => {
            if (!ev.target.value) return;
            State.settings.apiModel = ev.target.value;
            saveSettings();
            fillFields();
            renderModelPickers();
            renderModelPickers();
        });
        on('nim-map-model-sel', 'change', (ev) => {
            const v = ev.target.value;
            const input = $('nim-map-model-custom');
            if (v === '__custom') {
                input.hidden = false;
                input.focus();
                return;
            }
            input.hidden = true;
            State.settings.mapScanModel = v;
            saveSettings();
        });
        on('nim-test', 'click', async () => {
            collectFields();
            try {
                const t = await callAPI([{ role: 'user', content: '回复「OK」两个字即可。' }]);
                toast(`接口可用：${t.slice(0, 30)}`, 'success');
            } catch (e) {
                toast(`测试失败：${e.message}`, 'error');
            }
        });
        on('nim-gen-desc', 'click', () => {
            collectFields();
            genCardInfo();
        });
        on('nim-import', 'click', importToTavern);
        onFile('nim-avatar-file', onAvatarFile);
        on('nim-avatar-clear', 'click', () => {
            State.meta.avatarImage = '';
            State.meta.avatarDirty = true;
            saveProgress();
            renderAvatar();
        });
        on('nim-export-sum', 'click', (ev) => {
            if (ev.target.closest('[data-sum-act="desc"]')) $('nim-gen-desc').click();
        });
        // 每次展开都重新读角色卡列表：导入后新建的卡、界面重画后清空的下拉框都能补上
        $('nim-carry')?.addEventListener('toggle', () => {
            if ($('nim-carry').open) fillCarryChars();
        });
        $('nim-carry-char')?.addEventListener('pointerdown', () => {
            if ($('nim-carry-char').options.length <= 1) fillCarryChars();
        });
        on('nim-carry-char', 'change', fillCarryChats);
        on('nim-carry-load', 'click', loadCarry);
        on('nim-carry-view', 'click', openCarryView);
        $('nim-view-wb')?.addEventListener('toggle', (ev) => ev.target.open && renderViewWorldbook());
        $('nim-view-tb')?.addEventListener('toggle', (ev) => ev.target.open && renderViewTables());
        $('nim-view-tb-body')?.addEventListener('click', (ev) => {
            const b = ev.target.closest('[data-tbv-open]');
            if (b) openTableView(b.dataset.tbvOpen);
        });
        $('nim-tbv')?.addEventListener('click', onTableViewClick);
        on('nim-tbv-q', 'input', () => {
            tbvUi.q = $('nim-tbv-q').value;
            tbvUi.shown = TBV_PAGE;
            renderTableViewRows();
        });
        on('nim-view-wb-q', 'input', renderViewWorldbook);
        $('nim-view-wb-body')?.addEventListener('click', onViewWbClick);
        $('nim-wbt').addEventListener('click', onWbtClick);
        on('nim-carry-changed', 'change', previewCarry);
        on('nim-carry-resume', 'change', previewCarry);
        onFile('nim-carry-file', loadCarryFile);
        on('nim-carry-clear', 'click', () => {
            Carry.source = null;
            Carry.label = '';
            Carry.from = null;
            Carry.lastStats = null;
            Carry.manual = {};
            Carry.pickKey = '';
            if ($('nim-carry-view')) $('nim-carry-view').hidden = true;
            carryInfo('不搬插图');
        });
        on('nim-rebuild', 'click', rebuildOnly);
        on('nim-persona', 'click', writePersona);
        document.querySelectorAll('#nim-modal [data-export]').forEach((b) => b.addEventListener('click', () => exportFile(b.dataset.export)));
        document.querySelectorAll('#nim-modal [data-key]').forEach((el) => el.addEventListener('change', () => {
            collectFields();
            syncSegs();
            renderSetHub();
            renderAll();
        }));
        // 世界书名没单独改过时跟着角色卡名走
        on('nim-card-name', 'input', () => {
            const w = $('nim-world-name');
            if (!w.value.trim() || w.value === State.meta.cardName || w.value === baseName()) w.value = $('nim-card-name').value;
        });
        ['nim-card-name', 'nim-world-name', 'nim-card-desc'].forEach((id) =>
            on(id, 'change', () => {
                readMetaInputs();
                saveProgress();
            }),
        );
    }

    function ensureStyle() {
        if (realDocument.getElementById('nim-style')) return;
        const st = realDocument.createElement('style');
        st.id = 'nim-style';
        st.textContent = STYLE;
        realDocument.head.appendChild(st);
    }

    async function open() {
        await load();
        if ($('nim-modal')) return;
        ensureStyle();
        const wrap = document.createElement('div');
        wrap.innerHTML = buildHtml();
        document.body.appendChild(wrap.firstElementChild);
        // 弹窗本身不该滚动：手机上聚焦藏起来的开关时浏览器会把它整个卷上去，卷了就拉回来
        const box = document.querySelector('#nim-modal .nim-modal');
        box.addEventListener('scroll', () => {
            if (box.scrollTop || box.scrollLeft) box.scrollTop = box.scrollLeft = 0;
        });
        bind();
        fillFields();
        renderModelPickers();
        renderPreset();
        renderCategories();
        switchTab(State.tab);
        // 窗口关着、在后台跑的这段时间记下的日志和实时输出补到界面上
        const logEl = $('nim-log');
        if (logEl && State.logLines.length) {
            logEl.textContent = State.logLines.join('\n');
            logEl.scrollTop = logEl.scrollHeight;
            const last = $('nim-last-log');
            if (last && State.lastLog) last.textContent = State.lastLog;
        }
        const streamEl = $('nim-stream');
        if (streamEl && State.stream) {
            streamEl.textContent = State.stream.length > 60000 ? '…' + State.stream.slice(-60000) : State.stream;
            streamEl.scrollTop = streamEl.scrollHeight;
        }
        // 上次停在等审阅的层：直接选中它，不用自己去列表里找
        if (State.engine && State.engine.reviewing !== null && (State.selected === null || State.selected === undefined)) State.selected = State.engine.reviewing;
        fillMapFields(); // 设置页里的「剧情地图」卡片也要填上，不然没去过地图页就是空的
        renderExport();
        renderAll();
    }

    function close() {
        const el = $('nim-modal');
        if (el) el.remove();
    }

    /** 这本书现在有没有事在忙（在跑、在排队、在改某一层、在导入酒馆、在扫描剧情地图） */
    function isBusy() {
        const e = State.engine;
        return !!(State.queued || (e && (e.running || (e.editing && e.editing.size))) || State.importing || mapUi.scan || mapUi.busy);
    }

    /** 给书架和后台提示条用的这本书现在的状态 */
    function status() {
        const m = bookMeta();
        const e = State.engine;
        const lives = State.lives ? [...State.lives.values()] : [];
        const live = lives.length ? lives[lives.length - 1] : null;
        return {
            ...m,
            fileName: State.fileName,
            hasBook: !!State.text,
            saved: !!State.saved,
            running: !!(e && e.running),
            editing: !!(e && e.editing && e.editing.size),
            queued: !!State.queued,
            importing: !!State.importing,
            scanning: !!(mapUi.scan || mapUi.busy),
            busy: isBusy(),
            allDone: !!(e && e.layers.length && e.reviewing === null && e.results.every((r) => r && r.status === 'done')),
            started: m.done > 0,
            // 正在生成的那一层和已经收到的字数（书架卡片上显示）
            liveLayer: live && live.info ? live.info.layer : null,
            liveChars: live ? live.body || live.text.length : 0,
            lastLog: State.lastLog || '',
        };
    }

    return {
        id: ctx.id,
        open,
        close,
        load,
        switchTab,
        start,
        stop,
        pauseAfterLayer() {
            if (State.engine) State.engine.pauseAfterCurrentLayer();
            log('这一层写完后会暂停');
        },
        status,
        isBusy,
        flushSave,
        saveNow: () => dbPut(snapshot()),
        ensureStyle,
        applyGlobals,
        applyBookSettings,
        log,
        onNovelFile,
        importTask,
        settings: () => State.settings,
        _state: State,
        _renderAll: () => renderAll(),
        _bbiPromptHash: bbiPromptHash,
        _parseEpub: parseEpubWithImages,
    };
    } // createInstance 结束

    // ============================================
    // 书架：管着所有的书
    // ============================================
    // 每本书一个 createInstance 实例。书架只做这几件事：记着有哪些书、现在屏幕上显示的是哪一本、
    // 「同时最多跑几本」的名额和排队、往酒馆里写东西时一次只让一本写、把共用设置同步给每本书。
    // 书的内容（正文、世界书、表格、剧情地图）书架一概不碰，都在各自的实例里。

    const MAX_RUN_KEY = 'nim-max-running-books';
    const MIGRATED_KEY = 'legacyMigrated';

    const Hub = {
        instances: new Map(), // 书的编号 -> 实例（这次打开页面后进过或跑过的书）
        opening: new Map(), // 书的编号 -> 正在建实例的那一次（同时再来要的拿同一个）
        locks: new Map(), // 书的编号 -> 放掉这本书的跨页面锁
        ctxs: new Map(), // 书的编号 -> 建实例时给的 ctx（删书时在上面标 dead）
        metas: new Map(), // 书的编号 -> 书架卡片信息（存在数据库里的那份）
        shownId: null, // 现在显示在屏幕上的那本书
        view: null, // 'book' / 'shelf'；null 是窗口关着
        lastView: null,
        lastBookId: null,
        ready: null,
        switching: false,
        running: new Set(), // 占着名额在跑的书
        queue: [], // 排队等名额的：[{ id, resolve }]
        tavern: { id: null, n: 0 },
        refreshTimer: null,
        liveAt: 0,
    };

    const hEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const hToast = (msg, type = 'info') => (window.toastr && window.toastr[type] ? window.toastr[type](msg) : console.log(`[NovelImporter] ${msg}`));
    const newBookId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

    async function hubTx(mode, fn) {
        const db = await sharedOpenDB();
        return new Promise((res, rej) => {
            const tx = db.transaction([STORE], mode);
            const out = fn(tx.objectStore(STORE));
            tx.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
            tx.onerror = () => rej(tx.error);
            tx.onabort = () => rej(tx.error);
        });
    }
    const hubGet = async (key) => {
        const row = await hubTx('readonly', (os) => os.get(key));
        return row ? row.value : null;
    };

    function maxRun() {
        let n = 2;
        try {
            n = parseInt(localStorage.getItem(MAX_RUN_KEY), 10) || 2;
        } catch (e) {
            /* 用默认值 */
        }
        return Math.max(1, Math.min(10, n));
    }

    function setMaxRun(n) {
        try {
            localStorage.setItem(MAX_RUN_KEY, String(Math.max(1, Math.min(10, n))));
        } catch (e) {
            /* 存不了就算了 */
        }
        pumpQueue();
        refreshSoon();
    }

    /** 有空名额就让排在最前面的书开跑 */
    function pumpQueue() {
        while (Hub.queue.length && Hub.running.size < maxRun()) {
            const q = Hub.queue.shift();
            Hub.running.add(q.id);
            q.resolve(true);
        }
    }

    // ---- 同一本书不能在两个酒馆页面里同时打开（各存各的会互相覆盖）----
    const chan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('novel-importer-books') : null;
    const asks = new Map();
    if (chan) {
        chan.onmessage = (ev) => {
            const m = ev.data || {};
            if (m.t === 'ask' && Hub.instances.has(m.id)) chan.postMessage({ t: 'have', n: m.n });
            else if (m.t === 'have' && asks.has(m.n)) asks.get(m.n)(true);
        };
    }
    // 优先用浏览器的跨页面锁：每个页面给自己打开着的书占一把锁，别的页面一查就知道，不靠等对方回话
    // （对方页面在后台被浏览器压着、回话慢的时候，等 250 毫秒会等不到）。浏览器不支持时退回发消息问。
    const locksApi = typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function' && typeof navigator.locks.query === 'function' ? navigator.locks : null;
    const LOCK_PREFIX = 'novel-importer-book:';
    function holdBookLock(id) {
        if (!locksApi || Hub.locks.has(id)) return;
        let release = null;
        const held = new Promise((res) => (release = res));
        Hub.locks.set(id, release);
        // 拿不到（别的页面占着）就算了：不排队，免得那边关掉以后这边悄悄接手
        Promise.resolve(locksApi.request(LOCK_PREFIX + id, { ifAvailable: true }, (lock) => (lock ? held : null))).catch(() => {});
    }
    function dropBookLock(id) {
        const release = Hub.locks.get(id);
        Hub.locks.delete(id);
        if (release) release();
    }
    async function openElsewhere(id) {
        if (locksApi) {
            if (Hub.locks.has(id)) return false; // 锁在这个页面自己手里
            try {
                const q = await locksApi.query();
                // 同一个网址下的页面要么都有锁、要么都没有，查到了就以它为准，不用再等对方回话
                return (q.held || []).some((l) => l.name === LOCK_PREFIX + id);
            } catch (e) {
                /* 查不了就按下面的办法问 */
            }
        }
        if (!chan) return false;
        return new Promise((res) => {
            const n = newBookId();
            const done = (v) => {
                asks.delete(n);
                res(v);
            };
            asks.set(n, done);
            chan.postMessage({ t: 'ask', id, n });
            setTimeout(() => done(false), 250);
        });
    }

    /** 实例通过这个对象和书架打交道 */
    const hubApi = {
        isShown: (id) => Hub.shownId === id,
        /** 共用设置改了：同步给其他打开着的书 */
        globalsChanged(fromId, settings) {
            for (const [id, inst] of Hub.instances) if (id !== fromId) inst.applyGlobals(settings);
        },
        bookChanged: () => refreshSoon(),
        /** 实时输出在动：书架卡片上的字数隔一会儿刷新一次 */
        bookLive() {
            if (Hub.view !== 'shelf' || Date.now() - Hub.liveAt < 700) return;
            Hub.liveAt = Date.now();
            refreshSoon();
        },
        /** 要一个「同时跑」的名额。有就马上给；没有就排队，轮到了给 true，中途取消给 false */
        acquireRun(id, onWait) {
            if (Hub.running.has(id)) return Promise.resolve(true);
            if (Hub.running.size < maxRun()) {
                Hub.running.add(id);
                return Promise.resolve(true);
            }
            return new Promise((resolve) => {
                const ahead = Hub.queue.length;
                Hub.queue.push({ id, resolve });
                if (onWait) onWait(ahead);
                refreshSoon();
            });
        },
        releaseRun(id) {
            Hub.running.delete(id);
            pumpQueue();
            refreshSoon();
        },
        cancelRun(id) {
            const k = Hub.queue.findIndex((q) => q.id === id);
            if (k < 0) return;
            const [q] = Hub.queue.splice(k, 1);
            q.resolve(false);
            refreshSoon();
        },
        /** 往酒馆里写东西的锁：同一本书可以重复拿，别的书拿不到 */
        lockTavern(id) {
            if (Hub.tavern.id && Hub.tavern.id !== id) return false;
            Hub.tavern.id = id;
            Hub.tavern.n += 1;
            return true;
        },
        unlockTavern(id) {
            if (Hub.tavern.id !== id) return;
            Hub.tavern.n -= 1;
            if (Hub.tavern.n <= 0) Hub.tavern = { id: null, n: 0 };
        },
        addBook: (file) => addBook(file),
        openBook: (id) => openBook(id),
        showShelf: () => showShelf(),
        close: () => closeAll(),
        otherBooks: (id) => bookList().filter((b) => b.id !== id).map((b) => ({ id: b.id, name: b.name })),
        /** 书名菜单用：每本书的名字和现在的状态 */
        books: () =>
            bookList().map((b) => {
                const [cls, tag] = bookTag(b);
                return { id: b.id, name: b.name, cls, tag };
            }),
        maxRun: () => maxRun(),
        setMaxRun: (n) => setMaxRun(n),
        /** 另一本书的设置（抄设置用）：打开着就取现在的，否则读它存着的 */
        async bookSettings(id) {
            const inst = Hub.instances.get(id);
            if (inst) return clone(inst.settings());
            const snap = await hubGet(BOOK_PREFIX + id).catch(() => null);
            return snap && snap.settings ? snap.settings : null;
        },
    };

    Shared.settings = () => {
        for (const inst of Hub.instances.values()) if (inst.settings()) return inst.settings();
        return readStoredSettings();
    };
    Shared.log = (msg) => {
        console.log(`[NovelImporter] ${msg}`);
        for (const [id, inst] of Hub.instances) if (inst.isBusy() || Hub.shownId === id) inst.log(msg);
    };

    function makeInstance(id, extra = {}) {
        const ctx = { id, hub: hubApi, dead: false, ...extra };
        const inst = createInstance(ctx);
        Hub.instances.set(id, inst);
        Hub.ctxs.set(id, ctx);
        holdBookLock(id);
        return inst;
    }

    /** 还没选小说的空书：添加小说时用它；一直没用上就一直是这一本 */
    function draftInstance() {
        for (const inst of Hub.instances.values()) {
            const st = inst.status();
            if (!st.hasBook && !st.total && !st.busy && !Hub.metas.has(inst.id)) return inst;
        }
        return makeInstance(newBookId());
    }

    async function loadMetas() {
        const rows = await hubTx('readonly', (os) => os.getAll(IDBKeyRange.bound(META_PREFIX, META_PREFIX + '￿'))).catch(() => []);
        Hub.metas = new Map((rows || []).filter((r) => r && r.value && r.value.id).map((r) => [r.value.id, r.value]));
    }

    /** 老版本只能存一本书（存在 current）：第一次用新版本时把它搬成书架上的第一本。老的那份留着不删 */
    async function migrateLegacy() {
        try {
            if (await hubGet(MIGRATED_KEY)) return;
            const old = await hubGet(LEGACY_KEY);
            if (old && (old.text || old.engine)) {
                const inst = makeInstance(newBookId(), { legacy: true });
                await inst.load();
                // 「搬完了」的记号和这本书是一起写进去的：没存成就不记，下次打开页面再搬，不会把老进度弄丢
                if (!(await inst.saveNow())) console.warn('[NovelImporter] 老版本的进度这次没存成，下次打开页面再搬');
                return;
            }
            await hubTx('readwrite', (os) => os.put({ key: MIGRATED_KEY, value: true, time: Date.now() }));
        } catch (e) {
            console.warn('[NovelImporter] 搬老版本的进度失败', e);
        }
    }

    function init() {
        if (!Hub.ready) {
            Hub.ready = (async () => {
                await migrateLegacy();
                await loadMetas();
            })();
        }
        return Hub.ready;
    }

    /** 书架上所有的书现在的状态：打开着的取实例里的，没打开的取数据库里存的卡片信息。按加进来的先后排 */
    function bookList() {
        const out = new Map();
        for (const [id, m] of Hub.metas) out.set(id, { ...m, loaded: false, hasBook: true, saved: true });
        for (const [id, inst] of Hub.instances) {
            const st = inst.status();
            if (st.hasBook || st.total) out.set(id, { ...st, loaded: true });
        }
        return [...out.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    /** 离开现在显示的东西（一本书或书架）。书在后台照常跑，只是界面收起来 */
    async function leaveCurrent() {
        const inst = Hub.shownId ? Hub.instances.get(Hub.shownId) : null;
        if (inst) inst.close(); // 要在 shownId 清掉之前：之后它就查不到界面元素了
        Hub.shownId = null;
        const shelf = document.getElementById('nim-shelf');
        if (shelf) shelf.remove();
        Hub.view = null;
        // 界面先收起来，再把这本书还没写进去的进度写掉
        if (inst) await inst.flushSave();
    }

    /**
     * 取一本书的实例，没有就建。同一本书同时来几次（连点两下「开始」）拿到的是同一个：
     * 各建各的话，一本书会有两个引擎同时调接口、互相覆盖进度。给出去的实例都已经读完存着的进度。
     */
    async function ensureInstance(id) {
        const have = Hub.instances.get(id);
        if (have) {
            await have.load();
            return have;
        }
        if (Hub.opening.has(id)) return Hub.opening.get(id);
        const p = (async () => {
            if (await openElsewhere(id)) {
                hToast('这本小说在另一个酒馆页面里打开着。两边各存各的会互相覆盖进度，请回那个页面操作，或者把那个页面关掉再来', 'warning');
                return null;
            }
            const inst = Hub.instances.get(id) || makeInstance(id);
            await inst.load();
            return inst;
        })().finally(() => Hub.opening.delete(id));
        Hub.opening.set(id, p);
        return p;
    }

    async function openBook(id) {
        if (Hub.switching) return;
        Hub.switching = true;
        try {
            const inst = await ensureInstance(id);
            if (!inst) return;
            await leaveCurrent();
            Hub.shownId = id;
            Hub.view = 'book';
            Hub.lastView = 'book';
            Hub.lastBookId = id;
            await inst.open();
            renderStrip();
        } finally {
            Hub.switching = false;
        }
    }

    async function showShelf() {
        if (Hub.switching) return;
        Hub.switching = true;
        try {
            await leaveCurrent();
            await loadMetas();
            draftInstance().ensureStyle();
            const wrap = document.createElement('div');
            wrap.innerHTML = `
<div id="nim-shelf" class="nim-overlay"><div class="nim-modal" role="dialog" aria-label="书架">
  <header class="nim-header">
    <div class="nim-brand"><div class="nim-brand-text"><div class="nim-title"><span>书架</span> <span class="nim-ver">v${C.VERSION}</span></div><div id="nim-shelf-sum" class="nim-subtitle"></div></div></div>
    <div class="nim-head-actions"><button id="nim-shelf-close" class="nim-icon-btn" title="关闭" aria-label="关闭">✕</button></div>
  </header>
  <div class="nim-shelf-body">
    <div class="nim-shelf-actions">
      <label class="nim-btn primary">+ 添加小说<input type="file" id="nim-shelf-file" accept=".txt,.epub,.json" multiple hidden></label>
      <button type="button" id="nim-shelf-pauseall" class="nim-btn">全部暂停</button>
    </div>
    <div class="nim-muted">每本小说各有各的正文、世界书、表格、剧情地图和进度，互不影响，可以同时处理。添加时选 TXT、EPUB，或者以前导出的任务进度（.json）。同一本小说分了好几卷，一次多选，会排好顺序合成书架上的一本。</div>
    <div id="nim-shelf-list"></div>
  </div>
  <div class="nim-shelf-foot">
    <div><div><b>同时最多跑几本</b></div><div class="nim-muted">超出的自动排队；等审阅、暂停的不占名额</div></div>
    <div class="nim-stepper"><button type="button" class="nim-btn sm" data-max="-1" aria-label="减少">−</button><b id="nim-shelf-max"></b><button type="button" class="nim-btn sm" data-max="1" aria-label="增加">+</button></div>
  </div>
</div></div>`;
            const el = wrap.firstElementChild;
            document.body.appendChild(el);
            Hub.view = 'shelf';
            Hub.lastView = 'shelf';
            el.querySelector('#nim-shelf-close').addEventListener('click', closeAll);
            el.querySelector('#nim-shelf-file').addEventListener('change', async (ev) => {
                const files = Array.from(ev.target.files || []);
                ev.target.value = '';
                if (files.length > 1) {
                    // 多选的是好几个任务进度：各导入成一本；正文文件（分卷）合成一本
                    const novels = files.filter((f) => isNovelFileName(f.name));
                    const tasks = files.filter((f) => !isNovelFileName(f.name) && /\.json/i.test(f.name));
                    if (!novels.length && tasks.length) {
                        for (const f of tasks) await addBook(f);
                        return;
                    }
                    const pick = await pickVolumes(novels.length ? files.filter((f) => !tasks.includes(f)) : files, el.querySelector('.nim-modal'));
                    if (pick) addBook(pick);
                    if (tasks.length) hToast(`多选里的 ${tasks.length} 个任务进度没导入：任务进度请单独选`, 'warning');
                } else if (files[0]) addBook(files[0]);
            });
            el.querySelector('#nim-shelf-pauseall').addEventListener('click', pauseAll);
            el.querySelector('.nim-shelf-foot').addEventListener('click', (ev) => {
                const b = ev.target.closest('[data-max]');
                if (b) setMaxRun(maxRun() + Number(b.dataset.max));
            });
            el.querySelector('#nim-shelf-list').addEventListener('click', onShelfClick);
            renderShelf();
        } finally {
            Hub.switching = false;
        }
    }

    function bookTag(b) {
        if (b.importing) return ['run', '导入酒馆中'];
        if (b.running) return ['run', '处理中'];
        if (b.queued) return ['', '排队中'];
        if (b.editing) return ['run', '单层修改中'];
        if (b.scanning) return ['run', '剧情地图工作中'];
        if (b.reviewing !== null && b.reviewing !== undefined) return ['review', '等你审阅'];
        if (b.allDone || (b.total && b.done >= b.total)) return ['', '已完成'];
        if (b.failed) return ['fail', '有层失败'];
        if (!b.total) return ['', '还没分层'];
        return ['', b.done ? '已暂停' : '还没开始'];
    }

    function renderShelf() {
        const box = document.getElementById('nim-shelf-list');
        if (!box) return;
        const books = bookList();
        const running = books.filter((b) => b.running).length;
        const review = books.filter((b) => !b.busy && b.reviewing !== null && b.reviewing !== undefined).length;
        const queued = books.filter((b) => b.queued).length;
        const sum = document.getElementById('nim-shelf-sum');
        if (sum) sum.textContent = books.length ? `${books.length} 本小说${running ? ` · ${running} 本正在跑` : ''}${queued ? ` · ${queued} 本排队` : ''}${review ? ` · ${review} 本等你审阅` : ''}` : '还没有小说';
        const max = document.getElementById('nim-shelf-max');
        if (max) max.textContent = String(maxRun());
        const pauseAllBtn = document.getElementById('nim-shelf-pauseall');
        if (pauseAllBtn) pauseAllBtn.disabled = !running && !queued;
        if (!books.length) {
            box.innerHTML = '<div class="nim-shelf-empty">书架是空的。点上面的「添加小说」选一本 TXT 或 EPUB。</div>';
            return;
        }
        box.innerHTML = books
            .map((b) => {
                const [cls, tag] = bookTag(b);
                const pct = b.total ? Math.round((b.done / b.total) * 100) : 0;
                const isReview = cls === 'review';
                let sub = b.total ? `第 ${b.done} / ${b.total} 层 · ${pct}%` : `${b.chars || 0} 字`;
                if (isReview) sub += ` · 停在第 ${b.reviewing + 1} 层`;
                else if (b.running && b.liveLayer !== null && b.liveLayer !== undefined) sub += ` · 正在写第 ${b.liveLayer + 1} 层${b.liveChars ? ` · 已出 ${b.liveChars} 字` : ''}`;
                const btns = [];
                if (isReview) btns.push(`<button type="button" class="nim-btn sm primary" data-act="open">去审阅</button>`);
                else btns.push(`<button type="button" class="nim-btn sm" data-act="open">打开</button>`);
                if (b.running) btns.push(`<button type="button" class="nim-btn sm" data-act="pause">这层后暂停</button><button type="button" class="nim-btn sm danger-ghost" data-act="stop">停止</button>`);
                else if (b.queued) btns.push(`<button type="button" class="nim-btn sm" data-act="stop">取消排队</button>`);
                else if (!b.busy && b.total && (isReview || !(b.allDone || b.done >= b.total))) btns.push(`<button type="button" class="nim-btn sm" data-act="start">${isReview ? '通过并继续' : b.done ? '继续' : '开始'}</button>`);
                if (!b.busy) btns.push(`<button type="button" class="nim-btn sm ghost" data-act="delete">删除</button>`);
                return `<div class="nim-book ${cls}" data-book="${hEsc(b.id)}" style="margin-bottom:10px">
  <div class="nim-book-head"><div class="nim-book-name">${hEsc(b.name || '小说')}</div><span class="nim-book-tag ${cls}">${tag}</span></div>
  <div class="nim-book-sub">${hEsc(sub)}</div>
  <div class="nim-book-bar"><i style="width:${pct}%"></i></div>
  <div class="nim-book-btns">${btns.join('')}</div>
</div>`;
            })
            .join('');
    }

    async function onShelfClick(ev) {
        const card = ev.target.closest('[data-book]');
        if (!card) return;
        const id = card.dataset.book;
        const btn = ev.target.closest('[data-act]');
        const act = btn ? btn.dataset.act : 'open';
        if (act === 'open') return openBook(id);
        if (act === 'delete') return deleteBook(id);
        const inst = await ensureInstance(id);
        if (!inst) return;
        if (act === 'start') inst.start();
        else if (act === 'pause') inst.pauseAfterLayer();
        else if (act === 'stop') inst.stop();
        refreshSoon();
    }

    /** 全部暂停：排队的不排了；正在跑的把手上这一层写完再停（已经花的钱不浪费），停下后在各自的处理页等审阅 */
    function pauseAll() {
        let n = 0;
        for (const inst of Hub.instances.values()) {
            const st = inst.status();
            if (st.queued) inst.stop();
            else if (st.running) inst.pauseAfterLayer();
            else continue;
            n += 1;
        }
        if (n) hToast('排队的已取消；正在跑的写完手上这一层就停下。想马上停，点那本书的「停止」', 'info');
        refreshSoon();
    }

    async function deleteBook(id) {
        const inst = Hub.instances.get(id);
        const b = bookList().find((x) => x.id === id);
        if (inst && inst.isBusy()) return hToast('这本小说还有事在忙，先停下再删', 'warning');
        // 这边没打开、别的页面里开着：那边可能正在跑，删了它下一次存进度又会写回来
        if (!inst && (await openElsewhere(id))) return hToast('这本小说在另一个酒馆页面里打开着，请回那个页面删，或者把那个页面关掉再来', 'warning');
        if (!confirm(`从书架删掉《${(b && b.name) || '小说'}》？\n\n它的处理进度、世界书、表格、剧情地图都会删掉，不能恢复。需要留底的话先进去「导出任务进度」。已经导入酒馆的角色卡和聊天不受影响。`)) return;
        const ctx = Hub.ctxs.get(id);
        if (ctx) ctx.dead = true; // 之后它再想存进度也不会写回来
        // 先从数据库里删，删成了书架上才拿掉：没删成的话书还在，不会出现「看着删了、刷新又回来」
        try {
            await hubTx('readwrite', (os) => {
                os.delete(BOOK_PREFIX + id);
                os.delete(META_PREFIX + id);
            });
        } catch (e) {
            if (ctx) ctx.dead = false;
            hToast(`删除失败：${(e && e.message) || e}`, 'error');
            return;
        }
        Hub.instances.delete(id);
        Hub.ctxs.delete(id);
        Hub.metas.delete(id);
        dropBookLock(id);
        if (Hub.lastBookId === id) Hub.lastBookId = null;
        renderShelf();
    }

    /** 加一本小说：放进一本空书里。别的书（包括正在看的那本）原样不动 */
    async function addBook(file) {
        const inst = draftInstance();
        await openBook(inst.id);
        if (Hub.shownId !== inst.id) return;
        if (await isTaskFile(file)) await inst.importTask(file);
        else await inst.onNovelFile(file);
        renderStrip();
    }

    /** 正在看某本书时，顶上那一条：别的书有在跑的、排队的、等审阅的，点一下切过去 */
    function renderStrip() {
        const strip = document.getElementById('nim-bg-strip');
        const badge = document.getElementById('nim-shelf-badge');
        if (!strip || Hub.view !== 'book') return;
        const others = bookList().filter((b) => b.id !== Hub.shownId);
        const chips = [];
        let review = 0;
        for (const b of others) {
            const isReview = !b.busy && b.reviewing !== null && b.reviewing !== undefined;
            if (isReview) review += 1;
            if (!isReview && !b.busy) continue;
            const [cls, tag] = bookTag(b);
            const text = b.running && b.total ? `第 ${b.done}/${b.total} 层` : tag;
            chips.push(`<button type="button" class="nim-bg-chip ${cls}" data-book="${hEsc(b.id)}" title="切到这本">${hEsc(b.name || '小说')} · ${hEsc(text)}</button>`);
        }
        strip.hidden = !chips.length;
        const html = chips.length ? `<span class="nim-muted">后台还有 ${chips.length} 本在进行，点一下切过去</span>${chips.join('')}` : '';
        if (strip.innerHTML !== html) strip.innerHTML = html;
        if (badge) {
            badge.hidden = !review;
            badge.textContent = review ? String(review) : '';
        }
    }

    function refreshSoon() {
        if (Hub.refreshTimer) return;
        Hub.refreshTimer = setTimeout(() => {
            Hub.refreshTimer = null;
            if (Hub.view === 'shelf') renderShelf();
            else if (Hub.view === 'book') renderStrip();
        }, 120);
    }

    async function openAll() {
        if (Hub.view || Hub.switching) return;
        await init();
        if (Hub.lastView === 'book' && Hub.lastBookId && Hub.instances.has(Hub.lastBookId)) return openBook(Hub.lastBookId);
        if (Hub.lastView === 'shelf') return showShelf();
        // 这次打开页面后第一次进来：先到书架（一本书都没有时也是，书架上点「添加小说」）
        return showShelf();
    }

    /** 关窗口：在跑的书照常在后台跑，下次打开回到刚才的地方 */
    function closeAll() {
        const view = Hub.view;
        leaveCurrent();
        Hub.lastView = view || Hub.lastView;
    }

    // 页面切到后台（手机上随时可能被系统收走）：把每本书还没写进去的进度马上写掉
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) return;
        for (const inst of Hub.instances.values()) inst.flushSave();
    });

    const shownInst = () => Hub.instances.get(Hub.shownId) || Hub.instances.get(Hub.lastBookId) || null;
    window.NovelImporter = {
        open: openAll,
        close: closeAll,
        switchTab: (name) => shownInst() && shownInst().switchTab(name),
        get _state() {
            return shownInst() ? shownInst()._state : null;
        },
        _core: C,
        _renderAll: () => shownInst() && shownInst()._renderAll(),
        _bbiPromptHash: (text) => draftInstance()._bbiPromptHash(text),
        _parseEpub: (buf) => draftInstance()._parseEpub(buf),
        _hub: { state: Hub, api: hubApi, bookList, openBook, showShelf, addBook, deleteBook, setMaxRun, maxRun, init },
    };
})();
