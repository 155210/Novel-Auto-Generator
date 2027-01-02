// ============================================================
// cardWorkshop/st.js - 写卡工坊：酒馆对接、AI 请求、本地存储
//
// 挂到 window.CardWorkshopST。界面在 ui.js，纯逻辑在 core.js。
// ============================================================

(function (root) {
    'use strict';

    const C = root.CardWorkshopCore;

    function ctx() {
        if (!root.SillyTavern || typeof root.SillyTavern.getContext !== 'function') throw new Error('找不到酒馆上下文');
        return root.SillyTavern.getContext();
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function post(path, body, what) {
        const resp = await fetch(path, { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify(body), cache: 'no-cache' });
        if (!resp.ok) throw new Error(`${what}失败：HTTP ${resp.status}`);
        return resp;
    }

    // ============================================
    // 角色卡和世界书
    // ============================================

    /** 当前聊天的角色（群聊、没开聊天时返回 null） */
    function currentCharacter() {
        const c = ctx();
        if (c.groupId) return null;
        const ch = c.characterId !== undefined && c.characterId !== null ? (c.characters || [])[c.characterId] : null;
        return ch && ch.avatar ? { avatar: ch.avatar, name: ch.name || ch.avatar } : null;
    }

    function listCharacters() {
        return (ctx().characters || []).filter((x) => x && x.avatar).map((x) => ({ avatar: x.avatar, name: x.name || x.avatar, added: Number(x.date_added) || 0 }));
    }

    const indexOf = (avatar) => (ctx().characters || []).findIndex((x) => x && x.avatar === avatar);

    /** 完整的角色卡：角色多时酒馆列表里只有精简数据，要单独取 */
    async function getCharacter(avatar) {
        const d = await (await post('/api/characters/get', { avatar_url: avatar }, '读取角色卡')).json();
        if (!d || !(d.data || d.name)) throw new Error('读取角色卡失败：内容是空的');
        delete d.json_data;
        return C.normalizeCard(d);
    }

    async function worldNames() {
        const c = ctx();
        if (typeof c.getWorldInfoNames === 'function') {
            if (typeof c.updateWorldInfoList === 'function') await c.updateWorldInfoList();
            return c.getWorldInfoNames().map(String);
        }
        const d = await (await post('/api/settings/get', {}, '读取世界书列表')).json();
        return Array.isArray(d.world_names) ? d.world_names.map(String) : [];
    }

    /** 直接读文件，不经过酒馆的内存缓存；没有这本时返回 null */
    async function loadWorld(name) {
        if (!name || !(await worldNames()).includes(name)) return null;
        const d = await (await post('/api/worldinfo/get', { name }, '读取世界书')).json();
        return d && typeof d.entries === 'object' ? d : null;
    }

    async function saveWorld(name, data) {
        const c = ctx();
        // 酒馆自己的保存会同步缓存和世界书编辑器
        if (typeof c.saveWorldInfo === 'function') await c.saveWorldInfo(name, data, true);
        else await post('/api/worldinfo/edit', { name, data }, '保存世界书');
        if (typeof c.updateWorldInfoList === 'function') await c.updateWorldInfoList();
        if (typeof c.reloadWorldInfoEditor === 'function') {
            try {
                c.reloadWorldInfoEditor(name);
            } catch (e) {
                /* 编辑器没开着 */
            }
        }
        const back = await (await post('/api/worldinfo/get', { name }, '核对世界书')).json();
        const want = Object.keys(data.entries).length;
        const got = Object.keys((back && back.entries) || {}).length;
        if (want !== got) throw new Error(`世界书「${name}」保存后核对不上：应有 ${want} 条，实际 ${got} 条`);
    }

    async function mergeCharacter(avatar, fields) {
        await post('/api/characters/merge-attributes', { avatar, ...fields }, '更新角色卡');
        await ctx().getCharacters();
    }

    /** 酒馆里这张卡现在的样子（用来判断从打开到写回之间有没有在别处改过） */
    function printOf(card, world) {
        const d = card.data;
        const s = JSON.stringify([C.FIELDS.map(([f]) => d[f] || ''), d.first_mes || '', d.alternate_greetings || [], d.extensions.regex_scripts || [], world ? world.entries : (d.character_book || {}).entries || null]);
        let h = 5381;
        for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
        return `${s.length}-${h}`;
    }

    async function fetchBytes(url) {
        const r = await fetch(url, { cache: 'no-cache' });
        if (!r.ok) throw new Error(`读取图片失败：HTTP ${r.status}`);
        return new Uint8Array(await r.arrayBuffer());
    }

    const printNow = async (avatar) => {
        const card = await getCharacter(avatar);
        return printOf(card, card.data.extensions.world ? await loadWorld(card.data.extensions.world) : null);
    };

    /** 从酒馆打开一张卡 */
    async function openCharacter(avatar) {
        const card = await getCharacter(avatar);
        const bound = card.data.extensions.world || '';
        const world = bound ? await loadWorld(bound) : null;
        const p = C.createProject({ card, items: C.itemsFromCard(card, world ? world.entries : null), source: { type: 'character', avatar, world: world ? bound : '', print: printOf(card, world) } });
        return p;
    }

    const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim() || '未命名';

    /** 不和已有世界书重名的名字 */
    function freeName(base, names) {
        let n = safeName(base);
        for (let i = 2; names.includes(n); i++) n = `${safeName(base)}_${i}`;
        return n;
    }

    /** 酒馆里这张卡是不是在打开之后被改过 */
    async function changedOutside(p) {
        const card = await getCharacter(p.source.avatar);
        const world = card.data.extensions.world ? await loadWorld(card.data.extensions.world) : null;
        return { changed: !!p.source.print && printOf(card, world) !== p.source.print, card, world };
    }

    /** 写回原来那张卡。写之前把酒馆里现在的样子备份进工程 */
    async function writeBack(p, now) {
        const { card, world } = now || (await changedOutside(p));
        const avatar = p.source.avatar;
        p.backup = { time: Date.now(), card, world, worldName: card.data.extensions.world || '' };
        const entries = C.buildWorldEntries(p.items);
        let worldName = world ? card.data.extensions.world : '';
        if (!worldName && Object.keys(entries).length) worldName = freeName(card.data.extensions.world || p.card.data.name, await worldNames());
        if (worldName) await saveWorld(worldName, { ...(world || {}), entries });
        const out = C.buildCard(p, { worldName: worldName || undefined });
        const d = out.data;
        const ext = {};
        if (worldName) ext.world = worldName;
        if (d.extensions.regex_scripts) ext.regex_scripts = d.extensions.regex_scripts;
        const fields = {};
        for (const [f] of C.FIELDS) fields[f] = d[f];
        fields.first_mes = d.first_mes;
        fields.alternate_greetings = d.alternate_greetings;
        const top = { description: d.description, personality: d.personality, scenario: d.scenario, first_mes: d.first_mes, mes_example: d.mes_example, creatorcomment: d.creator_notes };
        await mergeCharacter(avatar, { ...top, data: { ...fields, extensions: ext, character_book: d.character_book || { name: worldName, extensions: {}, entries: [] } } });
        if (worldName) p.card.data.extensions.world = worldName;
        const after = await getCharacter(avatar);
        const w = worldName ? await loadWorld(worldName) : null;
        if ((after.data.first_mes || '') !== d.first_mes || (after.data.description || '') !== d.description) throw new Error('写回后核对不上，角色卡内容没有保存成功');
        p.source.world = worldName;
        p.source.print = printOf(after, w);
        return { worldName, count: Object.keys(entries).length };
    }

    /** 用写回前的备份还原 */
    async function restoreBackup(p) {
        const b = p.backup;
        if (!b) throw new Error('没有备份');
        if (b.world) await saveWorld(b.worldName, b.world);
        const d = b.card.data;
        const fields = {};
        for (const [f] of C.FIELDS) fields[f] = d[f] || '';
        fields.first_mes = d.first_mes || '';
        fields.alternate_greetings = d.alternate_greetings || [];
        const top = { description: fields.description, personality: fields.personality, scenario: fields.scenario, first_mes: fields.first_mes, mes_example: fields.mes_example, creatorcomment: fields.creator_notes };
        await mergeCharacter(p.source.avatar, { ...top, data: { ...fields, extensions: { world: b.worldName, regex_scripts: d.extensions.regex_scripts || [] }, character_book: { name: b.worldName, extensions: {}, entries: [], ...(d.character_book || {}) } } });
        p.source.print = printOf(await getCharacter(p.source.avatar), b.worldName ? await loadWorld(b.worldName) : null);
    }

    /** 没有头像时画一张带名字的 */
    async function blankPng(name) {
        const cv = document.createElement('canvas');
        cv.width = 400;
        cv.height = 600;
        const g = cv.getContext('2d');
        g.fillStyle = '#1f232b';
        g.fillRect(0, 0, 400, 600);
        g.fillStyle = '#62d6b5';
        g.font = 'bold 44px sans-serif';
        g.textAlign = 'center';
        const t = [...String(name || '角色卡')];
        for (let i = 0; i * 7 < t.length && i < 5; i++) g.fillText(t.slice(i * 7, i * 7 + 7).join(''), 200, 280 + i * 56);
        const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
        return new Uint8Array(await blob.arrayBuffer());
    }

    /** 这张卡的图片：导入的 PNG → 酒馆里的头像 → 画一张 */
    async function imageOf(p) {
        if (p.image) return p.image;
        if (p.source.type === 'character' && p.source.avatar) {
            try {
                const b = await fetchBytes(`/characters/${encodeURIComponent(p.source.avatar)}?t=${Date.now()}`);
                C.writeCardPng(b, {}); // 不是 PNG 会抛错
                return b;
            } catch (e) {
                /* 换下面的 */
            }
        }
        return blankPng(p.card.data.name);
    }

    /** 图片缩到长边 1280 再发，省流量也省 token。返回 data: 地址 */
    async function shrinkImage(blob) {
        const url = URL.createObjectURL(blob);
        try {
            const img = new Image();
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = () => reject(new Error('这张图打不开，换成 JPG、PNG 或 WebP'));
                img.src = url;
            });
            const k = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
            const cv = document.createElement('canvas');
            cv.width = Math.max(1, Math.round(img.naturalWidth * k));
            cv.height = Math.max(1, Math.round(img.naturalHeight * k));
            const g = cv.getContext('2d');
            g.fillStyle = '#fff'; // 透明底的图转 JPG 会变黑
            g.fillRect(0, 0, cv.width, cv.height);
            g.drawImage(img, 0, 0, cv.width, cv.height);
            return cv.toDataURL('image/jpeg', 0.88);
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    /** 这张卡自己的卡面，没有时返回 null */
    async function cardFace(p) {
        if (p.image) return new Blob([p.image], { type: 'image/png' });
        if (p.source.type !== 'character') return null;
        return new Blob([await fetchBytes(`/characters/${encodeURIComponent(p.source.avatar)}?t=${Date.now()}`)]);
    }

    async function exportPng(p) {
        return C.writeCardPng(await imageOf(p), C.buildCard(p));
    }

    /** 作为新卡存进酒馆，世界书也另存一本并绑定 */
    async function saveAsNew(p, name) {
        const entries = C.buildWorldEntries(p.items);
        const has = Object.keys(entries).length > 0;
        const worldName = has ? freeName(name, await worldNames()) : '';
        const card = C.buildCard(p, { name, worldName });
        delete card.chat;
        delete card.avatar;
        const png = C.writeCardPng(await imageOf(p), card);
        if (has) await saveWorld(worldName, { entries });
        const fd = new FormData();
        fd.append('avatar', new File([png], `${safeName(name)}.png`, { type: 'image/png' }));
        fd.append('file_type', 'png');
        const c = ctx();
        const resp = await fetch('/api/characters/import', { method: 'POST', headers: c.getRequestHeaders({ omitContentType: true }), body: fd, cache: 'no-cache' });
        const j = resp.ok ? await resp.json() : null;
        if (!j || j.error || !j.file_name) throw new Error(`新建角色卡失败${resp.ok ? '' : `：HTTP ${resp.status}`}`);
        const avatar = `${String(j.file_name).replace(/\.png$/i, '')}.png`;
        await c.getCharacters();
        allowRegex(avatar, card);
        return { avatar, worldName };
    }

    // ============================================
    // 局部正则
    // ============================================

    /** 允许这张卡的局部正则；和酒馆弹窗里点「允许」效果一样 */
    function allowRegex(avatar, card) {
        const list = (card.data.extensions || {}).regex_scripts;
        if (!Array.isArray(list) || !list.length) return 0;
        const c = ctx();
        const es = c.extensionSettings;
        if (!Array.isArray(es.character_allowed_regex)) es.character_allowed_regex = [];
        if (!es.character_allowed_regex.includes(avatar)) es.character_allowed_regex.push(avatar);
        try {
            if (c.accountStorage) c.accountStorage.setItem(`AlertRegex_${avatar}`, 'true');
        } catch (e) {
            /* 老版本没有 */
        }
        c.saveSettingsDebounced();
        return list.length;
    }

    const regexAllowed = (avatar) => (ctx().extensionSettings.character_allowed_regex || []).includes(avatar);

    // ============================================
    // 批量导入
    // ============================================

    /** 一张卡里有什么 */
    async function scanCharacter(avatar, names) {
        const card = await getCharacter(avatar);
        const d = card.data;
        const entries = C.entryList(d.character_book).length;
        const bound = d.extensions.world || '';
        return { entries, regex: (d.extensions.regex_scripts || []).length, bound, exists: !!bound && names.includes(bound), allowed: regexAllowed(avatar), bookName: (d.character_book && d.character_book.name) || bound || `${d.name}的世界书`, card };
    }

    /** policy：同名世界书 skip 跳过 / overwrite 覆盖 / rename 改名另存 */
    async function importOne(avatar, { policy, bind, regex }, names) {
        const s = await scanCharacter(avatar, names);
        const msg = [];
        if (s.entries) {
            let name = safeName(s.bookName);
            const clash = names.includes(name);
            if (clash && policy === 'skip') {
                msg.push(`世界书「${name}」已存在，跳过`);
            } else {
                if (clash && policy === 'rename') name = freeName(name, names);
                const entries = {};
                C.normalizeEntries(s.card.data.character_book).forEach((w, i) => {
                    let u = w.uid;
                    while (u === null || u === undefined || entries[u]) u = `${i}${u === undefined || u === null ? '' : `_${u}`}`;
                    entries[u] = { ...w, uid: u };
                });
                await saveWorld(name, { entries, originalData: s.card.data.character_book });
                if (!names.includes(name)) names.push(name);
                msg.push(`导入 ${s.entries} 条到「${name}」`);
            }
            // 跳过时只有这张卡还没绑定过才绑上已有的那本
            if (bind && s.bound !== name && !(clash && policy === 'skip' && s.exists)) {
                await post('/api/characters/merge-attributes', { avatar, data: { extensions: { world: name } } }, '绑定世界书');
                msg.push('已绑定');
            }
        }
        if (regex && s.regex) {
            allowRegex(avatar, s.card);
            msg.push(`启用 ${s.regex} 个正则`);
        }
        return msg.join('，') || '没有世界书和正则';
    }

    // ============================================
    // 聊天
    // ============================================

    function chatTexts() {
        return (ctx().chat || []).map((m) => String((m && m.mes) || ''));
    }

    /** 把写卡助手格式的内容写进当前聊天。messages: [{ user, text }] */
    async function writeToChat(messages) {
        const c = ctx();
        if (!c.getCurrentChatId || !c.getCurrentChatId()) throw new Error('先在酒馆里打开写卡助手的聊天');
        const cur = currentCharacter();
        for (const m of messages) {
            const mes = { name: m.user ? c.name1 : (cur && cur.name) || c.name2, is_user: !!m.user, is_system: false, send_date: new Date().toISOString(), mes: m.text, extra: {} };
            c.chat.push(mes);
            c.addOneMessage(mes);
        }
        await c.saveChat();
    }

    /** 写卡助手卡里的标签数据源 */
    async function helperTags() {
        const list = listCharacters().filter((x) => /写卡助手/.test(x.name));
        if (!list.length) throw new Error('酒馆里没找到名字带「写卡助手」的角色卡');
        for (const x of list) {
            const card = await getCharacter(x.avatar);
            const t = C.readHelperTags(C.entryList(card.data.character_book));
            if (Object.values(t).some((y) => y.length)) return t;
        }
        throw new Error('写卡助手的世界书里没找到标签数据源');
    }

    /** 名字带「写卡助手」的卡打开着没有 */
    const inHelperChat = () => /写卡助手/.test((currentCharacter() || {}).name || '');

    // ============================================
    // 后台保活
    // ============================================
    // 有请求在跑时放一段听不见的低频声音，页面切到后台不容易被暂停。做法和小说导入改写一样
    const KeepAlive = (() => {
        let ac = null;
        let osc = null;
        let users = 0;
        let off = null;
        let wake = null;
        const quiet = () => {
            try {
                if (osc) osc.stop();
            } catch (e) {
                /* 已经停了 */
            }
            osc = null;
            if (wake) wake.release().catch(() => {});
            wake = null;
        };
        const play = () => {
            try {
                const AC = root.AudioContext || root.webkitAudioContext;
                if (!AC) return;
                if (!ac) ac = new AC();
                if (ac.state === 'suspended') ac.resume().catch(() => {});
                if (!osc) {
                    osc = ac.createOscillator();
                    const g = ac.createGain();
                    osc.frequency.value = 30;
                    g.gain.value = 0.002;
                    osc.connect(g);
                    g.connect(ac.destination);
                    osc.start();
                }
            } catch (e) {
                /* 出不了声就算了 */
            }
        };
        return {
            acquire() {
                users++;
                clearTimeout(off);
                play();
                if (!wake && root.navigator && root.navigator.wakeLock) root.navigator.wakeLock.request('screen').then((w) => (users ? (wake = w) : w.release()), () => {});
            },
            release() {
                users = Math.max(0, users - 1);
                if (!users) {
                    clearTimeout(off);
                    off = setTimeout(quiet, 30000);
                }
            },
        };
    })();

    // ============================================
    // AI 请求
    // ============================================

    const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
    const BACKOFF = [2, 4, 8, 15, 30, 60];

    /** 请求放在独立线程里收，页面在后台被放慢时照样收着 */
    const WORKER_SRC = `onmessage=async(e)=>{const m=e.data;const c=new AbortController();let t;const arm=()=>{clearTimeout(t);t=setTimeout(()=>c.abort(),m.idle)};
try{arm();const r=await fetch(m.url,{method:'POST',headers:m.headers,body:m.body,signal:c.signal});postMessage({t:'head',status:r.status,ct:r.headers.get('content-type')||''});
const rd=r.body.getReader();const d=new TextDecoder();for(;;){arm();const x=await rd.read();if(x.done)break;postMessage({t:'chunk',s:d.decode(x.value,{stream:true})})}clearTimeout(t);postMessage({t:'done'})}
catch(x){clearTimeout(t);postMessage({t:'err',idle:c.signal.aborted,message:String(x&&x.message||x)})}}`;
    let workerUrl = '';
    let workerBroken = false;

    const fail = (message, retryable) => Object.assign(new Error(message), { retryable });
    const ABORTED = () => Object.assign(new Error('已停止'), { aborted: true });

    /** 发请求并逐段交出文字；返回 { status, ct } */
    function streamFetch(url, headers, body, idle, signal, onHead, onText) {
        const viaPage = async () => {
            const c = new AbortController();
            let timer;
            const arm = () => {
                clearTimeout(timer);
                timer = setTimeout(() => c.abort(), idle);
            };
            const stop = () => c.abort();
            signal.addEventListener('abort', stop);
            try {
                arm();
                const r = await fetch(url, { method: 'POST', headers, body, signal: c.signal });
                onHead(r.status, r.headers.get('content-type') || '');
                const rd = r.body.getReader();
                const d = new TextDecoder();
                for (;;) {
                    arm();
                    const { done, value } = await rd.read();
                    if (done) break;
                    onText(d.decode(value, { stream: true }));
                }
            } catch (e) {
                if (signal.aborted) throw ABORTED();
                throw fail(c.signal.aborted ? '太久没有收到新数据' : `网络错误：${e.message}`, true);
            } finally {
                clearTimeout(timer);
                signal.removeEventListener('abort', stop);
            }
        };
        if (workerBroken || typeof Worker !== 'function') return viaPage();
        return new Promise((resolve, reject) => {
            let w;
            let headed = false;
            try {
                if (!workerUrl) workerUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
                w = new Worker(workerUrl);
            } catch (e) {
                workerBroken = true;
                viaPage().then(resolve, reject);
                return;
            }
            const stop = () => {
                end();
                reject(ABORTED());
            };
            const end = () => {
                signal.removeEventListener('abort', stop);
                w.terminate();
            };
            signal.addEventListener('abort', stop);
            w.onmessage = ({ data: m }) => {
                try {
                    if (m.t === 'head') {
                        headed = true;
                        onHead(m.status, m.ct);
                    } else if (m.t === 'chunk') onText(m.s);
                    else {
                        end();
                        if (m.t === 'done') resolve();
                        else reject(fail(m.idle ? '太久没有收到新数据' : `网络错误：${m.message}`, true));
                    }
                } catch (e) {
                    end();
                    reject(e);
                }
            };
            w.onerror = () => {
                end();
                if (headed) reject(fail('接收回复的线程出错', true));
                else {
                    workerBroken = true;
                    viaPage().then(resolve, reject);
                }
            };
            w.postMessage({ url, headers, body, idle });
        });
    }

    function chatUrl(endpoint) {
        let b = String(endpoint || '').trim();
        if (!b) throw new Error('还没填 API 地址');
        if (!/^https?:\/\//i.test(b)) b = `https://${b}`;
        b = b.replace(/\/+$/, '');
        return /\/chat\/completions$/i.test(b) ? b : `${b}/chat/completions`;
    }

    function importerSettings() {
        try {
            return JSON.parse(root.localStorage.getItem('novelImporterSettings') || '{}') || {};
        } catch (e) {
            return {};
        }
    }

    /** 现在能用哪几种连接 */
    function apiChoices() {
        const out = [];
        const n = importerSettings();
        if (n.apiEndpoint) out.push({ id: 'importer', name: `小说导入改写的 API（${n.apiModel || '未选模型'}）` });
        out.push({ id: 'tavern', name: '酒馆当前连接' });
        try {
            for (const p of ctx().ConnectionManagerRequestService.getSupportedProfiles()) out.push({ id: `profile:${p.id}`, name: `连接配置：${p.name}` });
        } catch (e) {
            /* 没开连接管理器 */
        }
        out.push({ id: 'custom', name: '单独填 API' });
        return out;
    }

    async function openaiCall(cfg, messages, { maxTokens, temperature, timeout, signal, onText }) {
        const headers = { 'Content-Type': 'application/json' };
        if (cfg.key) headers.Authorization = `Bearer ${cfg.key}`;
        const body = { model: cfg.model, messages, stream: true, max_tokens: maxTokens };
        if (temperature !== '' && temperature !== null && !isNaN(Number(temperature))) body.temperature = Number(temperature);
        Object.assign(body, cfg.extra || {});
        let status = 0;
        let sse = false;
        let raw = '';
        let buf = '';
        let full = '';
        let finish = '';
        const line = (l) => {
            const t = l.trim();
            if (!t.startsWith('data:')) return;
            const d = t.slice(5).trim();
            if (!d) return;
            if (d === '[DONE]') {
                finish = finish || 'stop';
                return;
            }
            let j;
            try {
                j = JSON.parse(d);
            } catch (e) {
                return;
            }
            if (j.error) throw fail(`接口报错：${j.error.message || JSON.stringify(j.error)}`, true);
            const ch = (j.choices || [])[0] || {};
            if (ch.finish_reason) finish = ch.finish_reason;
            const t2 = (ch.delta && ch.delta.content) || '';
            if (t2) full += t2;
            if (onText) onText(full, !full);
        };
        await streamFetch(chatUrl(cfg.endpoint), headers, JSON.stringify(body), timeout, signal, (s, ct) => {
            status = s;
            sse = /event-stream/.test(ct);
        }, (s) => {
            if (!sse || status < 200 || status >= 300) {
                raw += s;
                return;
            }
            buf += s;
            const ls = buf.split('\n');
            buf = ls.pop();
            ls.forEach(line);
        });
        if (status < 200 || status >= 300) throw fail(`API 返回 ${status}：${raw.slice(0, 200)}`, RETRYABLE.has(status));
        if (!sse) {
            let j;
            try {
                j = JSON.parse(raw);
            } catch (e) {
                throw fail('接口返回的不是 JSON，检查 API 地址对不对', false);
            }
            if (j.error) throw fail(`接口报错：${j.error.message || JSON.stringify(j.error)}`, false);
            const ch = (j.choices || [])[0] || {};
            return { text: (ch.message && ch.message.content) || '', truncated: /length|max_tokens/i.test(ch.finish_reason || '') };
        }
        if (buf) line(buf);
        return { text: full, truncated: !finish || /length|max_tokens/i.test(finish) };
    }

    // 酒馆当前连接会把 {{user}} 之类的宏换成实际名字，改卡时会把占位符改没，发之前先换个写法
    const hideMacros = (s) => s.replace(/\{\{/g, '⦃').replace(/\}\}/g, '⦄').replace(/<(user|bot|char)>/gi, '⟨$1⟩');
    const showMacros = (s) => s.replace(/⦃/g, '{{').replace(/⦄/g, '}}').replace(/⟨(user|bot|char)⟩/gi, '<$1>');

    /** 带图的消息换成接口认的写法：文字一段、图片各一段 */
    const withParts = (text, images) => [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))];
    const toWire = (m) => ({ role: m.role, content: m.images ? withParts(m.content, m.images) : m.content });

    /** generateRaw 只收文字：先放一个记号，等酒馆处理完宏、发出去之前再换成图片 */
    function attachImages(c, messages) {
        const marks = messages.map((m, i) => (m.images ? { mark: `[[cw-image-${Date.now()}-${i}]]`, images: m.images } : null));
        if (!marks.some(Boolean)) return { marks, off: () => {} };
        const ev = (c.eventTypes || c.event_types || {}).CHAT_COMPLETION_PROMPT_READY;
        if (!c.eventSource || !ev || (c.mainApi && c.mainApi !== 'openai')) throw fail('酒馆现在的连接不是聊天补全，发不了图片。换成聊天补全，或在接口设置里换一个接口', false);
        const put = ({ chat }) => {
            for (const m of chat || []) {
                const x = typeof m.content === 'string' && marks.find((y) => y && m.content.includes(y.mark));
                if (x) m.content = withParts(m.content.replace(x.mark, '').trim(), x.images);
            }
        };
        c.eventSource.on(ev, put);
        return { marks, off: () => c.eventSource.removeListener(ev, put) };
    }

    async function callOnce(api, messages, o) {
        const s = importerSettings();
        if (api.kind === 'importer') {
            let extra = {};
            try {
                extra = JSON.parse(s.extraBody || '{}');
            } catch (e) {
                /* 写坏了就不带 */
            }
            for (const k of ['model', 'messages', 'stream']) delete extra[k];
            if (s.reasoningEffort) extra.reasoning_effort = s.reasoningEffort;
            return openaiCall({ endpoint: s.apiEndpoint, key: s.apiKey, model: s.apiModel, extra }, messages.map(toWire), o);
        }
        if (api.kind === 'custom') return openaiCall({ endpoint: api.endpoint, key: api.key, model: api.model }, messages.map(toWire), o);
        const c = ctx();
        const race = (p) => Promise.race([p, new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(ABORTED()), { once: true }))]);
        try {
            if (String(api.kind).startsWith('profile:')) {
                const r = await race(c.ConnectionManagerRequestService.sendRequest(api.kind.slice(8), messages.map(toWire), o.maxTokens, { stream: false, signal: o.signal, extractData: true, includePreset: false, includeInstruct: false }, o.temperature !== '' && o.temperature !== null ? { temperature: Number(o.temperature) } : {}));
                return { text: String((r && r.content) || ''), truncated: false };
            }
            o.signal.addEventListener('abort', () => c.stopGeneration && c.stopGeneration(), { once: true });
            const { marks, off } = attachImages(c, messages);
            try {
                const prompt = messages.map((m, i) => ({ role: m.role, content: hideMacros(m.content) + (marks[i] ? `\n${marks[i].mark}` : '') }));
                const text = await race(c.generateRaw({ prompt, responseLength: o.maxTokens, trimNames: false }));
                return { text: showMacros(String(text || '')), truncated: false };
            } finally {
                off();
            }
        } catch (e) {
            if (e.aborted || o.signal.aborted) throw ABORTED();
            if (e.retryable === false) throw e;
            const cause = e.cause ? `（${e.cause.message || e.cause}）` : '';
            throw fail(`${e.message || e}${cause}`, true);
        }
    }

    /**
     * 发一次请求，网络问题自动重试。
     * @returns {Promise<{ text, truncated }>}
     */
    async function callAI(api, messages, { signal, onText, onRetry, retries = 3, maxTokens = 16000, temperature = '', timeout = 300000 }) {
        KeepAlive.acquire();
        try {
            for (let k = 0; ; k++) {
                if (signal.aborted) throw ABORTED();
                try {
                    const r = await callOnce(api, messages, { signal, onText, maxTokens, temperature, timeout });
                    if (!r.text.trim()) throw fail('回复是空的', true);
                    return r;
                } catch (e) {
                    if (e.aborted) throw e;
                    if (!e.retryable || k >= retries) {
                        if (messages.some((m) => m.images) && !/网络错误|没有收到新数据|发不了图片/.test(e.message)) e.message += '。这次带了附图，也可能是这个模型不支持看图';
                        throw e;
                    }
                    const wait = BACKOFF[Math.min(k, BACKOFF.length - 1)];
                    if (onRetry) onRetry(e.message, wait, k + 1);
                    for (let t = 0; t < wait * 4 && !signal.aborted; t++) await sleep(250);
                }
            }
        } finally {
            KeepAlive.release();
        }
    }

    async function fetchModels(endpoint, key) {
        const url = chatUrl(endpoint).replace(/\/chat\/completions$/i, '/models');
        const r = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        return (Array.isArray(d.data) ? d.data : Array.isArray(d) ? d : d.models || []).map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
    }

    /** 酒馆当前的聊天补全预设 */
    function currentPreset() {
        const s = ctx().chatCompletionSettings;
        if (!s || !Array.isArray(s.prompts)) throw new Error('酒馆现在用的不是聊天补全，没有可读的预设');
        return { name: s.preset_settings_openai || '酒馆当前预设', json: C.clone({ prompts: s.prompts, prompt_order: s.prompt_order, squash_system_messages: s.squash_system_messages }) };
    }

    // ============================================
    // 本地存储
    // ============================================

    let dbp = null;
    function db() {
        if (!dbp) {
            dbp = new Promise((resolve, reject) => {
                const r = root.indexedDB.open('CardWorkshopDB', 1);
                r.onupgradeneeded = () => {
                    r.result.createObjectStore('projects', { keyPath: 'id' });
                    r.result.createObjectStore('meta', { keyPath: 'id' });
                };
                r.onsuccess = () => resolve(r.result);
                r.onerror = () => reject(new Error('打不开本地存储'));
            });
            dbp.catch(() => (dbp = null));
        }
        return dbp;
    }

    async function tx(mode, run) {
        const d = await db();
        return new Promise((resolve, reject) => {
            const t = d.transaction(['projects', 'meta'], mode);
            const out = run(t.objectStore('projects'), t.objectStore('meta'));
            t.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
            t.onerror = t.onabort = () => reject(new Error(`本地存储出错：${(t.error && t.error.message) || '未知'}`));
        });
    }

    const metaOf = (p) => ({ id: p.id, name: p.name, count: p.items.length, version: p.versions.length ? p.versions[p.versions.length - 1].n : 0, pending: p.pending ? (p.pending.changes || []).length : 0, running: !!(p.job && p.job.batches && p.job.batches.some((b) => b.status !== 'done')), updated: p.updated });
    const saveProject = (p) => tx('readwrite', (a, b) => {
        a.put(p);
        b.put(metaOf(p));
    });
    const loadProject = (id) => tx('readonly', (a) => a.get(id));
    const deleteProject = (id) => tx('readwrite', (a, b) => {
        a.delete(id);
        b.delete(id);
    });
    const listProjects = async () => (await tx('readonly', (a, b) => b.getAll())).sort((x, y) => y.updated - x.updated);

    root.CardWorkshopST = {
        ctx, currentCharacter, listCharacters, indexOf, getCharacter, worldNames, loadWorld, saveWorld, openCharacter, printNow, changedOutside, writeBack, restoreBackup,
        shrinkImage, cardFace, exportPng, saveAsNew, safeName, scanCharacter, importOne, regexAllowed,
        chatTexts, writeToChat, helperTags, inHelperChat, currentPreset,
        apiChoices, callAI, fetchModels, importerSettings,
        saveProject, loadProject, deleteProject, listProjects,
    };
})(typeof window !== 'undefined' ? window : globalThis);
