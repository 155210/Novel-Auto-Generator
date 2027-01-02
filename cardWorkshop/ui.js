// ============================================================
// cardWorkshop/ui.js - 写卡工坊：界面
//
// 依赖 core.js（CardWorkshopCore）、st.js（CardWorkshopST）和
// novelImporter/core.js（NovelImporterCore，只用它的酒馆预设解析和拼装）。
// 挂到 window.CardWorkshop，入口 open()。
//
// 每个页面是 SCREENS 里的一个函数，返回 HTML；按钮写 data-act，处理函数在 ACT 里。
// ============================================================

(function () {
    'use strict';

    const C = window.CardWorkshopCore;
    const ST = window.CardWorkshopST;
    const NC = window.NovelImporterCore;
    const SETTINGS_KEY = 'cardWorkshopSettings';
    const MAX_IMAGES = 6;
    const PLAN_OVER = 3; // 超过几条就先出计划

    // ============================================
    // 设置
    // ============================================

    const DEFAULTS = {
        api: { kind: '', endpoint: '', key: '', model: '' },
        temperature: '',
        maxTokens: 16000,
        timeout: 300,
        retries: 3,
        concurrency: 2,
        batchTokens: 5000,
        refSummary: false,
        dir: true,
        presets: [],
        taskPreset: {},
        templates: {},
        helperTags: null,
        author: '',
        batch: { policy: 'skip', bind: true, regex: true },
    };
    const settings = (() => {
        try {
            const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
            return { ...C.clone(DEFAULTS), ...s, api: { ...DEFAULTS.api, ...s.api }, batch: { ...DEFAULTS.batch, ...s.batch } };
        } catch (e) {
            return C.clone(DEFAULTS);
        }
    })();
    function saveSettings() {
        try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        } catch (e) {
            toast('设置没存下来，浏览器的存储空间满了。删掉几套不用的预设再试', 'bad');
        }
    }

    const TASKS = { talk: '聊想法', create: '新建条目', all: '全部统一改', edit: '只改部分', tidy: '整理成模板格式', chat: '试聊', check: '检查矛盾', post: '写发布帖' };
    const defaultPreset = () => ({ name: '插件默认', squash: false, entries: [{ id: 'cw-rules', name: '创作准则', role: 'system', content: C.DEFAULT_RULES, enabled: true, position: 'relative', depth: 4, order: 100 }, ...NC.presetDefaults().entries] });
    const presetById = (id) => settings.presets.find((x) => x.id === id);
    const taskPreset = (task) => presetById(settings.taskPreset[task] ?? settings.taskPreset.default);
    const presetFor = (task) => (taskPreset(task) || { preset: defaultPreset() }).preset;
    const presetNameFor = (task) => (taskPreset(task) || { name: '插件默认' }).name;
    const templateOf = (t) => settings.templates[t] || C.TEMPLATES[t];
    const templatesText = (types) => types.map((t) => `${C.TYPES[t]}模板：\n${templateOf(t)}`).join('\n\n');

    function apiOf() {
        const ids = ST.apiChoices().map((x) => x.id);
        const kind = ids.includes(settings.api.kind) ? settings.api.kind : ids[0];
        return { ...settings.api, kind };
    }
    const apiName = () => (ST.apiChoices().find((x) => x.id === apiOf().kind) || { name: '未设置' }).name;

    /** 套上预设，得到要发的消息 */
    function messagesFor(task, prompt, images = []) {
        const sub = (t) => {
            try {
                return ST.ctx().substituteParams(t);
            } catch (e) {
                return t;
            }
        };
        const out = NC.assemblePresetMessages(presetFor(task), prompt, sub);
        if (images.length) out.find((m) => m.content === prompt).images = images;
        return out;
    }
    const messageTokens = (msgs) => msgs.reduce((a, m) => a + C.estimateTokens(m.content), 0);

    // ============================================
    // 状态
    // ============================================

    const S = { root: null, open: false, screen: 'home', p: null, scroll: {}, form: {}, shelf: [], ui: {} };
    const tasks = new Map(); // 工程编号 → 正在跑的任务
    const live = new Map(); // 正在跑任务的工程对象，切走再切回来用同一份

    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const num = (n) => Number(n || 0).toLocaleString('en-US');
    const item = (id) => S.p && S.p.items.find((x) => x.id === id);
    const tok = (it) => C.estimateTokens(it.content);
    const total = (list) => list.reduce((a, x) => a + tok(x), 0);
    const pickIds = (p, ids) => ids.map((id) => p.items.find((x) => x.id === id)).filter(Boolean);
    const leftBatches = (p) => (p.job && p.job.batches ? p.job.batches.filter((b) => b.status !== 'done').length : 0);
    const pendingCount = (p) => (p.pending ? p.pending.changes.length : 0);
    const when = (t) => {
        const d = new Date(t);
        const p = (n) => String(n).padStart(2, '0');
        const day = new Date().toDateString() === d.toDateString() ? '今天' : `${d.getMonth() + 1}月${d.getDate()}日`;
        return `${day} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };

    let saving = Promise.resolve();
    /** 存进本地；一次一次按顺序存 */
    function save(p = S.p) {
        if (!p) return saving;
        p.updated = Date.now();
        saving = saving.then(() => ST.saveProject(p)).catch((e) => toast(`没存下来：${e.message}`, 'bad'));
        return saving;
    }
    /** 打字时用：停手了再存 */
    let typing = null;
    function saveSoon() {
        const p = S.p;
        clearTimeout(typing);
        typing = setTimeout(() => save(p), 600);
    }

    // ============================================
    // 小部件
    // ============================================

    const btn = (text, act, arg = '', cls = '', extra = '') => `<button type="button" class="cw-btn ${cls}" data-act="${act}" data-arg="${esc(arg)}" ${extra}>${esc(text)}</button>`;
    const card = (inner, cls = '') => `<section class="cw-card ${cls}">${inner}</section>`;
    const h = (t) => `<h2>${esc(t)}</h2>`;
    const note = (t, cls = '') => `<p class="cw-note ${cls}">${esc(t)}</p>`;
    const field = (label, inner) => `<label class="cw-field"><span>${esc(label)}</span>${inner}</label>`;
    const input = (name, value, extra = '') => `<input class="cw-in" data-in="${name}" value="${esc(value)}" ${extra}>`;
    const area = (name, value, rows = 4, ph = '') => `<textarea class="cw-in" data-in="${name}" rows="${rows}" placeholder="${esc(ph)}">\n${esc(value)}</textarea>`;
    const select = (name, value, opts, extra = '', cls = '') => `<select class="cw-in ${cls}" data-ch="${name}" ${extra}>${opts.map(([v, t]) => `<option value="${esc(v)}" ${String(v) === String(value) ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
    const toggle = (name, on, text) => `<label class="cw-check"><input type="checkbox" data-ch="${name}" ${on ? 'checked' : ''}><span>${esc(text)}</span></label>`;
    const row = (inner) => `<div class="cw-row">${inner}</div>`;
    const line = (left, right, tag = '') => `<div class="cw-send">${tag}<span class="grow">${left}</span><span class="cw-note">${right}</span></div>`;
    const chip = (text, act, arg, on) => `<button type="button" class="cw-chip ${on ? 'on' : ''}" aria-pressed="${!!on}" data-act="${act}" data-arg="${esc(arg)}">${esc(text)}</button>`;
    const pickCard = (act, arg, on, title, tag, sub) => `<button type="button" class="cw-pick ${on ? 'on' : ''}" aria-pressed="${!!on}" data-act="${act}" data-arg="${esc(arg)}"><span class="cw-pick-t"><b>${esc(title)}</b><i>${esc(tag)}</i></span>${sub ? `<span class="cw-note">${esc(sub)}</span>` : ''}</button>`;
    const srcCard = (title, desc, act, arg = '') => `<button type="button" class="cw-src" data-act="${act}" data-arg="${esc(arg)}"><b>${esc(title)}</b><span class="cw-note">${esc(desc)}</span></button>`;
    /** 附图：缩略图点一下去掉。where 是 make（新建）或 ask（修改要求） */
    const imageBox = (where, list, hint) => {
        const thumbs = list.map((u, i) => `<button type="button" class="cw-thumb" data-act="dropImage" data-arg="${where}|${i}" aria-label="去掉第 ${i + 1} 张附图"><img src="${esc(u)}" alt="附图 ${i + 1}"><span aria-hidden="true">×</span></button>`);
        const full = list.length < MAX_IMAGES ? '' : 'disabled';
        const face = S.p.image || S.p.source.type === 'character' ? btn('用这张卡的卡面', 'faceImage', where, '', full) : '';
        return card(`<b>附图（${list.length} / ${MAX_IMAGES}）</b>${note(hint)}${thumbs.length ? `<div class="cw-chips">${thumbs.join('')}</div>` : ''}${row(btn('从相册选', 'addImage', `${where}|album`, 'grow', full) + btn('从文件选', 'addImage', `${where}|file`, 'grow', full))}${face}`);
    };
    const ENTRY_TYPES = ['worldview', 'main', 'side', 'rule', 'status', 'other'];
    const TYPE_OPTS = ENTRY_TYPES.map((k) => [k, C.TYPES[k]]);

    /** 逐行对比：没变的长段落折起来，只留前后两行 */
    function diffHtml(a, b) {
        const d = C.diffLines(a, b);
        const out = [];
        const plain = (s) => `<div>${esc(s)}</div>`;
        const mark = (x) => `${esc(x[0])}<mark>${esc(x[1])}</mark>${esc(x[2])}`;
        for (let i = 0; i < d.length; ) {
            const from = i;
            if (d[i].t === '=') {
                while (i < d.length && d[i].t === '=') i++;
                const same = d.slice(from, i).map((x) => x.s);
                const head = from === 0 ? 0 : 2;
                const tail = i === d.length ? 0 : 2;
                if (same.length <= head + tail + 1) out.push(...same.map(plain));
                else out.push(...same.slice(0, head).map(plain), `<div class="cw-gap">${same.length - head - tail} 行没变</div>`, ...same.slice(same.length - tail).slice(0, tail).map(plain));
                continue;
            }
            while (i < d.length && d[i].t !== '=') i++;
            const part = d.slice(from, i);
            const del = part.filter((x) => x.t === '-').map((x) => x.s);
            const add = part.filter((x) => x.t === '+').map((x) => x.s);
            const pair = del.length === add.length;
            del.forEach((s, k) => out.push(`<div class="del">${pair ? mark(C.inlineDiff(s, add[k])[0]) : esc(s)}</div>`));
            add.forEach((s, k) => out.push(`<div class="add">${pair ? mark(C.inlineDiff(del[k], s)[1]) : esc(s)}</div>`));
        }
        return `<div class="cw-diff">${out.join('')}</div>`;
    }

    // ============================================
    // 弹窗、提示、下载
    // ============================================

    function toast(text, kind = '') {
        if (!S.root || !S.open) {
            if (window.toastr) window.toastr[kind === 'bad' ? 'error' : 'info'](text, '写卡工坊');
            return null;
        }
        const box = S.root.querySelector('.cw-toasts');
        const el = document.createElement('div');
        el.className = `cw-toast ${kind}`;
        el.setAttribute('role', 'status');
        el.textContent = text;
        box.append(el);
        // 只留最新一条，免得叠起来挡住内容
        while (box.children.length > 1) box.firstChild.remove();
        setTimeout(() => el.remove(), kind === 'bad' ? 7000 : 3500);
        return el;
    }

    /** buttons: [[文字, 值, 样式]]；返回 { value, root }，点外面算取消（null） */
    function dialog(title, html, buttons) {
        return new Promise((resolve) => {
            const m = document.createElement('div');
            m.className = 'cw-mask';
            m.innerHTML = `<div class="cw-dialog" role="dialog" aria-modal="true" aria-label="${esc(title)}"><h2>${esc(title)}</h2><div class="cw-dialog-body">${html}</div><div class="cw-dialog-btns">${buttons.map(([t, , c], i) => `<button type="button" class="cw-btn ${c || ''}" data-i="${i}">${esc(t)}</button>`).join('')}</div></div>`;
            const done = (v) => {
                m.remove();
                resolve(v);
            };
            m.addEventListener('click', (e) => {
                e.stopPropagation();
                const b = e.target.closest('[data-i]');
                if (e.target === m) done(null);
                else if (b) done({ value: buttons[b.dataset.i][1], root: m });
            });
            S.root.append(m);
            const f = m.querySelector('input,textarea');
            if (f) f.focus();
        });
    }
    async function confirmBox(title, text, yes = '确定', cls = 'pri') {
        const r = await dialog(title, text.split('\n').map((t) => note(t)).join(''), [['取消', false], [yes, true, cls]]);
        return !!(r && r.value);
    }
    async function promptBox(title, label, value, yes = '确定') {
        const r = await dialog(title, field(label, `<input class="cw-in" value="${esc(value)}">`), [['取消', false], [yes, true, 'pri']]);
        return r && r.value ? r.root.querySelector('input').value.trim() : '';
    }
    async function textBox(title, text) {
        const r = await dialog(title, `<pre class="cw-pre">${esc(text)}</pre>`, [['复制', 'copy'], ['关闭', false, 'pri']]);
        if (r && r.value === 'copy') copy(text);
    }

    async function copy(text) {
        let ok = true;
        try {
            await navigator.clipboard.writeText(text);
        } catch (e) {
            // 酒馆不是 https 时没有剪贴板接口
            const t = document.createElement('textarea');
            t.value = text;
            t.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
            S.root.append(t);
            t.select();
            ok = document.execCommand('copy');
            t.remove();
        }
        if (ok) toast('已复制');
        else toast('复制失败，长按文字手动复制', 'bad');
    }

    function download(data, name, type) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([data], { type }));
        a.download = name;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        toast(`已下载 ${name}`);
    }

    /** 返回选中的文件，没选时是空数组 */
    function pickFiles(accept = '', multiple = false) {
        return new Promise((resolve) => {
            const f = document.createElement('input');
            f.type = 'file';
            f.accept = accept;
            f.multiple = multiple;
            f.style.display = 'none';
            const done = () => {
                resolve([...f.files]);
                f.remove();
            };
            f.addEventListener('change', done);
            f.addEventListener('cancel', done);
            S.root.append(f);
            f.click();
        });
    }

    /** 先弹一句提示再做，出错弹原因 */
    async function busy(text, fn) {
        const tip = toast(text);
        try {
            return await fn();
        } catch (e) {
            console.error('[写卡工坊]', e);
            toast(e.message, 'bad');
            return undefined;
        } finally {
            if (tip) tip.remove();
        }
    }

    // ============================================
    // 跑 AI 任务
    // ============================================

    const taskOf = (p = S.p) => p && tasks.get(p.id);

    function beginTask(p, label) {
        const t = { label, ctl: new AbortController(), texts: new Map(), msg: '', started: Date.now() };
        tasks.set(p.id, t);
        live.set(p.id, p);
        return t;
    }
    function endTask(p) {
        tasks.delete(p.id);
        live.delete(p.id);
        return save(p);
    }

    /** 开一个任务：同一张卡一次只跑一个，不同的卡互不影响 */
    async function runTask(p, label, { done, back }, fn) {
        if (tasks.has(p.id)) return toast('这张卡还有任务在跑，等它跑完或先停止', 'bad');
        const t = beginTask(p, label);
        p.lastRun = null;
        go('run');
        let error = '';
        let calm = false; // 手动停止、没有要改的，都不算出错
        try {
            await fn(t);
        } catch (e) {
            calm = !!(e.aborted || e.calm);
            error = e.message;
            if (!calm) console.error('[写卡工坊]', e);
        }
        if (error) p.lastRun = { label, error, back };
        await endTask(p);
        const here = S.open && S.p === p;
        if (error) toast(`${label}：${error}`, calm ? '' : 'bad');
        else if (!here || S.screen !== 'run') toast(`${p.name}：${label}完成`);
        if (here) {
            if (S.screen === 'run' && !error) go(typeof done === 'function' ? done() : done);
            else if (S.screen === 'run' || S.screen === 'list') redraw();
        }
        return undefined;
    }

    const ask = (t, key, task, prompt, images) => askMessages(t, key, messagesFor(task, prompt, images));

    async function askMessages(t, key, messages) {
        const r = await ST.callAI(apiOf(), messages, {
            signal: t.ctl.signal,
            maxTokens: settings.maxTokens,
            temperature: settings.temperature,
            timeout: settings.timeout * 1000,
            retries: settings.retries,
            onText: (full, thinking) => {
                t.texts.set(key, thinking ? '（思考中）' : full);
                t.msg = '';
                liveUpdate();
            },
            onRetry: (msg, wait, n) => {
                t.msg = `${msg}，${wait} 秒后第 ${n} 次重试`;
                liveUpdate();
            },
        });
        t.msg = '';
        t.texts.set(key, r.text);
        return r;
    }

    let liveTimer = null;
    function liveUpdate() {
        if (liveTimer) return;
        liveTimer = setTimeout(() => {
            liveTimer = null;
            const t = taskOf();
            const live = S.open && t && S.root.querySelector('#cw-live');
            // 聊天气泡自己不滚动，滚的是整页
            const box = live && t.screen === 'talk' && S.screen === 'talk' ? S.root.querySelector('.cw-body') : live;
            if (!box) return;
            // 正在往上翻看时不抢滚动条
            const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
            live.textContent = liveText(t);
            if (atEnd) box.scrollTop = box.scrollHeight;
            S.root.querySelector('#cw-live-msg').textContent = liveMsg(t);
        }, 200);
    }
    const liveText = (t) => [...t.texts.values()].map((x) => (t.screen === 'talk' ? x : x.slice(-1500))).join('\n\n────────\n\n') || '等待回复…';
    const liveMsg = (t) => t.msg || `已收到 ${num([...t.texts.values()].reduce((a, x) => a + x.length, 0))} 字，用时 ${Math.round((Date.now() - t.started) / 1000)} 秒`;

    // ---------- 先聊想法 ----------

    const noThink = (s) => s.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '').trim();
    const talkOf = (p) => (p.talk = p.talk || { history: [], scope: '', images: [] });
    /** 聊的时候 AI 能看到的条目；状态栏又长又用不上，不算 */
    const talkItems = (p) => p.items.filter((x) => x.type !== 'status');
    /** scope：all 全文 / sel 只有选中的发全文 / dir 只有名称和摘要。没选过时看条目页有没有选 */
    const talkScope = (p) => {
        const sel = C.selection(talkItems(p), p.modes);
        const has = sel.edit.length + sel.ref.length > 0;
        const s = talkOf(p).scope || (has ? 'sel' : 'all');
        return s === 'sel' && !has ? 'dir' : s;
    };
    function talkMessages(p, extra) {
        const items = talkItems(p);
        const scope = talkScope(p);
        const full = items.filter((x) => scope === 'all' || (scope === 'sel' && C.modeOf(p.modes, x) !== 'off')).map((x) => x.id);
        const H = talkOf(p).history.map((m) => ({ role: m.user ? 'user' : 'assistant', content: m.text, ...(m.images && m.images.length ? { images: m.images } : {}) }));
        if (extra) H.push({ role: 'user', content: extra });
        return fillSlot('talk', [{ role: 'system', content: C.buildTalkPrompt({ items, full }) }, ...H]);
    }
    /** 预设里「本次任务」的位置换成一段对话 */
    function fillSlot(task, messages) {
        const MARK = '\u0001cw-slot\u0001';
        const all = messagesFor(task, MARK);
        all.splice(all.findIndex((m) => m.content === MARK), 1, ...messages);
        return all;
    }

    async function talkReply() {
        const p = S.p;
        const talk = talkOf(p);
        const t = beginTask(p, 'AI 回复');
        t.screen = 'talk';
        redraw();
        scrollEnd();
        try {
            const r = await askMessages(t, 'talk', talkMessages(p));
            talk.history.push({ user: false, text: noThink(r.text) });
        } catch (e) {
            toast(e.message, e.aborted ? '' : 'bad');
        }
        await endTask(p);
        if (!S.open || S.p !== p) toast(`${p.name}：AI 回复了`);
        else if (S.screen === 'talk') redraw();
        else if (S.screen === 'run') go('talk');
    }

    /** 聊定了：整理成要求，选好条目，去「修改要求」或「新建」 */
    function talkDone() {
        const p = S.p;
        const talk = talkOf(p);
        const items = talkItems(p);
        let next = 'ask';
        return runTask(p, '整理聊好的要求', { done: () => next, back: 'talk' }, async (t) => {
            const r = await askMessages(t, 'talk', talkMessages(p, C.TALK_DONE));
            const x = C.parseTalkReply(r.text, items);
            const images = talk.history.flatMap((m) => m.images || []).slice(-MAX_IMAGES);
            p.todo = x.made;
            if (x.edit.length) {
                setModes(p, x.edit, x.ref);
                p.instr = x.instr;
                p.askImages = images;
            } else if (x.made.length) {
                p.todoImages = images;
                if (S.p === p) useTodo(0);
                next = 'make';
            } else throw new Error('没聊出要改哪一条，说清楚改谁再整理');
        });
    }

    /** 把聊好的一条新条目填进新建页 */
    function useTodo(i) {
        const p = S.p;
        const [x] = p.todo.splice(i, 1);
        Object.assign(makeForm(), { mode: 'write', kind: x.kind, idea: x.idea, tags: {}, count: 1, images: [...(p.todoImages || [])] });
    }
    const todoCard = (p) => (p.todo && p.todo.length ? card(`<b>聊好的新条目，还有 ${p.todo.length} 条没写</b>${p.todo.map((x, i) => `${note(`${C.TYPES[x.kind]}：${x.idea}`)}${row(btn('去写这条', 'useTodo', i, 'grow') + btn('不写了', 'dropTodo', i))}`).join('')}`) : '');

    // ---------- 改条目 ----------

    const TOO_LONG = '回复到了最大输出长度，没写完。到接口设置把「最大输出」调大，或把「每批大小」调小';
    const addChange = (p, c) => p.pending.changes.push({ id: C.newId('c'), accept: true, note: '', ...c });
    /** images：这次用的附图，「只重写这一条」时还要带上 */
    function newPending(p, instr, renamed = [], images = []) {
        p.pending = { instr, renamed: [...renamed], changes: [], images };
        S.ui.ri = 0;
    }

    /** 条目多、内容长时先出计划 */
    const willPlan = (p, sel) => !p.ranges && (sel.edit.length > PLAN_OVER || total(sel.edit) > settings.batchTokens * 1.5);

    async function dropPending() {
        const p = S.p;
        if (tasks.has(p.id)) {
            toast('这张卡还有任务在跑，等它跑完或先停止', 'bad');
            return false;
        }
        if (pendingCount(p) && !(await confirmBox('还有没审的改动', `上次的 ${pendingCount(p)} 处改动还没保存，继续会丢掉它们。`, '丢掉并继续', 'bad'))) return false;
        p.pending = null;
        p.job = null;
        return true;
    }

    async function startEdit() {
        const p = S.p;
        const sel = C.selection(p.items, p.modes);
        const instr = (p.instr || '').trim();
        if (!sel.edit.length) return toast('先把至少一条标成「改」', 'bad');
        if (!instr) return toast('写一下想怎么改', 'bad');
        if (!(await dropPending())) return undefined;
        const ids = (x) => x.map((y) => y.id);
        const big = willPlan(p, sel);
        p.job = { kind: 'edit', task: big ? 'all' : 'edit', instr, edit: ids(sel.edit), ref: ids(sel.ref), off: ids(sel.off), ranges: p.ranges || null, refSummary: settings.refSummary, dir: settings.dir, unify: [], plan: null, batches: null, images: p.askImages || [] };
        if (big) return runPlan(p);
        p.job.batches = [{ ids: ids(sel.edit), status: 'todo' }];
        return runBatches(p);
    }

    function runPlan(p) {
        return runTask(p, '读全部条目，列改动计划', { done: 'plan', back: 'ask' }, async (t) => {
            const j = p.job;
            const edit = pickIds(p, j.edit);
            const r = await ask(t, 'plan', 'all', C.buildPlanPrompt({ edit, ref: pickIds(p, j.ref), off: pickIds(p, j.off), instr: C.withImages(j.instr, j.images.length), refSummary: j.refSummary, dir: j.dir }), j.images);
            const x = C.parsePlanReply(r.text, edit);
            j.unify = x.unify;
            j.plan = x.plan;
        });
    }

    function startPlanned() {
        const p = S.p;
        const j = p.job;
        const todo = pickIds(p, j.plan.filter((x) => x.change).map((x) => x.id));
        if (!todo.length) return toast('计划里没有要改的条目', 'bad');
        j.batches = C.makeBatches(todo, settings.batchTokens).map((ids) => ({ ids, status: 'todo' }));
        return runBatches(p);
    }

    /** 跑没跑完的批次。每批跑完就存一次，断了、停了都能接着跑 */
    function runBatches(p) {
        const tidy = p.job.kind === 'tidy';
        const label = tidy ? '整理成模板格式' : '修改条目';
        return runTask(p, label, { done: 'review', back: tidy ? 'tidy' : 'ask' }, async (t) => {
            const j = p.job;
            if (!p.pending) newPending(p, j.instr || label, j.unify, j.images);
            const queue = j.batches.filter((b) => b.status !== 'done');
            queue.forEach((b) => (b.status = 'todo'));
            // 酒馆当前连接一次只能跑一个请求
            const n = Math.max(1, Math.min(apiOf().kind === 'tavern' ? 1 : settings.concurrency, queue.length));
            const show = () => S.p === p && S.screen === 'run' && redraw();
            let fatal = null;
            const worker = async () => {
                for (let b = queue.find((x) => x.status === 'todo'); b && !fatal && !t.ctl.signal.aborted; b = queue.find((x) => x.status === 'todo')) {
                    b.status = 'run';
                    show();
                    try {
                        await (tidy ? tidyBatch : editBatch)(p, t, b);
                        b.status = 'done';
                        b.error = '';
                    } catch (e) {
                        b.status = e.aborted ? 'todo' : 'failed';
                        b.error = e.aborted ? '' : e.message;
                        // 手动停止、地址或密钥错误，后面的批次也不用跑了
                        if (e.aborted || e.retryable === false) fatal = e;
                    }
                    await save(p);
                    show();
                }
            };
            await Promise.all(Array.from({ length: n }, worker));
            if (fatal) throw fatal;
            const bad = j.batches.filter((b) => b.status !== 'done');
            if (bad.length) throw new Error(`${bad.length} 批没跑完：${bad[0].error}`);
            if (!p.pending.changes.length) throw Object.assign(new Error('AI 认为没有需要改的地方'), { calm: true });
        });
    }

    async function editBatch(p, t, b) {
        const j = p.job;
        const images = j.images || [];
        let left = pickIds(p, b.ids).filter((x) => !p.pending.changes.some((c) => c.itemId === x.id));
        // 回复里缺了几条、行号写错时，把这几条单独再要一次
        for (let k = 0; k < 2 && left.length; k++) {
            const others = pickIds(p, j.edit).filter((x) => !left.includes(x));
            const r = await ask(
                t,
                b.ids.join(),
                j.task,
                C.buildEditPrompt({
                    edit: left,
                    ref: pickIds(p, j.ref),
                    off: [...pickIds(p, j.off), ...others],
                    instr: C.withImages(j.instr, images.length),
                    ranges: j.ranges,
                    unify: j.unify,
                    plan: j.plan ? Object.fromEntries(j.plan.map((x) => [x.id, x.how])) : null,
                    refSummary: j.refSummary,
                    dir: j.dir,
                }),
                images,
            );
            const { results, renamed } = C.parseEditReply(r.text, left, j.ranges);
            p.pending.renamed.push(...renamed);
            for (const x of results.filter((y) => y.status === 'changed')) addChange(p, { op: 'edit', itemId: x.id, base: p.items.find((y) => y.id === x.id).content, content: x.content, keys: x.keys, name: x.name, note: x.note });
            const failed = results.filter((x) => x.status === 'failed');
            left = left.filter((x) => failed.some((f) => f.id === x.id));
            if (left.length && k === 1) throw new Error(r.truncated ? TOO_LONG : `「${left[0].name}」${failed[0].note}`);
        }
    }

    // ---------- 整理成模板格式 ----------

    const isTemplated = (it) => /<(world_view|character_design_|rule_setting_)/i.test(it.content);
    /** 不是模板格式的设定：有内容的角色字段，和没有模板标签、也没分好段的角色、世界观、规则条目 */
    const looseItems = (p) => p.items.filter((x) => x.content.trim().length > 40 && !isTemplated(x) && !x.locked && (['description', 'personality', 'scenario'].includes(x.field) || (x.kind === 'entry' && ['worldview', 'main', 'side', 'rule'].includes(x.type) && C.segments(x.content).length < 3)));

    async function startTidy() {
        const p = S.p;
        const ids = Object.keys(S.ui.tidy || {}).filter((id) => S.ui.tidy[id] && item(id));
        if (!ids.length) return toast('先选要整理的内容', 'bad');
        if (!(await dropPending())) return undefined;
        p.job = { kind: 'tidy', batches: ids.map((id) => ({ ids: [id], status: 'todo' })) };
        return runBatches(p);
    }

    async function tidyBatch(p, t, b) {
        const src = p.items.find((x) => x.id === b.ids[0]);
        if (!src) return;
        const queued = p.job.batches.flatMap((x) => x.ids);
        const others = [...p.items.filter((x) => x.kind === 'entry' && x.type !== 'status' && !queued.includes(x.id)), ...p.pending.changes.filter((c) => c.op === 'add').map((c) => c.item)];
        const r = await ask(t, src.id, 'tidy', C.buildTidyPrompt({ source: src, templates: templatesText(['worldview', 'main', 'side', 'rule']), others }));
        if (r.truncated) throw new Error(TOO_LONG);
        const items = C.parseCreateReply(r.text);
        if (!items.length) throw new Error('回复里没有整理好的条目');
        for (const it of items) {
            // 从世界书条目整理来的，沿用原来的灯、关键字和位置
            if (src.kind === 'entry') {
                it.raw = { ...C.clone(src.raw), uid: null, comment: it.name };
                it.constant = src.constant;
                it.enabled = src.enabled;
                it.keys = C.uniq([...(items.length === 1 ? src.keys : []), ...it.keys]);
            }
            addChange(p, { op: 'add', item: it, from: src.name });
        }
        addChange(p, { op: 'remove', itemId: src.id, base: src.content, note: '内容已经整理到新条目里，采用后原来这份会去掉。' });
    }

    // ---------- 新建 ----------

    async function startCreate() {
        const p = S.p;
        const f = S.ui.make;
        const kind = f.kind;
        const extract = f.mode === 'extract';
        const tags = Object.values(f.tags);
        const { images } = f;
        if (extract && !(f.text || '').trim()) return toast('先粘贴一段文字', 'bad');
        if (!extract && !(f.idea || '').trim() && !tags.length && !images.length) return toast('写几句想法、选几个标签，或者附一张图', 'bad');
        if (!(await dropPending())) return undefined;
        const ref = p.items.filter((x) => f.ref[x.id]);
        const label = extract ? '提取设定' : `新建${C.TYPES[kind]}`;
        return runTask(p, label, { done: 'review', back: 'make' }, async (t) => {
            const idea = C.withImages(f.idea, images.length);
            const prompt = extract
                ? C.buildExtractPrompt({ text: f.text, idea, templates: templatesText(['worldview', 'main', 'side', 'rule']), others: p.items.filter((x) => x.kind === 'entry' && x.type !== 'status') })
                : C.buildCreatePrompt({ types: [kind], template: templateOf(kind), idea, tags, ref, off: p.items.filter((x) => !ref.includes(x)), refSummary: settings.refSummary, dir: settings.dir, count: Number(f.count) || 1 });
            const r = await ask(t, 'make', 'create', prompt, images);
            const items = C.parseCreateReply(r.text);
            if (!items.length) throw new Error(r.truncated ? TOO_LONG : '回复里没有按格式写的条目，可以重试或换个预设');
            newPending(p, label, [], images);
            for (const it of items) addChange(p, { op: 'add', item: !extract && kind === 'status' ? C.newEntry('status', it.name, it.content, it.keys) : it });
            if (r.truncated) p.pending.warn = '回复没写完就到了最大输出长度，最后一条可能不全。';
        });
    }

    // ---------- 审阅 ----------

    async function commitPending() {
        const p = S.p;
        const list = p.pending.changes.filter((c) => c.accept);
        const edits = list.filter((c) => c.op === 'edit').map((c) => c.itemId);
        const { renamed, instr } = p.pending;
        p.items = C.applyChanges(p.items, list);
        const v = C.pushVersion(p, `${instr.replace(/\s+/g, ' ').slice(0, 40)}（${list.length} 处）`);
        p.pending = null;
        p.job = null;
        p.ranges = null;
        p.askImages = [];
        const changedIds = [...edits, ...list.filter((c) => c.op === 'add').map((c) => c.item.id)];
        const rel = edits.length ? C.findRelated(p.items, { changedIds, renamed }) : [];
        p.related = rel.length ? { list: rel, on: Object.fromEntries(rel.map((r) => [r.id, r.strong])), changedIds, renamed, instr } : null;
        await save();
        toast(`已保存第 ${v.n} 版`);
        go(p.related ? 'link' : 'list');
    }

    /** 一条改得不满意，带着一句话重写 */
    function refineChange(id) {
        const p = S.p;
        const c = p.pending.changes.find((x) => x.id === id);
        const msg = (S.form.refine || '').trim();
        if (!msg) return toast('写一句哪里不满意', 'bad');
        const src = c.op === 'add' ? c.item : item(c.itemId);
        if (!src) return toast('这一条已经不在了', 'bad');
        const it = { ...C.clone(src), locked: false, content: c.op === 'add' ? src.content : c.content };
        return runTask(p, `重写「${it.name}」`, { done: 'review', back: 'review' }, async (t) => {
            const rest = p.items.filter((x) => x.id !== it.id);
            const ref = rest.filter((x) => C.modeOf(p.modes, x) === 'ref');
            const images = p.pending.images || [];
            const r = await ask(t, 'refine', 'edit', C.buildEditPrompt({ edit: [it], ref, off: rest.filter((x) => !ref.includes(x)), instr: C.withImages(msg, images.length), refSummary: settings.refSummary, dir: settings.dir }), images);
            const { results, renamed } = C.parseEditReply(r.text, [it]);
            const x = results[0];
            if (x.status !== 'changed') throw new Error(x.note || 'AI 没有改动');
            p.pending.renamed.push(...renamed);
            const to = c.op === 'add' ? c.item : c;
            to.content = x.content;
            if (x.keys) to.keys = x.keys;
            if (x.name) to.name = x.name;
            c.accept = true;
            S.form.refine = '';
        });
    }

    // ============================================
    // 页面
    // ============================================

    const NAV = [
        ['list', '条目', 'M4 6h16M4 12h16M4 18h10'],
        ['make', '新建', 'M12 5v14M5 12h14'],
        ['check', '检查', 'M5 12l5 5L20 7'],
        ['chat', '试聊', 'M4 5h16v11H9l-5 4z'],
        ['ver', '版本', 'M12 7v5l3 2M21 12a9 9 0 1 1-3-6.7'],
    ];
    const isNav = (k) => NAV.some((x) => x[0] === k);
    const TITLE = { home: '写卡工坊', talk: '聊想法', pick: '选角色卡', batch: '批量导入', preset: '预设和模板', api: '接口设置', reverse: '逆向结果', convert: '转写卡助手对话', tidy: '整理成模板格式', detail: '编辑条目', ask: '修改要求', plan: '改动计划', run: '正在处理', review: '逐条审阅', link: '连带修改提醒', regex: '状态栏和正则预览', post: '发布帖', vdiff: '和现在对比' };
    const BACK = { convert: 'ver', tidy: 'list', detail: 'list', ask: 'list', plan: 'ask', run: 'list', review: 'list', link: 'list', regex: 'ver', post: 'ver', vdiff: 'ver' };

    const lampText = (it) => {
        if (it.kind !== 'entry') return '';
        const keys = it.keys.length ? `${it.keys.slice(0, 3).join('、')}${it.keys.length > 3 ? '等' : ''}` : '没有关键字';
        return `${it.enabled === false ? '已停用，' : ''}${it.constant ? '蓝灯' : `绿灯，${keys}`}，`;
    };

    function currentPrompt(p, sel) {
        const images = p.askImages || [];
        const o = { ...sel, instr: C.withImages(p.instr || '（还没写）', images.length), ranges: p.ranges, refSummary: settings.refSummary, dir: settings.dir };
        return willPlan(p, sel) ? messagesFor('all', C.buildPlanPrompt(o), images) : messagesFor('edit', C.buildEditPrompt(o), images);
    }
    /** 只算条目部分大约发多少 */
    function itemSize(sel) {
        const ref = settings.refSummary ? C.estimateTokens(C.refSection(sel.ref, true)) : total(sel.ref);
        return total(sel.edit) + ref + (settings.dir && sel.edit.length + sel.ref.length ? C.estimateTokens(C.dirSection(sel.off)) : 0);
    }

    function names() {
        let user = '用户';
        try {
            user = ST.ctx().name1 || user;
        } catch (e) {
            /* 用默认 */
        }
        return { user, char: S.p.card.data.name || '角色' };
    }

    /** 酒馆消息的样子：普通文字加上正则替换出来的网页 */
    function previewDoc(text) {
        const x = C.extractHtml(text);
        const base = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:12px;background:#171a20;color:#eef0f4;font:15px/1.7 system-ui,sans-serif;word-break:break-word}</style>';
        const plain = (t) => t.replace(/```\w*\n?/g, '').trim().replace(/\n/g, '<br>');
        if (!x) return base + plain(text);
        return x.before.trim() || x.after.trim() ? `${base}${plain(x.before)}${x.html}${plain(x.after)}` : x.html;
    }

    const BATCH_NAMES = { todo: '等待', run: '进行中', done: '完成', failed: '失败' };
    const batchList = (p) => {
        const L = (p.job && p.job.batches) || [];
        return L.map((b, i) => `<div class="cw-send"><i class="b-${b.status}">${BATCH_NAMES[b.status]}</i><span class="grow">${L.length > 1 ? `第 ${i + 1} 批：` : ''}${esc(pickIds(p, b.ids).map((x) => x.name).join('、'))}${b.error ? `<span class="cw-note warn">${esc(b.error)}</span>` : ''}</span></div>`).join('');
    };

    /** 每个页面返回 HTML，或者 { body, foot } */
    const SCREENS = {
        home() {
            const shelf = S.shelf.map((m) => {
                const t = tasks.get(m.id);
                const st = t ? `${t.label}中` : m.running ? '有没跑完的修改' : m.pending ? `${m.pending} 处改动没审` : '';
                return card(`<h3>${esc(m.name)}</h3>${note(`${m.count} 条，第 ${m.version} 版，${when(m.updated)}${st ? `，${st}` : ''}`)}${row(btn('打开', 'openProject', m.id, 'pri grow') + btn('改名', 'renameProject', m.id) + btn('删除', 'deleteProject', m.id, 'ghost-bad'))}`);
            });
            const cur = ST.currentCharacter();
            return [
                h('卡架'),
                shelf.join('') || card(note('还没有卡。从下面选一种方式添加。')),
                h('添加一张卡'),
                cur ? srcCard(`当前聊天的角色：${cur.name}`, '直接读这张卡和它绑定的世界书', 'openChar', cur.avatar) : '',
                srcCard('从酒馆里选', '搜索角色卡名字', 'goTo', 'pick'),
                srcCard('导入 PNG 或 JSON', '角色卡、世界书都行，自动拆成条目', 'fromFile'),
                srcCard('读取写卡助手的聊天', '收进当前聊天里的 [start] [end] 内容，同名只取最新版', 'fromChat'),
                srcCard('从零开始', '先写世界观，再写人物', 'fromBlank'),
                h('批量处理'),
                srcCard('批量导入世界书和正则', '一次选多张卡，导入内嵌世界书并绑定', 'goTo', 'batch'),
                h('设置'),
                srcCard('预设和模板', '导入酒馆预设，调条目开关和顺序，按任务切换', 'goSet', 'preset'),
                srcCard('接口设置', `现在用：${apiName()}`, 'goSet', 'api'),
                `<p class="cw-note cw-center">写卡工坊 ${C.VERSION}</p>`,
            ].join('');
        },

        pick() {
            const q = (S.form.pickq || '').trim().toLowerCase();
            const all = ST.listCharacters().filter((x) => x.name.toLowerCase().includes(q));
            return [
                field('搜索', input('pickq', S.form.pickq || '', 'data-live="1" placeholder="角色名"')),
                note(`${all.length} 张${all.length > 60 ? '，只列前 60 张，输入名字缩小范围' : ''}`),
                ...all.slice(0, 60).map((x) => srcCard(x.name, x.avatar, 'openChar', x.avatar)),
            ].join('');
        },

        reverse() {
            const p = S.p;
            const loose = looseItems(p);
            const n = (k) => p.items.filter((x) => x.kind === k).length;
            const one = (it) => card(
                [
                    row(`<b class="grow">${esc(it.name)}</b>${it.kind === 'entry' ? select(`type:${it.id}`, it.type, TYPE_OPTS, `aria-label="${esc(it.name)}的类型"`, 'cw-fix') : `<span class="cw-note">${C.TYPES[it.type]}</span>`}`),
                    note(`${lampText(it)}约 ${num(tok(it))} token`),
                    it.kind === 'entry' && !it.constant && !it.keys.length && it.enabled !== false ? note('绿灯却没有关键字，永远不会触发', 'warn') : '',
                ].join(''),
                'tight',
            );
            return {
                body: [
                    card(`${h(p.name)}${note(`拆出 ${n('entry')} 个世界书条目、${n('field')} 个角色字段、${n('greeting')} 个开场白，${C.regexOf(p).length} 个正则。分类不对可以改。`)}${note('灯、关键字、位置、深度、顺序都跟着条目保存，写回时自动带上，不用再回填。')}`),
                    loose.length ? card(`${h(`${loose.length} 处设定不是模板格式`)}${note('比如大段散文，或者人设写在角色描述里。可以让 AI 整理成写卡助手的格式，信息不会删。')}${btn('选择并整理', 'goTidy', '', 'pri')}`) : '',
                    ...p.items.map(one),
                ].join(''),
                foot: btn('转写卡助手对话', 'goConvert', '', 'grow') + btn('进工坊编辑', 'goTo', 'list', 'pri grow'),
            };
        },

        tidy() {
            const p = S.p;
            const sel = (S.ui.tidy = S.ui.tidy || Object.fromEntries(looseItems(p).map((x) => [x.id, true])));
            const list = p.items.filter((x) => x.kind !== 'greeting' && x.type !== 'status' && x.field !== 'creator_notes' && !x.locked && x.content.trim());
            return {
                body: [
                    card(note('每一份单独发给 AI，原文的信息全部保留，只换成模板的格式。一段里写了几个人会拆成几条。整理完逐条审阅，采用以后原来那份才会去掉。')),
                    ...list.map((x) => pickCard('tidyPick', x.id, sel[x.id], x.name, sel[x.id] ? '整理' : '', `${C.TYPES[x.type]}，${isTemplated(x) ? '已经是模板格式，' : ''}约 ${num(tok(x))} token：${C.summaryOf(x, 60)}`)),
                ].join(''),
                foot: `<div class="grow">已选 ${list.filter((x) => sel[x.id]).length} 份</div>${btn('开始整理', 'startTidy', '', 'pri')}`,
            };
        },

        convert() {
            const blocks = C.toHelperBlocks(S.p.items);
            const sel = (S.ui.conv = S.ui.conv || Object.fromEntries(blocks.map((b) => [b.id, true])));
            const cur = ST.currentCharacter();
            return {
                body: [
                    card(`${note('想继续用原来的写卡助手时走这里。每条都转成它认的 [start] [end] 格式，缺的名字会补上，配角的关键字写进 nicknames。')}${note(cur ? `会写进当前聊天：${cur.name}` : '酒馆现在没有打开角色聊天，只能复制。', ST.inHelperChat() ? '' : 'warn')}`),
                    row(field('写成谁的消息', select('convRole', S.ui.convRole || 'ai', [['ai', 'AI 消息'], ['user', '用户消息']])) + field('怎么分楼层', select('convSplit', S.ui.convSplit || 'each', [['each', '每条一楼'], ['merge', '合并，角色各一楼']]))),
                    blocks.map((b) => pickCard('convPick', b.id, sel[b.id], b.title, sel[b.id] ? '转换' : '', '')).join('') || card(note('没有能转换的条目。写卡助手只认世界观、角色、规则和开场白。')),
                ].join(''),
                foot: btn('看内容', 'convView') + btn('复制', 'convCopy') + btn(`写入聊天（${blocks.filter((b) => sel[b.id]).length}）`, 'convWrite', '', 'pri grow'),
            };
        },

        list() {
            const p = S.p;
            const sel = C.selection(p.items, p.modes);
            const t = taskOf(p);
            const left = t ? 0 : leftBatches(p);
            const n = pendingCount(p);
            const seg = (it, m, text) => {
                const on = C.modeOf(p.modes, it) === m;
                const lock = m === 'edit' && it.locked;
                return `<button type="button" class="${on ? `on ${m}` : ''}" aria-pressed="${on}" data-act="mode" data-arg="${it.id}|${m}" ${lock ? 'disabled title="已锁定"' : ''}>${lock ? '锁' : text}</button>`;
            };
            let banner = '';
            if (t) banner = card(row(`<span class="grow">${esc(t.label)}中</span>${btn('查看', 'goTo', t.screen || 'run')}`));
            else if (left) banner = card(`${row(`<span class="grow">上次还有 ${left} 批没跑完</span>${btn('接着跑', 'resume', '', 'pri')}`)}${n ? btn(`先审已完成的 ${n} 处`, 'goTo', 'review') : ''}`);
            else if (n) banner = card(row(`<span class="grow">${n} 处改动等你审阅</span>${btn('去审阅', 'goTo', 'review', 'pri')}`));
            return {
                body: [
                    banner,
                    todoCard(p),
                    `<div class="cw-3">${btn('全部改', 'modeAll', 'edit')}${btn('全部参考', 'modeAll', 'ref')}${btn('全不发', 'modeAll', 'off')}</div>`,
                    note('「改」会发全文并允许改动，「参考」只给 AI 看，「不发」默认只附名称和一句摘要。点名字可以编辑、锁定。'),
                    ...p.items.map((it) => `<div class="cw-item ${it.enabled === false ? 'dim' : ''}"><button type="button" class="cw-item-n" data-act="detail" data-arg="${it.id}"><b>${esc(it.name)}</b><span class="cw-note">${C.TYPES[it.type]}，${esc(lampText(it))}${num(tok(it))}</span></button><div class="cw-seg">${seg(it, 'edit', '改')}${seg(it, 'ref', '参考')}${seg(it, 'off', '不发')}</div></div>`),
                    p.items.length ? '' : card(note('还没有条目，去「新建」写第一条。')),
                    row(btn('整理成模板格式', 'goTidy', '', 'grow') + btn('加空白条目', 'addBlank', '', 'grow')),
                ].join(''),
                foot: `<div class="grow"><b>改 ${sel.edit.length} 条，参考 ${sel.ref.length} 条</b><span class="cw-note">约 ${num(itemSize(sel))} / 全卡 ${num(total(p.items))} token</span></div>${btn('聊想法', 'goTalk')}${btn('写修改要求', 'goAsk', '', 'pri')}`,
            };
        },

        detail() {
            const it = item(S.ui.detail);
            if (!it) return card(note('这一条已经不在了。'));
            const d = S.form.d;
            const pick = S.ui.segs;
            const pos = C.POSITIONS.some((x) => Number(x[0]) === Number(d.position)) ? C.POSITIONS : [...C.POSITIONS, [d.position, `其他（${d.position}）`]];
            const segs = C.segments(d.content);
            const meta = it.kind !== 'entry' ? '' : card(
                [
                    row(field('类型', select('d.type', d.type, TYPE_OPTS)) + field('触发方式', select('d.constant', d.constant ? '1' : '', [['1', '蓝灯，常驻'], ['', '绿灯，关键字']]))),
                    field('关键字（逗号分隔）', input('d.keys', d.keys)),
                    row(field('位置', select('d.position', d.position, pos)) + field('顺序', input('d.order', d.order, 'type="number" inputmode="numeric"')) + (Number(d.position) === 4 ? field('深度', input('d.depth', d.depth, 'type="number" inputmode="numeric"')) : '')),
                    toggle('d.enabled', d.enabled, '启用这一条'),
                ].join(''),
            );
            return {
                body: [
                    field(it.kind === 'entry' ? '条目名' : '名字', input('d.name', d.name, it.kind === 'field' ? 'disabled' : '')),
                    meta,
                    card(toggle('d.locked', d.locked, '锁定：AI 只能看，不能改')),
                    field(`正文（约 ${num(C.estimateTokens(d.content))} token）`, area('d.content', d.content, 14)),
                    segs.length > 1 && !d.locked ? `${h('只让 AI 改其中几段')}${note('选中的才允许改，其余段落锁住。')}${segs.map((s) => pickCard('segPick', s.key, pick[s.key], s.key, pick[s.key] ? '改这段' : '', s.text.replace(/\s+/g, ' ').slice(0, 70))).join('')}` : '',
                    it.kind === 'field' ? '' : btn('删除这一条', 'deleteItem', it.id, 'ghost-bad'),
                ].join(''),
                foot: btn('保存', 'saveDetail', '', 'grow') + (d.locked ? '' : btn(Object.values(pick).some(Boolean) ? '让 AI 改选中段' : '让 AI 改这条', 'aiDetail', '', 'pri grow')),
            };
        },

        talk() {
            const p = S.p;
            const talk = talkOf(p);
            const run = taskOf(p);
            const H = talk.history;
            const scope = talkScope(p);
            const sel = C.selection(talkItems(p), p.modes);
            const n = sel.edit.length + sel.ref.length;
            const opts = [['all', '全部条目的全文'], ...(n ? [['sel', `条目页选中的 ${n} 条全文，其余摘要`]] : []), ['dir', '只有名称和摘要']];
            const msg = (m) => `<div class="cw-msg ${m.user ? 'me' : ''}"><div class="cw-msg-t">${esc(m.text)}</div>${(m.images || []).length ? `<div class="cw-chips">${m.images.map((u, i) => `<span class="cw-thumb"><img src="${esc(u)}" alt="附图 ${i + 1}"></span>`).join('')}</div>` : ''}</div>`;
            const replied = H.some((m) => !m.user);
            return {
                body: [
                    card(`${note('先商量，不动条目。聊定了点「按聊好的改」，AI 会整理出修改要求、选好要改的条目，你看过再开始。')}${field('AI 能看到', select('talkScope', scope, opts))}${note(`每轮约发 ${num(messageTokens(talkMessages(p)))} token`)}`),
                    ...H.map(msg),
                    run ? `<div class="cw-msg"><div class="cw-msg-t" id="cw-live">${esc(run.screen === 'talk' ? liveText(run) : `${run.label}中，等它跑完再聊`)}</div><p class="cw-note" id="cw-live-msg">${esc(liveMsg(run))}</p></div>` : '',
                    run ? '' : row(`${btn('附图', 'talkImg')}${H.length ? btn('撤回上一句', 'talkUndo') + btn(H[H.length - 1].user ? '重新发送' : '换个回答', 'talkRetry') + btn('清空', 'talkClear', '', 'ghost-bad') : ''}`),
                    !run && (S.ui.talkImg || talk.images.length) ? imageBox('talk', talk.images, '跟着下一句话一起发。模型要支持看图。') : '',
                    !run && replied ? btn('按聊好的改', 'talkDone', '', 'pri') : '',
                ].join(''),
                foot: run ? btn('停止', 'stop', '', 'ghost-bad grow') : `<textarea class="cw-in" data-in="talkSay" rows="2" aria-label="和 AI 聊" placeholder="说说你的想法，不用想得很完整">\n${esc(S.form.talkSay || '')}</textarea>${btn('发送', 'talkSend', '', 'pri')}`,
            };
        },

        ask() {
            const p = S.p;
            const sel = C.selection(p.items, p.modes);
            const big = willPlan(p, sel);
            const images = p.askImages || [];
            const off = sel.off.filter((x) => x.type !== 'status');
            const edit = (it) => {
                const r = p.ranges && p.ranges[it.id];
                return line(`${esc(it.name)}${r ? `<span class="cw-note">只改：${esc(r.map((x) => x[2]).join('、'))}</span>` : ''}`, num(tok(it)), '<i class="edit">改</i>');
            };
            const ref = (it) => line(esc(it.name), num(settings.refSummary ? C.estimateTokens(C.summaryOf(it, 160)) : tok(it)), '<i class="ref">参考</i>');
            const quick = [['统一口吻', '统一口吻，语气前后一致'], ['精简字数', '精简字数，信息不减'], ['补充细节', '补充细节，写得更具体'], ['去掉空话', '去掉空泛的形容和重复']];
            return {
                body: [
                    btn('还没想好？先和 AI 聊聊', 'goTalk'),
                    field('想怎么改？', area('instr', p.instr || '', 5, '比如：时代改成近未来，人物身份、称呼和物件跟着统一')),
                    `<div class="cw-chips">${quick.map(([a, b]) => chip(a, 'quick', b)).join('')}</div>`,
                    imageBox('ask', images, '想让 AI 看图改设定时加，比如「外貌按图改」。模型要支持看图。'),
                    card(
                        [
                            h('这次会发给 AI'),
                            ...sel.edit.map(edit),
                            ...sel.ref.map(ref),
                            settings.dir && off.length ? line(`其余 ${off.length} 条的名称和摘要`, num(C.estimateTokens(C.dirSection(sel.off)))) : '',
                            images.length ? line(`附图 ${images.length} 张`, big ? '计划和每批都带，token 另算' : 'token 另算') : '',
                            `<div class="cw-sum"><b>连预设和格式说明共约 ${num(messageTokens(currentPrompt(p, sel)))} token</b></div>`,
                            big ? note('条目比较多，会先读一遍全部条目列出计划，你确认后再分批改。') : '',
                        ].join(''),
                    ),
                    card(`<b>不会发</b>${note('聊天记录、旧版本、上次的对话，以及「不发」条目的正文。AI 只回改动的行，没改的不重复输出。')}`),
                    card(`${toggle('refSummary', settings.refSummary, '参考条目只发摘要')}${toggle('dir', settings.dir, '附上其余条目的名称和摘要')}${row(`<span class="grow">预设：${esc(presetNameFor(big ? 'all' : 'edit'))}</span>${btn('换预设', 'goSet', 'preset')}`)}${row(`<span class="grow">接口：${esc(apiName())}</span>${btn('设置', 'goSet', 'api')}`)}`),
                ].join(''),
                foot: btn('看提示词', 'viewPrompt') + btn(big ? '先出改动计划' : `发送，改 ${sel.edit.length} 条`, 'startEdit', '', 'pri grow'),
            };
        },

        plan() {
            const j = S.p.job;
            if (!j || !j.plan) return card(note('没有计划。'));
            const one = (x) => {
                const it = item(x.id);
                return it ? card(`${row(`<b class="grow">${esc(it.name)}</b>${toggle(`plan:${x.id}`, x.change, '改')}`)}${x.change ? area(`how:${x.id}`, x.how, 2) : note(x.how || '不用改')}`, 'tight') : '';
            };
            return {
                body: [
                    card(note('先定好统一的说法，再分批改，前后才不会打架。不同意的可以取消或改写。')),
                    field('全卡统一的说法（一行一个，旧 → 新）', area('unify', j.unify.map((x) => `${x.old} → ${x.neu}`).join('\n'), Math.min(8, Math.max(3, j.unify.length + 1)))),
                    ...j.plan.map(one),
                ].join(''),
                foot: btn('重新列', 'replan') + btn(`按计划改 ${j.plan.filter((x) => x.change).length} 条`, 'startPlanned', '', 'pri grow'),
            };
        },

        run() {
            const p = S.p;
            const t = taskOf(p);
            if (!t) {
                const l = p.lastRun;
                return {
                    body: card(`${h(l ? l.label : '没有正在跑的任务')}${l ? note(l.error, 'warn') : ''}${batchList(p)}`),
                    foot: (pendingCount(p) ? btn(`审阅已完成的 ${pendingCount(p)} 处`, 'goTo', 'review', 'grow') : btn('返回', 'goTo', (l && l.back) || 'list', 'grow')) + (leftBatches(p) ? btn('接着跑', 'resume', '', 'pri grow') : ''),
                };
            }
            return {
                body: `${card(`${h(t.label)}<p class="cw-note" id="cw-live-msg">${esc(liveMsg(t))}</p>${batchList(p)}`)}<pre class="cw-pre cw-live" id="cw-live">${esc(liveText(t))}</pre>${note('可以切到别的页面或关掉窗口，会在后台接着跑。切到别的 App 时会尽量保持运行，万一断了，已完成的批次不会丢。')}`,
                foot: btn('停止', 'stop', '', 'ghost-bad grow'),
            };
        },

        review() {
            const p = S.p;
            if (!pendingCount(p)) return card(`${h('没有待审的改动')}${btn('去条目页', 'goTo', 'list', 'pri')}`);
            const L = p.pending.changes;
            const i = (S.ui.ri = Math.min(Math.max(0, S.ui.ri || 0), L.length - 1));
            const c = L[i];
            const it = c.op === 'add' ? c.item : item(c.itemId);
            let body = card(note('这一条已经从卡里删掉了，采用也不会有变化。', 'warn'));
            if (it && c.op === 'add') body = card(`<b class="ok">新条目：${C.TYPES[it.type]}${it.kind === 'entry' ? `，${esc(it.constant ? '蓝灯' : `绿灯，${it.keys.join('、') || '没有关键字'}`)}` : ''}</b>${c.from ? note(`整理自「${c.from}」`) : ''}<pre class="cw-pre">${esc(it.content)}</pre>`);
            else if (it && c.op === 'remove') body = card(`<b class="bad">去掉原来的「${esc(it.name)}」</b>${note(c.note)}<pre class="cw-pre">${esc(it.content)}</pre>`);
            else if (it) {
                body = card(
                    [
                        c.name && c.name !== it.name ? note(`条目名：${it.name} → ${c.name}`) : '',
                        c.keys ? note(`关键字：${it.keys.join('、') || '无'} → ${c.keys.join('、')}`) : '',
                        diffHtml(it.content, c.content),
                        it.kind === 'entry' ? note('灯、位置、深度和顺序保持原样。') : '',
                        c.note ? note(c.note, 'warn') : '',
                        it.content === c.base ? '' : note('发给 AI 以后你又改过这一条，采用会盖掉你的改动。', 'warn'),
                    ].join(''),
                );
            }
            return {
                body: [
                    p.pending.warn ? card(note(p.pending.warn, 'warn')) : '',
                    row(`<div class="grow"><h2>${esc(it ? it.name : '已删除的条目')}</h2>${note(`第 ${i + 1} 处，共 ${L.length} 处`)}</div>${btn('上一条', 'rev', -1, '', i ? '' : 'disabled')}${btn('下一条', 'rev', 1, '', i < L.length - 1 ? '' : 'disabled')}`),
                    body,
                    `<div class="cw-2">${btn('保留原来', 'accept', 0, c.accept ? '' : 'bad', `aria-pressed="${!c.accept}"`)}${btn('采用', 'accept', 1, c.accept ? 'pri' : '', `aria-pressed="${!!c.accept}"`)}</div>`,
                    c.op === 'remove' || !it ? '' : card(`${field('这条不满意，再说一句', input('refine', S.form.refine || '', 'placeholder="比如：语气再冷一点"'))}${row(btn('只重写这一条', 'refine', c.id, 'grow') + btn('自己改', 'handEdit', c.id, 'grow'))}`),
                    row(btn('全部采用', 'acceptAll', '', 'grow') + btn('全部丢掉', 'dropAll', '', 'ghost-bad grow')),
                ].join(''),
                foot: `<div class="grow">采用 ${L.filter((x) => x.accept).length} / ${L.length} 处</div>${btn('保存为新版本', 'commit', '', 'pri')}`,
            };
        },

        link() {
            const r = S.p.related;
            if (!r) return card(note('没有需要连带修改的条目。'));
            const list = r.list.filter((x) => item(x.id));
            const n = list.filter((x) => r.on[x.id]).length;
            return {
                body: [
                    card(`${h(`还有 ${list.length} 条和刚才的修改有关`)}${note('新版本已经保存。下面这些这次没改，写着旧说法的默认选中，只是提到人名的你看着办。')}`),
                    ...list.map((x) => pickCard('relPick', x.id, r.on[x.id], item(x.id).name, r.on[x.id] ? '一起改' : '不改', x.why)),
                    note('查找在本地完成，不花 token。'),
                ].join(''),
                foot: btn('这次不改', 'goTo', 'list') + btn(`接着改这 ${n} 条`, 'relGo', '', 'pri grow', n ? '' : 'disabled'),
            };
        },

        make() {
            const p = S.p;
            const f = makeForm();
            const ht = settings.helperTags || {};
            const head = `<div class="cw-2">${btn('按想法写', 'makeMode', 'write', f.mode === 'write' ? 'pri' : '')}${btn('从文字里提取', 'makeMode', 'extract', f.mode === 'write' ? '' : 'pri')}</div>`;
            const fromChat = card(`<b>从写卡助手的聊天收进来</b>${note('当前聊天里有新写的内容时，同名的更新、没有的新增，先审阅再保存。')}${btn('读取当前聊天', 'mergeChat')}`);
            if (f.mode === 'extract') {
                return {
                    body: [head, field('粘贴小说片段、设定草稿', area('make.text', f.text || '', 9, '拆成人物、地点和规则条目')), field('补充要求（可不填）', area('make.idea', f.idea || '', 2)), imageBox('make', f.images, '文字配了图时一起发给 AI。模型要支持看图。'), fromChat].join(''),
                    foot: btn('开始提取', 'startCreate', '', 'pri grow'),
                };
            }
            const all = { worldview: [...C.TAGS.worldview, ...(ht.worldview || [])], rule: [...C.TAGS.rule, ...(ht.rule || [])], style: [...C.TAGS.style, ...(ht.style || [])] };
            const groups = { worldview: [['世界观', all.worldview]], main: [['角色', C.TAGS.character]], side: [['角色', C.TAGS.character]], rule: [['规则', all.rule]], greeting: [['场景', C.TAGS.greeting], ['文风', all.style]], status: [] }[f.kind];
            const refs = p.items.filter((x) => f.ref[x.id]);
            return {
                body: [
                    head,
                    btn('还没想好？先和 AI 聊聊', 'goTalk'),
                    todoCard(p),
                    `<div class="cw-3">${['worldview', 'main', 'side', 'rule', 'greeting', 'status'].map((k) => btn(C.TYPES[k], 'makeKind', k, f.kind === k ? 'pri' : '')).join('')}</div>`,
                    field('你的想法', area('make.idea', f.idea || '', 5, '几句话就够，缺的由 AI 补全')),
                    imageBox('make', f.images, 'AI 会看图写外貌、衣着和气质，只附图不写想法也行。模型要支持看图。'),
                    ...groups.map(([g, list]) => card(`<b>${g}标签</b><div class="cw-chips">${list.map((t) => chip(t.name, 'tag', t.name, f.tags[t.name])).join('')}</div>`)),
                    groups.length && f.kind !== 'main' && f.kind !== 'side' && !settings.helperTags ? btn('读取写卡助手里的世界观、规则、文风标签', 'helperTags') : '',
                    f.kind === 'greeting' || f.kind === 'side' ? field('写几个', select('make.count', f.count || 1, [1, 2, 3, 4, 5].map((n) => [n, n]))) : '',
                    p.items.length ? card(`<b>参考已有设定</b>${note(refs.length ? `发全文，约 ${num(total(refs))} token。没选的只附名称和摘要。` : '没选，已有条目只附名称和摘要。')}<div class="cw-chips">${p.items.filter((x) => x.type !== 'status').map((x) => chip(x.name, 'makeRef', x.id, f.ref[x.id])).join('')}</div>`) : '',
                    fromChat,
                ].join(''),
                foot: btn(`生成${C.TYPES[f.kind]}`, 'startCreate', '', 'pri grow'),
            };
        },

        check() {
            const p = S.p;
            const probe = S.form.probe || '';
            const hits = C.triggered(p.items, probe);
            const local = C.localCheck(p.items);
            const fix = { dup: '重复的部分只留一处，其他不动。', long: '精简字数，信息不减，去掉重复和空泛的描述。' };
            const ai = p.issues;
            const aiCard = (x, i) => card(`<b>${esc(pickIds(p, x.ids).map((y) => y.name).join(' 和 '))}</b>${note(x.text)}${x.how ? note(`建议：${x.how}`) : ''}${row(btn('交给 AI 改', 'fixIssue', i, 'grow') + btn('不是问题', 'dropIssue', i))}`);
            const localCard = (x) => card(`<b>${esc(x.title)}</b>${note(x.text)}${row((fix[x.kind] ? btn('交给 AI 改', 'fixLocal', `${x.ids.join()}|${fix[x.kind]}`, 'grow') : '') + x.ids.slice(0, 2).map((id) => btn(x.ids.length > 1 ? `打开${item(id).name.slice(0, 8)}` : '打开条目', 'detail', id, 'grow')).join(''))}`);
            return [
                card(`${h('触发测试')}${field('打一句话，看哪些条目会被带出来', input('probe', probe, 'data-live="1" placeholder="比如：我去茶馆找老板娘"'))}${hits.map((x) => line(esc(item(x.id).name), esc(x.why))).join('') || note('没有条目会触发')}${note('只看关键字，不算概率、分组和递归。')}`),
                card(`${h('设定矛盾')}${note(`让 AI 读全部条目找前后对不上的地方，约 ${num(total(p.items.filter((x) => x.type !== 'status')))} token。状态栏不发。`)}${btn(ai ? '重新检查' : '开始检查', 'aiCheck', '', 'pri')}`),
                ai ? ai.map(aiCard).join('') || card(note('没有发现矛盾。')) : '',
                ai && ai.length > 1 ? btn(`${ai.length} 个问题一起交给 AI 改`, 'fixAllIssues') : '',
                h(local.length ? `本地体检，${local.length} 个问题` : '本地体检，没有问题'),
                ...local.map(localCard),
                card(`${h('全卡改名')}${note('条目、关键字、开场白、正则一起替换，不用 AI。先列出每一处再动手。')}${row(field('原名', input('rnFrom', S.form.rnFrom || '')) + field('改成', input('rnTo', S.form.rnTo || '')))}${btn('看会改哪些地方', 'rename')}`),
            ].join('');
        },

        chat() {
            const p = S.p;
            const t = p.tryChat;
            const greets = p.items.filter((x) => x.kind === 'greeting');
            const run = taskOf(p);
            const bad = S.ui.bad;
            const fixable = p.items.filter((x) => !x.locked && x.kind !== 'greeting');
            const guess = bad && (fixable.find((x) => x.id === S.ui.badItem) || C.guessItem(p.items, bad.hits || [], bad.text));
            const msg = (m, i) => `<div class="cw-msg ${m.user ? 'me' : ''}"><div class="cw-msg-t">${esc(m.text)}</div>${!m.user && m.hits ? note(`带出：${pickIds(p, m.hits).map((x) => x.name).join('、') || '无'}`) : ''}${m.user || !m.hits ? '' : btn('这里不对，去改设定', 'chatBad', i)}</div>`;
            return {
                body: [
                    card(`<b>正在用第 ${p.versions[p.versions.length - 1].n} 版试聊</b>${note('只在这里聊，不会进酒馆的聊天记录，也不用先写回角色卡。')}${row((greets.length ? select('chatGreet', S.ui.chatGreet || (t && t.greet) || greets[0].id, greets.map((g) => [g.id, g.name]), 'aria-label="开场白"', 'grow') : '') + btn(t ? '重新开始' : '开始', 'chatNew', '', t ? '' : 'pri'))}`),
                    ...(t ? t.history.map(msg) : []),
                    run ? card(row(`<span class="grow">${esc(run.label)}中…</span>${btn('停止', 'stop', '', 'ghost-bad')}`)) : '',
                    bad && !run ? card(`${field('哪里不对？', area('badNote', S.form.badNote || '', 3, '比如：她话少，不会主动把消息全说出来'))}${field('改哪一条', select('badItem', guess ? guess.id : '', fixable.map((x) => [x.id, `${C.TYPES[x.type]} ${x.name}`])))}${btn('带着这句话去改', 'chatFix', '', 'pri')}`) : '',
                ].join(''),
                foot: `${input('say', S.form.say || '', `placeholder="说点什么" aria-label="试聊输入" ${t ? '' : 'disabled'}`)}${btn('重来', 'chatRetry', '', '', t && t.history.some((m) => m.user) && !run ? '' : 'disabled')}${btn('发送', 'chatSend', '', 'pri', t && !run ? '' : 'disabled')}`,
            };
        },

        ver() {
            const p = S.p;
            const st = p.source.type === 'character';
            const rx = C.regexOf(p).length;
            const ver = (v, i) => card(`${row(`<b class="grow">第 ${v.n} 版${i ? '' : '（现在）'}</b><span class="cw-note">${when(v.time)}</span>`)}<div>${esc(v.note)}</div>${i ? row(btn('对比、单条退回', 'vdiff', v.n, 'grow') + btn('整卡退回', 'restoreVer', v.n, 'grow')) : ''}`);
            return [
                card(
                    [
                        h('输出'),
                        st ? btn('写回酒馆里的这张卡', 'writeBack', '', 'pri') : '',
                        `<div class="cw-2">${btn('存成酒馆新卡', 'saveNew', '', st ? '' : 'pri')}${btn('导出 PNG', 'exportPng')}${btn('导出 JSON', 'exportJson')}${btn('导出世界书', 'exportWorld')}${btn('转写卡助手对话', 'goConvert')}${btn('生成发布帖', 'goTo', 'post')}</div>`,
                        p.backup ? `${note(`写回前自动备份过原卡（${when(p.backup.time)}）。`)}${btn('用备份还原酒馆里的卡', 'restoreBackup')}` : st ? note('写回前会自动备份原卡。') : '',
                    ].join(''),
                ),
                card(row(`<span class="grow">状态栏和正则（${rx} 个）</span>${btn('预览', 'goTo', 'regex', '', rx ? '' : 'disabled')}`)),
                h('历史版本'),
                note('每次修改自动存一份，只存在本地，不会发给 AI。'),
                ...[...p.versions].reverse().map(ver),
            ].join('');
        },

        vdiff() {
            const v = S.p.versions.find((x) => x.n === S.ui.vn);
            if (!v) return card(note('这一版已经清理掉了。'));
            const d = C.compareVersion(S.p.items, v.items);
            const state = { changed: '内容不同', removed: '现在没有这一条', added: '那一版还没有这一条' };
            const act = { changed: '这条退回那一版', removed: '找回这一条', added: '去掉这一条' };
            const one = (x) => {
                const it = x.now || x.old;
                let body = `<pre class="cw-pre">${esc(it.content.slice(0, 600))}</pre>`;
                if (x.kind === 'changed') body = x.old.content === x.now.content ? note('正文一样，名字、关键字、灯或位置不同。') : diffHtml(x.old.content, x.now.content);
                return card(`${row(`<b class="grow">${esc(it.name)}</b><span class="cw-note">${state[x.kind]}</span>`)}${body}${btn(act[x.kind], 'restoreOne', x.id)}`);
            };
            return `${card(note(`第 ${v.n} 版和现在相比，${d.length ? `${d.length} 条不一样。红色是那一版的，绿色是现在的。` : '条目完全一样。'}`))}${d.map(one).join('')}`;
        },

        regex() {
            const p = S.p;
            const list = C.regexOf(p);
            const greets = p.items.filter((x) => x.kind === 'greeting');
            const from = (S.ui.rxFrom = S.ui.rxFrom || (greets[0] ? greets[0].id : 'text'));
            const r = C.applyRegexScripts(list, from === 'text' ? S.form.rxText || '' : (item(from) || { content: '' }).content, names());
            S.ui.rxDoc = previewDoc(r.text);
            return [
                card(
                    [
                        field('用哪段文字试', select('rxFrom', from, [...greets.map((g) => [g.id, g.name]), ['text', '自己粘贴一段']])),
                        from === 'text' ? `${area('rxText', S.form.rxText || '', 5, '粘贴一段带状态栏的回复')}${btn('刷新预览', 'refresh')}` : '',
                        r.applied.length ? note(`生效的正则：${r.applied.join('、')}`) : note('没有正则匹配上这段文字。', 'warn'),
                        ...r.errors.map((e) => note(e, 'warn')),
                    ].join(''),
                ),
                '<iframe class="cw-frame" id="cw-frame" sandbox="allow-scripts" title="状态栏预览"></iframe>',
                note('按酒馆的规则套用局部正则再显示。依赖酒馆助手接口的按钮在预览里点了没反应，属于正常。'),
                h('局部正则'),
                ...list.map((x, i) => card(`${row(`<b class="grow">${esc(x.scriptName || '未命名')}</b>${toggle(`rxOn:${i}`, !x.disabled, '启用')}`)}${note(`${x.promptOnly ? '只改提示词，' : ''}查找 ${String(x.findRegex || '').slice(0, 80)}`)}`, 'tight')),
            ].join('');
        },

        post() {
            const f = postForm();
            return {
                body: [
                    card(`${field('作者', input('author', settings.author))}${toggle('post.allowEdit', f.allowEdit, '允许二改（需标注出处）')}${toggle('post.intro', f.intro, '故事简介')}${toggle('post.chars', f.chars, '人物介绍')}${toggle('post.greetings', f.greetings, '开场白列表')}${toggle('post.usage', f.usage, '使用说明')}`),
                    S.p.post ? `${field('帖子（可以直接改）', area('postText', S.p.post, 16))}${btn('复制', 'copyPost')}` : '',
                ].join(''),
                foot: btn(S.p.post ? '重新生成' : '生成帖子', 'startPost', '', 'pri grow'),
            };
        },

        batch() {
            const b = (S.ui.batch = S.ui.batch || { sel: {}, info: {}, page: 0, log: [], running: '' });
            const o = settings.batch;
            const q = (S.form.batchq || '').trim().toLowerCase();
            const all = ST.listCharacters().filter((x) => x.name.toLowerCase().includes(q)).sort((x, y) => y.added - x.added);
            const pages = Math.max(1, Math.ceil(all.length / 30));
            b.page = Math.min(b.page, pages - 1);
            const page = all.slice(b.page * 30, (b.page + 1) * 30);
            b.shown = page.map((x) => x.avatar);
            scanBatch(b, page);
            const desc = (i) => {
                if (!i) return ['读取中', ''];
                if (i.error) return ['读取失败', i.error];
                const rx = i.regex ? (i.allowed ? '（已启用）' : '（未启用）') : '';
                return [i.exists ? '世界书已导入' : i.entries ? '未导入' : '', `内嵌世界书 ${i.entries} 条，正则 ${i.regex} 个${rx}${i.bound ? `，绑定「${i.bound}」` : ''}`];
            };
            return {
                body: [
                    b.running ? card(`<b>${esc(b.running)}</b>`) : '',
                    b.log.length ? card(`${h('结果')}${b.log.map((l) => note(l.text, l.bad ? 'warn' : '')).join('')}`) : '',
                    card(`${field('遇到同名世界书', select('batchPolicy', o.policy, [['skip', '跳过'], ['overwrite', '覆盖'], ['rename', '改名另存']]))}${toggle('batchBind', o.bind, '导入后绑定到各自的角色卡')}${toggle('batchRegex', o.regex, '同时启用局部正则')}`),
                    field('搜索角色卡', input('batchq', S.form.batchq || '', 'data-live="1" placeholder="角色名"')),
                    row(btn('选中这一页没导入的', 'batchPick', 'new', 'grow') + btn('全不选', 'batchPick', 'none')),
                    ...page.map((x) => {
                        const d = desc(b.info[x.avatar]);
                        return pickCard('batchSel', x.avatar, b.sel[x.avatar], x.name, b.sel[x.avatar] ? '已选' : d[0], d[1]);
                    }),
                    pages > 1 ? row(`${btn('上一页', 'batchPage', -1, 'grow', b.page ? '' : 'disabled')}<span class="cw-note">${b.page + 1} / ${pages}</span>${btn('下一页', 'batchPage', 1, 'grow', b.page < pages - 1 ? '' : 'disabled')}`) : '',
                ].join(''),
                foot: btn(`导入选中的 ${Object.values(b.sel).filter(Boolean).length} 张`, 'batchRun', '', 'pri grow', b.running ? 'disabled' : ''),
            };
        },

        preset() {
            const cur = presetById(settings.taskPreset.default) ? settings.taskPreset.default : '';
            const E = presetFor('default').entries;
            const arrows = (i) => `${btn('↑', 'movePe', `${i}|-1`, 'icon', `aria-label="上移" ${i ? '' : 'disabled'}`)}${btn('↓', 'movePe', `${i}|1`, 'icon', `aria-label="下移" ${i < E.length - 1 ? '' : 'disabled'}`)}`;
            const entry = (e, i) => {
                if (e.id === NC.PRESET_SLOT_ID) return `<div class="cw-item slot"><div class="cw-item-n"><b>📌 本次任务</b><span class="cw-note">选中的条目、你的要求和输出格式</span></div>${arrows(i)}</div>`;
                return `<div class="cw-item ${e.enabled ? '' : 'dim'}"><button type="button" class="cw-item-n" data-act="editPe" data-arg="${i}"><b>${esc(e.name)}</b><span class="cw-note">${{ system: '系统', user: '用户', assistant: 'AI' }[e.role]}，${num(C.estimateTokens(e.content))} token${e.position === 'depth' ? `，深度 ${e.depth}` : ''}</span></button>${arrows(i)}${btn(e.enabled ? '开' : '关', 'flipPe', i, `icon ${e.enabled ? 'pri' : ''}`, `aria-pressed="${e.enabled}"`)}</div>`;
            };
            const count = (x) => x.preset.entries.filter((e) => e.id !== NC.PRESET_SLOT_ID);
            return [
                h('预设方案'),
                pickCard('usePreset', '', !cur, '插件默认', cur ? '' : '使用中', '自带的精简准则，随时能切回'),
                ...settings.presets.map((x) => pickCard('usePreset', x.id, x.id === cur, x.name, x.id === cur ? '使用中' : '', `${count(x).length} 个条目，开着 ${count(x).filter((e) => e.enabled).length} 个`)),
                `<div class="cw-2">${btn('导入预设 JSON', 'importPreset')}${btn('读酒馆当前预设', 'readPreset')}${cur ? btn('改名', 'renamePreset') + btn('删除这套', 'deletePreset', '', 'ghost-bad') : ''}</div>`,
                row(`<h2 class="grow">条目开关和顺序</h2>${btn('新建条目', 'newPe')}`),
                cur ? '' : note('改动「插件默认」时会自动另存一套，默认的不会变。'),
                ...E.map(entry),
                card(toggle('squash', presetFor('default').squash, '合并相邻的系统消息')),
                card(`${h('不同任务用不同预设')}${Object.entries(TASKS).map(([k, t]) => row(`<span class="grow">${t}</span>${select(`taskPreset:${k}`, settings.taskPreset[k] ?? '*', [['*', '跟随使用中的'], ['', '插件默认'], ...settings.presets.map((x) => [x.id, x.name])], `aria-label="${t}用的预设"`, 'cw-fix')}`)).join('')}`),
                h('写卡模板'),
                note('新建和整理时才发，而且只发用得到的那几类。'),
                ...['worldview', 'main', 'side', 'rule', 'greeting', 'status'].map((k) => `<div class="cw-item"><div class="cw-item-n"><b>${C.TYPES[k]}</b><span class="cw-note">${num(C.estimateTokens(templateOf(k)))} token${settings.templates[k] ? '，改过' : ''}</span></div>${btn('编辑', 'editTpl', k)}</div>`),
            ].join('');
        },

        api() {
            const a = apiOf();
            const hint = { importer: '地址、密钥、模型都用「小说导入改写」设置里的，在那边改了这里跟着变。', tavern: '用酒馆现在连着的接口。看不到实时输出，一次只能跑一批。' }[a.kind] || '用酒馆连接管理器里存的配置，看不到实时输出。';
            const n = (key, label) => field(label, input(`set.${key}`, settings[key], 'inputmode="decimal"'));
            return [
                card(
                    [
                        field('用哪个接口', select('apiKind', a.kind, ST.apiChoices().map((x) => [x.id, x.name]))),
                        a.kind === 'custom' ? [field('API 地址', input('api.endpoint', a.endpoint, 'placeholder="https://…/v1"')), field('密钥', input('api.key', a.key, 'type="password" autocomplete="off"')), field('模型', input('api.model', a.model)), btn('拉取模型列表', 'models')].join('') : note(hint),
                    ].join(''),
                ),
                card(
                    [
                        row(n('temperature', '温度（空着用默认）') + n('maxTokens', '最大输出 token')),
                        row(n('concurrency', '同时跑几批（线程数）') + n('batchTokens', '每批大小 token')),
                        row(n('retries', '失败重试次数') + n('timeout', '多少秒没数据算断')),
                        note('线程数在「全部统一改」和「整理成模板格式」分批时有用。中转站限速时调小。'),
                    ].join(''),
                ),
                btn('测试接口', 'testApi', '', 'pri'),
            ].join('');
        },
    };

    function makeForm() {
        const f = (S.ui.make = S.ui.make || { kind: 'side', mode: 'write', tags: {}, ref: null, images: [] });
        if (!f.ref) f.ref = Object.fromEntries(S.p.items.filter((x) => x.type === 'worldview' || x.type === 'main').map((x) => [x.id, true]));
        return f;
    }
    const postForm = () => (S.ui.post = S.ui.post || { intro: true, chars: true, greetings: true, usage: true, allowEdit: false });

    /** 读这一页每张卡里有什么；读完重画一次 */
    async function scanBatch(b, page) {
        const q = page.filter((x) => !(x.avatar in b.info));
        if (!q.length || b.scanning || b.running) return;
        b.scanning = true;
        q.forEach((x) => (b.info[x.avatar] = null));
        let worlds = [];
        const one = async (x) => {
            try {
                const { entries, regex, bound, exists, allowed } = await ST.scanCharacter(x.avatar, worlds);
                b.info[x.avatar] = { entries, regex, bound, exists, allowed };
            } catch (e) {
                b.info[x.avatar] = { error: e.message };
            }
        };
        const worker = async () => {
            for (let x = q.shift(); x; x = q.shift()) await one(x);
        };
        try {
            worlds = await ST.worldNames();
        } catch (e) {
            toast(e.message, 'bad');
        }
        await Promise.all([worker(), worker(), worker(), worker()]);
        b.scanning = false;
        if (S.open && S.screen === 'batch') redraw();
    }

    // ============================================
    // 画界面、切页面
    // ============================================

    function render(keepTop = false) {
        if (!S.root || !S.open) return;
        let r;
        try {
            r = SCREENS[S.screen]();
        } catch (e) {
            console.error('[写卡工坊]', e);
            r = card(note(`这一页出错了：${e.message}`, 'warn'));
        }
        if (typeof r === 'string') r = { body: r, foot: '' };
        const $ = (q) => S.root.querySelector(q);
        const body = $('.cw-body');
        const act = document.activeElement;
        const focus = act && S.root.contains(act) && act.dataset.in ? { name: act.dataset.in, pos: act.selectionStart } : null;
        const top = keepTop ? body.scrollTop : S.scroll[S.screen] || 0;
        const nav = isNav(S.screen);
        $('.cw-title').textContent = nav ? S.p.name : TITLE[S.screen];
        $('.cw-back').style.visibility = S.screen === 'home' ? 'hidden' : 'visible';
        body.innerHTML = r.body;
        $('.cw-foot').innerHTML = r.foot;
        $('.cw-foot').hidden = !r.foot;
        $('.cw-nav').hidden = !nav;
        if (nav) $('.cw-nav').innerHTML = NAV.map(([k, t, d]) => `<button type="button" class="${S.screen === k ? 'on' : ''}" ${S.screen === k ? 'aria-current="page"' : ''} data-act="goTo" data-arg="${k}"><svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>${t}</button>`).join('');
        body.scrollTop = top;
        const frame = $('#cw-frame');
        if (frame) frame.srcdoc = S.ui.rxDoc;
        const el = focus && S.root.querySelector(`[data-in="${focus.name}"]`);
        if (el) {
            el.focus({ preventScroll: true });
            try {
                el.setSelectionRange(focus.pos, focus.pos);
            } catch (e) {
                /* 数字框不支持 */
            }
        }
    }
    /** 同一页里重画，滚动位置不动 */
    const redraw = () => render(true);

    /** back：返回时回到原来的滚动位置，往前走从顶上开始 */
    function go(screen, back = false) {
        S.scroll[S.screen] = S.root.querySelector('.cw-body').scrollTop;
        if (!back) S.scroll[screen] = 0;
        S.screen = screen;
        render();
    }
    const scrollEnd = () => {
        const b = S.root.querySelector('.cw-body');
        b.scrollTop = b.scrollHeight;
    };

    async function goHome() {
        await saving;
        S.p = null;
        S.ui = {};
        S.form = {};
        try {
            S.shelf = await ST.listProjects();
        } catch (e) {
            S.shelf = [];
            toast(e.message, 'bad');
        }
        go('home', true);
    }

    function enter(p, screen = 'list') {
        S.p = p;
        S.ui = {};
        S.form = {};
        S.scroll = {};
        go(screen);
    }

    function goBack() {
        if (S.screen === 'detail' && leaveDetail()) toast('已自动保存');
        const to = S.screen === 'talk' ? S.ui.talkBack || 'list' : S.screen === 'preset' || S.screen === 'api' ? S.ui.setBack : S.screen === 'convert' || S.screen === 'tidy' || S.screen === 'detail' ? S.ui.from : BACK[S.screen];
        return S.p && to && to !== 'home' ? go(to, true) : goHome();
    }

    // ---------- 编辑页 ----------

    function openDetail(id) {
        const it = item(id);
        if (!it) return;
        const r = it.raw || {};
        if (S.screen !== 'detail') S.ui.from = isNav(S.screen) ? S.screen : 'list';
        S.ui.detail = id;
        S.ui.segs = {};
        S.form.d = { name: it.name, type: it.type, constant: !!it.constant, enabled: it.enabled !== false, locked: !!it.locked, keys: it.keys.join(', '), content: it.content, position: r.position ?? 0, order: r.order ?? 100, depth: r.depth ?? 4 };
        go('detail');
    }

    /** 把编辑页的内容存进条目；没改动返回 false */
    function flushDetail() {
        const d = S.form.d;
        const it = S.p && item(S.ui.detail);
        if (!d || !it) return false;
        const nx = C.clone(it);
        nx.name = d.name.trim() || it.name;
        nx.content = d.content;
        nx.locked = !!d.locked;
        if (it.kind === 'entry') {
            const n = (v, old) => (String(v).trim() === '' || isNaN(Number(v)) ? old : Number(v));
            nx.type = d.type;
            nx.constant = !!d.constant;
            nx.enabled = !!d.enabled;
            nx.keys = C.splitKeys(d.keys);
            for (const k of ['position', 'order', 'depth']) if (n(d[k], it.raw[k]) !== (it.raw[k] ?? { position: 0, order: 100, depth: 4 }[k])) nx.raw[k] = n(d[k], it.raw[k]);
        }
        if (JSON.stringify(nx) === JSON.stringify({ ...it, locked: !!it.locked, constant: !!it.constant, enabled: it.enabled !== false }) || JSON.stringify(nx) === JSON.stringify(it)) return false;
        if (nx.locked) delete S.p.modes[it.id];
        S.p.items = C.sortItems(S.p.items.map((x) => (x.id === it.id ? nx : x)));
        C.pushVersion(S.p, `手动编辑「${nx.name}」`, { merge: true });
        save();
        return true;
    }
    function leaveDetail() {
        const r = flushDetail();
        S.form.d = null;
        return r;
    }

    function setModes(p, ids, refs) {
        p.ranges = null;
        p.modes = {};
        for (const it of p.items) p.modes[it.id] = ids.includes(it.id) && !it.locked ? 'edit' : ids.includes(it.id) || refs.includes(it.id) ? 'ref' : 'off';
    }

    /** 标好要改的和参考的，带着要求去「修改要求」页 */
    function goAskWith(ids, instr, refs = []) {
        const p = S.p;
        const locked = pickIds(p, ids).filter((x) => x.locked);
        if (locked.length === ids.length) return toast('这些条目都锁着，先到条目里解锁', 'bad');
        if (locked.length) toast(`「${locked[0].name}」锁着，只当参考`, 'bad');
        p.askImages = [];
        setModes(p, ids, refs);
        p.instr = instr;
        save();
        return go('ask');
    }

    // ============================================
    // 按钮
    // ============================================

    /** 文件 → { json, image, base } */
    async function readCardFile(file) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const base = file.name.replace(/\.[^.]*$/, '');
        if (bytes[0] === 137 && bytes[1] === 80) return { json: C.readCardPng(bytes), image: bytes, base };
        try {
            return { json: JSON.parse(new TextDecoder().decode(bytes).replace(/^\uFEFF/, '')), image: null, base };
        } catch (e) {
            throw new Error('这个文件不是角色卡 PNG，也不是 JSON');
        }
    }

    async function addProject(p, screen = 'reverse') {
        await save(p);
        enter(p, screen);
    }

    const convBlocks = () => C.toHelperBlocks(S.p.items).filter((b) => S.ui.conv[b.id]);

    function chatBlocks() {
        const blocks = C.latestBlocks(ST.chatTexts().flatMap((t) => C.parseHelperBlocks(t)));
        if (!blocks.length) throw new Error('当前聊天里没有写卡助手格式的内容');
        return blocks;
    }

    function fixIssues(list) {
        const fix = C.uniq(list.flatMap((x) => x.fix)).filter(item);
        const ref = C.uniq(list.flatMap((x) => x.ids)).filter((id) => item(id) && !fix.includes(id));
        if (!fix.length) return toast('这些条目已经不在了，重新检查一遍', 'bad');
        return goAskWith(fix, `解决下面的设定矛盾，只改对不上的地方：\n${list.map((x, i) => `${i + 1}. ${x.text}${x.how ? ` 改法：${x.how}` : ''}`).join('\n')}`, ref);
    }

    async function chatReply() {
        const p = S.p;
        const { messages, hits } = C.buildTryChat(p.items, p.tryChat.history, names());
        const all = fillSlot('chat', messages);
        const chat = p.tryChat;
        const t = beginTask(p, '等回复');
        redraw();
        scrollEnd();
        try {
            const r = await askMessages(t, 'chat', all);
            chat.history.push({ user: false, text: noThink(r.text), hits: hits.map((x) => x.id) });
        } catch (e) {
            toast(e.message, e.aborted ? '' : 'bad');
        }
        await endTask(p);
        if (S.open && S.p === p && S.screen === 'chat') {
            redraw();
            scrollEnd();
        }
    }

    function storePreset(name, preset) {
        const x = { id: C.newId('ps'), name, preset: NC.normalizePreset({ name, entries: preset.entries, squash: preset.squash }) };
        settings.presets.push(x);
        settings.taskPreset.default = x.id;
        saveSettings();
        return x;
    }
    function addPreset(name, json) {
        const x = storePreset(name, NC.parseSTPreset(json));
        const e = x.preset.entries.filter((y) => y.id !== NC.PRESET_SLOT_ID);
        toast(`已导入「${name}」，${e.length} 个条目，开着 ${e.filter((y) => y.enabled).length} 个`);
        redraw();
    }
    /** 改的是插件默认时，先复制一套再改 */
    function editPreset(fn) {
        const cur = presetById(settings.taskPreset.default) || storePreset('我的预设', defaultPreset());
        fn(cur.preset);
        saveSettings();
        redraw();
    }
    async function presetEntryDialog(e, i) {
        const roles = [['system', '系统'], ['user', '用户'], ['assistant', 'AI']];
        const html = [
            field('名字', `<input class="cw-in" name="n" value="${esc(e.name)}">`),
            field('身份', `<select class="cw-in" name="r">${roles.map(([v, t]) => `<option value="${v}" ${v === e.role ? 'selected' : ''}>${t}</option>`).join('')}</select>`),
            field('内容', `<textarea class="cw-in" name="c" rows="12">\n${esc(e.content)}</textarea>`),
        ].join('');
        const r = await dialog(i < 0 ? '新建预设条目' : '编辑预设条目', html, [...(i < 0 ? [] : [['删除', 'del', 'ghost-bad']]), ['取消', false], ['保存', 'save', 'pri']]);
        if (!r || !r.value) return;
        const v = (n) => r.root.querySelector(`[name="${n}"]`).value;
        editPreset((P) => {
            if (r.value === 'del') {
                P.entries.splice(i, 1);
                return;
            }
            const nx = { ...e, name: v('n').trim() || e.name, role: v('r'), content: v('c') };
            if (i < 0) P.entries.splice(P.entries.findIndex((x) => x.id === NC.PRESET_SLOT_ID), 0, nx);
            else P.entries[i] = nx;
        });
    }

    /** 附图放在哪：新建页跟着表单，聊想法和修改要求跟着这张卡 */
    const imageList = (where) => (where === 'make' ? S.ui.make.images : where === 'talk' ? talkOf(S.p).images : (S.p.askImages = S.p.askImages || []));
    async function addImages(where, blobs) {
        const p = S.p;
        const list = imageList(where);
        const room = MAX_IMAGES - list.length;
        const bad = [];
        for (const b of blobs.slice(0, room)) {
            try {
                list.push(await ST.shrinkImage(b));
            } catch (e) {
                bad.push(b.name || '卡面');
            }
        }
        if (bad.length) toast(`${bad.join('、')} 打不开，换成 JPG、PNG 或 WebP 图片`, 'bad');
        else if (blobs.length > room) toast(`最多 ${MAX_IMAGES} 张，多的没加`, 'bad');
        if (where !== 'make') save(p);
        if (S.p === p && S.screen === where) redraw();
    }

    const ACT = {
        addImage: async (arg) => {
            const [where, from] = arg.split('|');
            // 手机上限定了图片就只开相册；不限定才会打开文件管理器
            const files = await pickFiles(from === 'album' ? 'image/*' : '', true);
            if (files.length) await busy('处理图片…', () => addImages(where, files));
        },
        faceImage: (where) => busy('读取卡面…', async () => addImages(where, [await ST.cardFace(S.p)])),
        dropImage: (arg) => {
            const [where, i] = arg.split('|');
            imageList(where).splice(Number(i), 1);
            if (where !== 'make') save();
            redraw();
        },

        goTo: (k) => go(k),
        goSet: (k) => {
            if (S.screen !== 'preset' && S.screen !== 'api') S.ui.setBack = S.screen;
            go(k);
        },
        // ---------- 先聊想法 ----------
        goTalk: () => {
            const from = S.screen;
            S.ui.talkBack = from;
            // 已经写了一半的要求带过去接着聊
            const draft = from === 'ask' ? S.p.instr : from === 'make' ? S.ui.make.idea : '';
            if (!S.form.talkSay && !talkOf(S.p).history.length) S.form.talkSay = draft || '';
            go('talk');
            if (talkOf(S.p).history.length) scrollEnd();
        },
        talkImg: () => {
            S.ui.talkImg = !S.ui.talkImg;
            redraw();
            scrollEnd();
        },
        talkSend: () => {
            const talk = talkOf(S.p);
            const text = (S.form.talkSay || '').trim();
            if (taskOf()) return undefined;
            if (!text && !talk.images.length) return toast('先说点什么', 'bad');
            talk.history.push({ user: true, text: text || '看看这张图。', images: talk.images });
            talk.images = [];
            S.ui.talkImg = false;
            S.form.talkSay = '';
            save();
            return talkReply();
        },
        talkRetry: () => {
            const H = talkOf(S.p).history;
            if (!H[H.length - 1].user) H.pop();
            return talkReply();
        },
        talkUndo: () => {
            const talk = talkOf(S.p);
            const H = talk.history;
            if (!H[H.length - 1].user) H.pop();
            // 撤回的话放回输入框，改一改再发
            const m = H.pop();
            if (m) {
                S.form.talkSay = m.text;
                talk.images = m.images || [];
            }
            save();
            redraw();
        },
        talkClear: async () => {
            if (!(await confirmBox('清空对话', '这张卡里聊过的想法会删掉，条目不受影响。', '清空', 'bad'))) return;
            S.p.talk = null;
            save();
            redraw();
        },
        talkDone,
        useTodo: (i) => {
            useTodo(Number(i));
            save();
            go('make');
        },
        dropTodo: (i) => {
            S.p.todo.splice(Number(i), 1);
            save();
            redraw();
        },

        goTidy: () => {
            S.ui.tidy = null;
            S.ui.from = S.screen;
            go('tidy');
        },
        goConvert: () => {
            S.ui.conv = null;
            S.ui.from = S.screen;
            go('convert');
        },
        refresh: () => redraw(),

        // ---------- 卡架 ----------
        openProject: async (id) => {
            const p = live.get(id) || (await ST.loadProject(id));
            if (p) enter(p);
            else toast('这张卡的数据不在了', 'bad');
        },
        renameProject: async (id) => {
            const p = live.get(id) || (await ST.loadProject(id));
            const n = await promptBox('改名', '只改卡架上的名字，不影响角色卡', p.name);
            if (!n) return;
            p.name = n;
            await ST.saveProject(p);
            goHome();
        },
        deleteProject: async (id) => {
            const m = S.shelf.find((x) => x.id === id);
            if (tasks.has(id)) return toast('这张卡还有任务在跑，先打开它停止', 'bad');
            if (!(await confirmBox('从卡架删除', `「${m.name}」的全部版本会一起删掉，不能恢复。\n酒馆里的角色卡不受影响。`, '删除', 'bad'))) return undefined;
            await saving;
            await ST.deleteProject(id);
            return goHome();
        },
        openChar: (avatar) => busy('读取角色卡…', async () => addProject(await ST.openCharacter(avatar))),
        fromFile: async () => {
            const [f] = await pickFiles();
            if (!f) return undefined;
            return busy('读取文件…', async () => {
                const { json, image, base } = await readCardFile(f);
                const kind = C.detectJson(json);
                const source = { type: 'file', name: f.name };
                if (kind === 'preset') throw new Error('这是酒馆预设，到「预设和模板」里导入');
                if (kind === 'worldbook') {
                    const name = json.name || base;
                    return addProject(C.createProject({ name, card: { name }, items: C.itemsFromCard({ data: {} }, json.entries), source }));
                }
                if (kind !== 'card') throw new Error('没认出来。能导入的是角色卡 PNG、角色卡 JSON 和世界书 JSON');
                const p = C.createProject({ card: json, source });
                if (image) p.image = image;
                return addProject(p);
            });
        },
        fromChat: () => busy('读取当前聊天…', async () => {
            const blocks = chatBlocks();
            const { name } = blocks.find((b) => b.type === 'main') || blocks[0];
            return addProject(C.createProject({ name, card: { name }, items: C.sortItems(blocks.map(C.itemFromBlock)), source: { type: 'chat' } }));
        }),
        fromBlank: async () => {
            const name = await promptBox('从零开始', '角色卡名字', '', '开始');
            if (!name) return;
            await addProject(C.createProject({ name, card: { name }, items: [], source: { type: 'blank' } }), 'make');
            S.ui.make.kind = 'worldview';
            render();
        },

        // ---------- 逆向 ----------
        tidyPick: (id) => {
            S.ui.tidy[id] = !S.ui.tidy[id];
            redraw();
        },
        startTidy,
        convPick: (id) => {
            S.ui.conv[id] = !S.ui.conv[id];
            redraw();
        },
        convView: () => textBox('转换结果', convBlocks().map((b) => b.text).join('\n\n')),
        convCopy: () => copy(convBlocks().map((b) => b.text).join('\n\n')),
        convWrite: async () => {
            const list = convBlocks();
            const cur = ST.currentCharacter();
            if (!list.length) return toast('没有选中的条目', 'bad');
            if (!cur) return toast('先在酒馆里打开写卡助手的聊天', 'bad');
            let texts = list.map((b) => b.text);
            if (S.ui.convSplit === 'merge') {
                // 写卡助手一楼只认一个角色，所以角色各占一楼，其余的合并
                const join = (...types) => list.filter((b) => types.includes(b.type)).map((b) => b.text).join('\n\n');
                texts = [join('worldview', 'rule'), ...list.filter((b) => b.type === 'main' || b.type === 'side').map((b) => b.text), join('greeting')].filter(Boolean);
            }
            if (!(await confirmBox('写入当前聊天', `会在「${cur.name}」的当前聊天末尾加 ${texts.length} 楼。${ST.inHelperChat() ? '' : '\n这张卡看起来不是写卡助手，确认没开错聊天。'}`, '写入'))) return undefined;
            return busy('写入中…', async () => {
                await ST.writeToChat(texts.map((text) => ({ user: S.ui.convRole === 'user', text })));
                toast(`已写入 ${texts.length} 楼`);
            });
        },

        // ---------- 条目 ----------
        mode: (arg) => {
            const [id, m] = arg.split('|');
            S.p.modes[id] = m;
            S.p.ranges = null;
            save();
            redraw();
        },
        modeAll: (m) => {
            // 状态栏又长又用不上，不跟着一起发
            for (const it of S.p.items) S.p.modes[it.id] = it.type === 'status' ? 'off' : m === 'edit' && it.locked ? 'ref' : m;
            S.p.ranges = null;
            save();
            redraw();
        },
        detail: openDetail,
        addBlank: () => {
            const it = C.newEntry('other', '新条目', '', []);
            S.p.items = C.sortItems([...S.p.items, it]);
            C.pushVersion(S.p, '加空白条目');
            save();
            openDetail(it.id);
        },
        saveDetail: () => {
            toast(flushDetail() ? '已保存' : '没有改动');
            redraw();
        },
        segPick: (k) => {
            S.ui.segs[k] = !S.ui.segs[k];
            redraw();
        },
        aiDetail: () => {
            flushDetail();
            const it = item(S.ui.detail);
            const segs = C.segments(it.content).filter((s) => S.ui.segs[s.key]);
            goAskWith([it.id], '');
            if (!segs.length) return;
            S.p.ranges = { [it.id]: segs.map((s) => [s.from, s.to, s.key]) };
            save();
            redraw();
        },
        deleteItem: async (id) => {
            const it = item(id);
            if (!(await confirmBox('删除条目', `删除「${it.name}」。可以在「版本」里找回。`, '删除', 'bad'))) return;
            S.form.d = null;
            S.p.items = S.p.items.filter((x) => x.id !== id);
            C.pushVersion(S.p, `删除「${it.name}」`);
            save();
            go('list');
        },
        goAsk: () => {
            if (C.selection(S.p.items, S.p.modes).edit.length) go('ask');
            else toast('先把至少一条标成「改」', 'bad');
        },
        quick: (q) => {
            S.p.instr = [(S.p.instr || '').trim(), q].filter(Boolean).join('\n');
            save();
            redraw();
        },
        viewPrompt: () => {
            const m = currentPrompt(S.p, C.selection(S.p.items, S.p.modes));
            return textBox(`完整提示词，约 ${num(messageTokens(m))} token`, m.map((x) => `【${{ system: '系统', user: '用户', assistant: 'AI' }[x.role]}】\n${x.content}${x.images ? `\n\n（附图 ${x.images.length} 张）` : ''}`).join('\n\n'));
        },
        startEdit,
        replan: () => runPlan(S.p),
        startPlanned,
        resume: () => runBatches(S.p),
        stop: () => {
            const t = taskOf();
            if (t) t.ctl.abort();
        },

        // ---------- 审阅 ----------
        rev: (d) => {
            S.ui.ri += Number(d);
            S.form.refine = '';
            go('review');
        },
        accept: (v) => {
            const L = S.p.pending.changes;
            L[S.ui.ri].accept = v === '1';
            save();
            if (S.ui.ri < L.length - 1) ACT.rev(1);
            else redraw();
        },
        acceptAll: () => {
            S.p.pending.changes.forEach((c) => (c.accept = true));
            save();
            redraw();
        },
        dropAll: async () => {
            if (taskOf()) return toast('还在处理，先停止再丢掉', 'bad');
            if (!(await confirmBox('全部丢掉', '这次的改动都不要，条目保持原样。', '丢掉', 'bad'))) return undefined;
            S.p.pending = null;
            S.p.job = null;
            save();
            return go('list');
        },
        refine: refineChange,
        handEdit: async (id) => {
            const c = S.p.pending.changes.find((x) => x.id === id);
            const to = c.op === 'add' ? c.item : c;
            const r = await dialog('自己改', `<textarea class="cw-in" rows="16">\n${esc(to.content)}</textarea>`, [['取消', false], ['用这份', true, 'pri']]);
            if (!r || !r.value) return;
            to.content = r.root.querySelector('textarea').value;
            c.accept = true;
            save();
            redraw();
        },
        commit: async () => {
            if (taskOf()) return toast('还在处理，等跑完或先停止再保存', 'bad');
            if (!S.p.pending.changes.some((c) => c.accept)) return toast('一处都没采用。都不想要就点「全部丢掉」', 'bad');
            const left = leftBatches(S.p);
            if (left && !(await confirmBox('还有没跑完的', `有 ${left} 批没跑完，现在保存就只改已完成的这些。`, '只保存这些'))) return undefined;
            return commitPending();
        },
        relPick: (id) => {
            S.p.related.on[id] = !S.p.related.on[id];
            redraw();
        },
        relGo: () => {
            const r = S.p.related;
            const ids = r.list.filter((x) => r.on[x.id] && item(x.id)).map((x) => x.id);
            if (!ids.length) return toast('没有选中的条目', 'bad');
            const ren = r.renamed.filter((x, i, a) => a.findIndex((y) => y.old === x.old) === i);
            return goAskWith(ids, `和参考设定里刚改过的内容保持一致，只改对不上的地方。${ren.length ? `\n说法统一：${ren.map((x) => `${x.old} → ${x.neu}`).join('；')}` : ''}\n刚才的修改要求是：${r.instr}`, r.changedIds);
        },

        // ---------- 新建 ----------
        makeMode: (m) => {
            S.ui.make.mode = m;
            redraw();
        },
        makeKind: (k) => {
            Object.assign(S.ui.make, { kind: k, tags: {}, count: 1 });
            redraw();
        },
        tag: (name) => {
            const { tags } = S.ui.make;
            if (tags[name]) delete tags[name];
            else tags[name] = [...Object.values(settings.helperTags || {}), ...Object.values(C.TAGS)].flat().find((x) => x.name === name);
            redraw();
        },
        makeRef: (id) => {
            S.ui.make.ref[id] = !S.ui.make.ref[id];
            redraw();
        },
        helperTags: () => busy('读取标签…', async () => {
            settings.helperTags = await ST.helperTags();
            saveSettings();
            toast(`读到 ${Object.values(settings.helperTags).flat().length} 个标签`);
            redraw();
        }),
        startCreate,
        mergeChat: () => busy('读取当前聊天…', async () => {
            const p = S.p;
            const blocks = chatBlocks();
            if (!(await dropPending())) return;
            newPending(p, '从写卡助手的聊天收进来');
            for (const b of blocks) {
                const old = p.items.find((x) => x.type === b.type && (x.name === b.name || C.nameInContent(x.content, x.type) === b.name));
                if (!old) addChange(p, { op: 'add', item: C.itemFromBlock(b) });
                else if (C.stripWrapper(old.content) !== C.stripWrapper(b.content)) addChange(p, { op: 'edit', itemId: old.id, base: old.content, content: b.content, keys: b.keys.length ? C.uniq([...old.keys, ...b.keys]) : null, name: null, accept: !old.locked, note: old.locked ? '这一条锁着，先解锁才能采用。' : '' });
            }
            if (!p.pending.changes.length) {
                p.pending = null;
                toast(`聊天里的 ${blocks.length} 条和现在一样`);
                return;
            }
            save();
            go('review');
        }),

        // ---------- 检查 ----------
        aiCheck: () => {
            const p = S.p;
            const list = p.items.filter((x) => x.type !== 'status' && x.enabled !== false && x.content.trim());
            if (list.length < 2) return toast('至少要有两条才能互相比对', 'bad');
            return runTask(p, '检查设定矛盾', { done: 'check', back: 'check' }, async (t) => {
                const r = await ask(t, 'check', 'check', C.buildCheckPrompt(list));
                p.issues = C.parseCheckReply(r.text, list);
            });
        },
        fixIssue: (i) => fixIssues([S.p.issues[i]]),
        fixAllIssues: () => fixIssues(S.p.issues),
        dropIssue: (i) => {
            S.p.issues.splice(i, 1);
            save();
            redraw();
        },
        fixLocal: (arg) => {
            const k = arg.indexOf('|');
            goAskWith(arg.slice(0, k).split(','), arg.slice(k + 1));
        },
        rename: async () => {
            const p = S.p;
            const a = (S.form.rnFrom || '').trim();
            const b = (S.form.rnTo || '').trim();
            if (!a || !b || a === b) return toast('填好原名和新名字', 'bad');
            if (taskOf()) return toast('还在处理，等跑完再改名', 'bad');
            const list = C.renameCount(p, a);
            if (!list.length) return toast(`全卡没有「${a}」`);
            const n = list.reduce((x, y) => x + y.n, 0);
            const r = await dialog(`${a} → ${b}，共 ${n} 处`, `${a.length < 2 ? note('原名只有一个字，很容易误伤别的词。', 'warn') : ''}${pendingCount(p) ? note('还没审的改动会一起丢掉。', 'warn') : ''}${list.map((x) => line(`${esc(x.type)} ${esc(x.name)}`, `${x.n} 处`)).join('')}`, [['取消', false], ['全部替换', true, 'pri']]);
            if (!r || !r.value) return undefined;
            C.renameAll(p, a, b);
            C.pushVersion(p, `改名：${a} → ${b}（${n} 处）`);
            p.pending = null;
            p.job = null;
            S.form.rnFrom = S.form.rnTo = '';
            await save();
            toast('已替换并保存新版本');
            return redraw();
        },

        // ---------- 试聊 ----------
        chatNew: () => {
            const p = S.p;
            const g = p.items.filter((x) => x.kind === 'greeting');
            const pick = g.find((x) => x.id === (S.ui.chatGreet || (p.tryChat && p.tryChat.greet))) || g[0];
            const o = names();
            const text = pick && pick.content.replace(/<\/?maintext>/gi, '').replace(/\{\{user\}\}|<user>/gi, o.user).replace(/\{\{char\}\}|<char>/gi, o.char).trim();
            p.tryChat = { greet: pick ? pick.id : '', history: pick ? [{ user: false, text }] : [] };
            S.ui.bad = null;
            save();
            redraw();
        },
        chatSend: () => {
            const say = (S.form.say || '').trim();
            if (!say || !S.p.tryChat || taskOf()) return undefined;
            S.p.tryChat.history.push({ user: true, text: say });
            S.form.say = '';
            S.ui.bad = null;
            return chatReply();
        },
        chatRetry: () => {
            const H = S.p.tryChat.history;
            S.ui.bad = null;
            if (!H[H.length - 1].user) H.pop();
            return chatReply();
        },
        chatBad: (i) => {
            S.ui.bad = S.p.tryChat.history[i];
            S.ui.badItem = '';
            S.form.badNote = '';
            redraw();
            scrollEnd();
        },
        chatFix: () => {
            const t = (S.form.badNote || '').trim();
            if (!t) return toast('写一下哪里不对', 'bad');
            const id = S.root.querySelector('[data-ch="badItem"]').value;
            return goAskWith([id], `试聊时角色的表现不对，改设定让它以后不会这样。\n问题：${t}\n当时的回复：${S.ui.bad.text.slice(0, 500)}`);
        },

        // ---------- 版本和输出 ----------
        vdiff: (n) => {
            S.ui.vn = Number(n);
            go('vdiff');
        },
        restoreVer: async (n) => {
            const p = S.p;
            const v = p.versions.find((x) => x.n === Number(n));
            if (taskOf()) return toast('还在处理，等跑完再退回', 'bad');
            if (!(await confirmBox('整卡退回', `所有条目和正则回到第 ${v.n} 版。现在的内容也留在历史里，随时能再退回来。${pendingCount(p) ? '\n还没审的改动会丢掉。' : ''}`, '退回'))) return undefined;
            p.items = C.clone(v.items);
            C.setRegex(p, v.regex || []);
            p.pending = null;
            p.job = null;
            C.pushVersion(p, `退回第 ${v.n} 版`);
            await save();
            return render();
        },
        restoreOne: async (id) => {
            const p = S.p;
            const v = p.versions.find((x) => x.n === S.ui.vn);
            const d = C.compareVersion(p.items, v.items).find((x) => x.id === id);
            p.items = C.restoreItem(p.items, d);
            C.pushVersion(p, `「${(d.old || d.now).name}」退回第 ${v.n} 版`);
            await save();
            toast('已退回');
            redraw();
        },
        writeBack: () => busy('核对酒馆里的卡…', async () => {
            const p = S.p;
            const now = await ST.changedOutside(p);
            const n = p.items.filter((x) => x.kind === 'entry').length;
            const world = now.world ? `世界书「${now.card.data.extensions.world}」会换成现在的 ${n} 条。` : n ? '会新建一本世界书并绑定。' : '';
            const text = `${now.changed ? '注意：打开以后，这张卡在酒馆里被改过，写回会盖掉那些改动。\n' : ''}更新「${now.card.data.name}」的角色字段、开场白和局部正则。${world}\n写回前会自动备份，可以还原。`;
            if (!(await confirmBox('写回酒馆', text, now.changed ? '仍然写回' : '写回', now.changed ? 'bad' : 'pri'))) return;
            try {
                const r = await ST.writeBack(p, now);
                toast(`已写回${r.worldName ? `，世界书「${r.worldName}」${r.count} 条` : ''}`);
            } finally {
                // 中途失败也要把备份留住
                await save(p);
                render(true);
            }
        }),
        restoreBackup: async () => {
            const p = S.p;
            if (!(await confirmBox('还原酒馆里的卡', `用 ${when(p.backup.time)} 写回前的备份，还原角色卡和世界书。工坊里的内容不变。`, '还原', 'bad'))) return undefined;
            return busy('还原中…', async () => {
                await ST.restoreBackup(p);
                await save(p);
                toast('已还原');
            });
        },
        saveNew: async () => {
            const p = S.p;
            const n = await promptBox('存成酒馆新卡', '新卡名字（世界书会另存一本并绑定）', p.card.data.name, '新建');
            if (!n) return undefined;
            return busy('新建中…', async () => {
                const r = await ST.saveAsNew(p, n);
                // 不是从酒馆打开的，之后直接写回这张新卡
                if (p.source.type !== 'character') {
                    p.card.data.name = n;
                    p.card.data.extensions.world = r.worldName;
                    p.source = { type: 'character', avatar: r.avatar, world: r.worldName, print: await ST.printNow(r.avatar) };
                }
                await save(p);
                toast(`已新建「${n}」`);
                redraw();
            });
        },
        exportPng: () => busy('生成图片…', async () => download(await ST.exportPng(S.p), `${ST.safeName(S.p.card.data.name)}.png`, 'image/png')),
        exportJson: () => download(JSON.stringify(C.buildCard(S.p), null, 2), `${ST.safeName(S.p.card.data.name)}.json`, 'application/json'),
        exportWorld: () => download(JSON.stringify({ entries: C.buildWorldEntries(S.p.items) }, null, 2), `${ST.safeName(S.p.card.data.name)}-世界书.json`, 'application/json'),
        startPost: () => {
            const p = S.p;
            const options = postForm();
            const list = p.items.filter((x) => ['worldview', 'main', 'side', 'greeting'].includes(x.type) || x.field === 'description');
            if (!list.length) return toast('卡里还没有内容', 'bad');
            return runTask(p, '写发布帖', { done: 'post', back: 'post' }, async (t) => {
                const r = await ask(t, 'post', 'post', C.buildPostPrompt({ items: list, author: settings.author, options }));
                p.post = r.text.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '').replace(/^\s*```\w*\n|\n```\s*$/g, '').trim();
            });
        },
        copyPost: () => copy(S.p.post),

        // ---------- 批量导入 ----------
        batchSel: (a) => {
            S.ui.batch.sel[a] = !S.ui.batch.sel[a];
            redraw();
        },
        batchPick: (k) => {
            const b = S.ui.batch;
            const fresh = (i) => i && !i.error && ((i.entries && !i.exists) || (i.regex && !i.allowed));
            if (k === 'none') b.sel = {};
            else b.shown.filter((a) => fresh(b.info[a])).forEach((a) => (b.sel[a] = true));
            redraw();
        },
        batchPage: (d) => {
            S.ui.batch.page += Number(d);
            go('batch');
        },
        batchRun: async () => {
            const b = S.ui.batch;
            const o = { ...settings.batch };
            const list = ST.listCharacters().filter((x) => b.sel[x.avatar]);
            if (!list.length) return toast('先选角色卡', 'bad');
            if (o.policy === 'overwrite' && !(await confirmBox('会覆盖同名世界书', `选中的 ${list.length} 张卡里，世界书和酒馆已有的重名时，会用卡里内嵌的盖掉。在世界书编辑器里改过的内容会丢。`, '继续', 'bad'))) return undefined;
            return busy('开始导入…', async () => {
                const worlds = await ST.worldNames();
                const show = () => S.open && S.screen === 'batch' && S.ui.batch === b && redraw();
                b.log = [];
                // 一张一张来：判断同名要看到前一张刚存的世界书
                for (const [k, x] of list.entries()) {
                    b.running = `正在导入 ${k + 1} / ${list.length}：${x.name}`;
                    show();
                    try {
                        b.log.push({ text: `${x.name}：${await ST.importOne(x.avatar, o, worlds)}` });
                        b.sel[x.avatar] = false;
                    } catch (e) {
                        b.log.push({ text: `${x.name}：${e.message}`, bad: true });
                    }
                    delete b.info[x.avatar];
                }
                b.running = '';
                const bad = b.log.filter((l) => l.bad).length;
                toast(`处理完 ${list.length} 张${bad ? `，失败 ${bad} 张` : ''}`, bad ? 'bad' : '');
                show();
                await ST.ctx().getCharacters();
            });
        },

        // ---------- 预设 ----------
        usePreset: (id) => {
            settings.taskPreset.default = id;
            saveSettings();
            redraw();
        },
        importPreset: async () => {
            const [f] = await pickFiles();
            if (!f) return undefined;
            return busy('读取预设…', async () => {
                let j;
                try {
                    j = JSON.parse((await f.text()).replace(/^\uFEFF/, ''));
                } catch (e) {
                    throw new Error('这不是合法的 JSON 文件');
                }
                addPreset(f.name.replace(/\.[^.]*$/, ''), j);
            });
        },
        readPreset: () => busy('读取酒馆预设…', async () => {
            const x = ST.currentPreset();
            addPreset(x.name, x.json);
        }),
        renamePreset: async () => {
            const x = presetById(settings.taskPreset.default);
            const n = await promptBox('改名', '预设名字', x.name);
            if (!n) return;
            x.name = n;
            saveSettings();
            redraw();
        },
        deletePreset: async () => {
            const x = presetById(settings.taskPreset.default);
            if (!(await confirmBox('删除预设', `删除「${x.name}」。用到它的任务会改回插件默认。`, '删除', 'bad'))) return;
            settings.presets = settings.presets.filter((y) => y !== x);
            for (const k of Object.keys(settings.taskPreset)) if (settings.taskPreset[k] === x.id) delete settings.taskPreset[k];
            saveSettings();
            redraw();
        },
        flipPe: (i) => editPreset((P) => (P.entries[i].enabled = !P.entries[i].enabled)),
        movePe: (arg) => editPreset(({ entries: e }) => {
            const [i, d] = arg.split('|').map(Number);
            if (e[i + d]) [e[i], e[i + d]] = [e[i + d], e[i]];
        }),
        newPe: () => presetEntryDialog({ id: C.newId('pe'), name: '新条目', role: 'system', content: '', enabled: true, position: 'relative', depth: 4, order: 100 }, -1),
        editPe: (i) => presetEntryDialog(presetFor('default').entries[i], Number(i)),
        editTpl: async (k) => {
            const r = await dialog(`${C.TYPES[k]}模板`, `${note('保留 [start]、[end] 和里面的标签，工坊靠它们认条目。')}<textarea class="cw-in" rows="16">\n${esc(templateOf(k))}</textarea>`, [['恢复默认', 'reset'], ['取消', false], ['保存', 'save', 'pri']]);
            if (!r || !r.value) return;
            const v = r.root.querySelector('textarea').value;
            if (r.value === 'reset' || v === C.TEMPLATES[k]) delete settings.templates[k];
            else settings.templates[k] = v;
            saveSettings();
            redraw();
        },

        // ---------- 接口 ----------
        models: () => busy('拉取中…', async () => {
            const list = await ST.fetchModels(settings.api.endpoint, settings.api.key);
            const r = await dialog('选模型', `<select class="cw-in">${list.map((m) => `<option ${m === settings.api.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>`, [['取消', false], ['用这个', true, 'pri']]);
            if (!r || !r.value) return;
            settings.api.model = r.root.querySelector('select').value;
            saveSettings();
            redraw();
        }),
        testApi: () => busy('发一条测试…', async () => {
            const r = await ST.callAI(apiOf(), [{ role: 'user', content: '回复两个字：收到' }], { signal: new AbortController().signal, maxTokens: 1000, temperature: settings.temperature, timeout: 60000, retries: 0 });
            toast(`接口正常，回复：${r.text.slice(0, 40)}`);
        }),
    };

    // ============================================
    // 输入框
    // ============================================

    /** 打字时只记下来，不重画；data-live 的才跟着刷新 */
    function onInput(el) {
        const k = el.dataset.in;
        const v = el.value;
        const at = k.indexOf('.');
        const [group, key] = at > 0 ? [k.slice(0, at), k.slice(at + 1)] : [k, ''];
        if (group === 'd') S.form.d[key] = v;
        else if (group === 'make') S.ui.make[key] = v;
        else if (group === 'api') {
            settings.api[key] = v.trim();
            saveSettings();
        } else if (group === 'set') {
            const min = { retries: 0, maxTokens: 100, batchTokens: 200, timeout: 10 }[key] ?? 1;
            if (key === 'temperature') settings.temperature = isNaN(Number(v)) ? '' : v.trim();
            else if (v.trim() && Number(v) >= min) settings[key] = Math.floor(Number(v));
            saveSettings();
        } else if (k === 'author') {
            settings.author = v;
            saveSettings();
        } else if (k === 'instr' || k === 'postText' || k === 'unify' || k.startsWith('how:')) {
            if (k === 'instr') S.p.instr = v;
            else if (k === 'postText') S.p.post = v;
            else if (k === 'unify') S.p.job.unify = v.split('\n').map((l) => l.split(/→|=>|->/).map((x) => x.trim())).filter((x) => x.length === 2 && x[0] && x[1]).map(([old, neu]) => ({ old, neu }));
            else S.p.job.plan.find((x) => x.id === k.slice(4)).how = v;
            saveSoon();
        } else S.form[k] = v;
        if (el.dataset.live && !el.dataset.ime) {
            clearTimeout(onInput.timer);
            onInput.timer = setTimeout(redraw, 250);
        }
    }

    function onChange(el) {
        const k = el.dataset.ch;
        const v = el.type === 'checkbox' ? el.checked : el.value;
        const at = k.search(/[.:]/);
        const [group, key] = at > 0 ? [k.slice(0, at), k.slice(at + 1)] : [k, ''];
        if (group === 'd') {
            S.form.d[key] = v;
            redraw();
        } else if (group === 'make') S.ui.make[key] = v;
        else if (group === 'post') S.ui.post[key] = v;
        else if (group === 'type') {
            const it = item(key);
            if (v === 'status') it.locked = true;
            else if (it.type === 'status') it.locked = false;
            it.type = v;
            // 分类只影响怎么显示和怎么发，不另存一版
            S.p.versions[S.p.versions.length - 1].items = C.clone(S.p.items);
            save();
        } else if (group === 'plan') {
            S.p.job.plan.find((x) => x.id === key).change = v;
            save();
            redraw();
        } else if (group === 'rxOn') {
            const list = C.clone(C.regexOf(S.p));
            list[key].disabled = !v;
            C.setRegex(S.p, list);
            C.pushVersion(S.p, '开关局部正则', { merge: true });
            save();
            redraw();
        } else if (group === 'taskPreset') {
            if (v === '*') delete settings.taskPreset[key];
            else settings.taskPreset[key] = v;
            saveSettings();
        } else if (k === 'squash') editPreset((P) => (P.squash = v));
        else if (k === 'refSummary' || k === 'dir' || k === 'apiKind') {
            if (k === 'apiKind') settings.api.kind = v;
            else settings[k] = v;
            saveSettings();
            redraw();
        } else if (group.startsWith('batch')) {
            settings.batch[{ batchPolicy: 'policy', batchBind: 'bind', batchRegex: 'regex' }[k]] = v;
            saveSettings();
        } else if (k === 'talkScope') {
            talkOf(S.p).scope = v;
            save();
            redraw();
        } else {
            S.ui[k] = v;
            if (k === 'rxFrom') redraw();
        }
    }

    // ============================================
    // 窗口
    // ============================================

    const canPopover = typeof HTMLElement.prototype.showPopover === 'function';

    /** 跟着手机上真正可见的区域走，键盘、地址栏伸缩时不错位 */
    function fit() {
        if (!S.open) return;
        const vv = window.visualViewport;
        const st = S.root.style;
        st.top = `${vv ? Math.max(0, vv.offsetTop) : 0}px`;
        st.left = `${vv ? Math.max(0, vv.offsetLeft) : 0}px`;
        st.width = vv ? `${vv.width}px` : '100%';
        st.height = vv ? `${vv.height}px` : '100%';
    }

    function onClick(e) {
        const b = e.target.closest('[data-act]');
        if (!b || b.disabled) return;
        Promise.resolve()
            .then(() => ACT[b.dataset.act](b.dataset.arg))
            .catch((err) => {
                console.error('[写卡工坊]', err);
                toast(err.message, 'bad');
            });
    }

    function mount() {
        const r = document.createElement('div');
        r.id = 'cw-root';
        if (canPopover) r.setAttribute('popover', 'manual');
        r.innerHTML = '<div class="cw-modal" role="dialog" aria-label="写卡工坊"><header class="cw-head"><button type="button" class="cw-hbtn cw-back">返回</button><h1 class="cw-title"></h1><button type="button" class="cw-hbtn cw-close">关闭</button></header><main class="cw-body"></main><footer class="cw-foot"></footer><nav class="cw-nav" aria-label="主导航"></nav></div><div class="cw-toasts"></div>';
        r.querySelector('.cw-back').addEventListener('click', goBack);
        r.querySelector('.cw-close').addEventListener('click', close);
        r.addEventListener('click', onClick);
        // 拼音没选完字时先不刷新，不然输入法会被打断
        r.addEventListener('compositionstart', (e) => (e.target.dataset.ime = '1'));
        r.addEventListener('compositionend', (e) => {
            delete e.target.dataset.ime;
            if (e.target.dataset.in) onInput(e.target);
        });
        r.addEventListener('input', (e) => e.target.dataset.in && onInput(e.target));
        r.addEventListener('change', (e) => e.target.dataset.ch && onChange(e.target));
        // 不让按键传给酒馆（有的快捷键会左右切换回复、发送消息）
        r.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter' && !e.isComposing && e.target.dataset.in === 'say') ACT.chatSend();
        });
        document.body.append(r);
        S.root = r;
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', fit);
            window.visualViewport.addEventListener('scroll', fit);
        }
        window.addEventListener('resize', fit);
        // 等第一个字的时候也要让人看到时间在走
        setInterval(() => tasks.size && S.open && liveUpdate(), 1000);
    }

    async function open() {
        if (!S.root) mount();
        S.open = true;
        S.root.style.display = 'block';
        if (canPopover && !S.root.matches(':popover-open')) S.root.showPopover();
        fit();
        if (S.p) redraw();
        else await goHome();
    }

    function close() {
        if (S.screen === 'detail') flushDetail();
        S.open = false;
        if (canPopover && S.root.matches(':popover-open')) S.root.hidePopover();
        S.root.style.display = 'none';
    }

    window.CardWorkshop = { open, close, version: C.VERSION };
})();
