// ============================================================
// tools/e2e-multi-book.mjs · 多本小说同时处理的端到端测试
//
// 在真的浏览器里把「小说导入改写」跑起来，接一个假的 AI 接口，同时处理三本小说，
// 然后逐项核对：每本书的正文、世界书、表格、日志、实时输出里只有它自己的内容，没有别的书的。
//
// 和 tools 里另外三个脚本不同，这个要装 playwright 和 Chrome（装插件、平时改代码都不需要它）：
//   npm i -g playwright   或者   NODE_PATH=$(npm root -g) node tools/e2e-multi-book.mjs
// 可选环境变量：CHROME=浏览器路径，HEADFUL=1 看着它跑，BG=0 关掉「用独立线程接收回复」再测一遍，SHOTS=文件夹 顺手截几张图。
// ============================================================

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
let chromium;
try {
    ({ chromium } = require('playwright'));
} catch (e) {
    console.error('没找到 playwright：先 npm i -g playwright，再用 NODE_PATH=$(npm root -g) node tools/e2e-multi-book.mjs 运行');
    process.exit(2);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKS = ['甲书', '乙书', '丙书'];
const CHAPTERS = 5;

// ---------- 测试用的小说：每一段都带着这本书自己的记号 ----------
function novel(mark) {
    const out = [];
    for (let c = 1; c <= CHAPTERS; c++) {
        out.push(`第${c}章 ${mark}的第${c}章`);
        for (let p = 1; p <= 12; p++) out.push(`${mark}第${c}章第${p}段。${`${mark}的主角在${mark}的世界里赶路，路上遇到了${mark}的同伴，两个人说了很久的话。`.repeat(2)}`);
    }
    return out.join('\n');
}

// ---------- 假的 AI 接口 ----------
const seen = []; // 每次请求：{ marks, layerNo, stream }
const problems = [];
const slow = 30; // 每段之间等多少毫秒（让几本书的回复交错着到）
// 闸门：关着的时候，这本书的回复写到一半就停住，等测试放行（这样「几本同时在出字」的那一刻是确定的，不靠碰运气）
const held = new Set();
const waiters = new Map();
function gate(mark, hold) {
    if (hold) return held.add(mark);
    held.delete(mark);
    for (const go of waiters.get(mark) || []) go();
    waiters.delete(mark);
}
/** 闸门关着时不是干等：每隔一小会儿发一点「思考」内容，让这本书的实时输出一直在动（它在后台时会不会画到别的书的界面上，就靠这个测） */
async function passGate(mark, res) {
    while (held.has(mark)) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `${mark}在想。` } }] })}\n\n`);
        await Promise.race([new Promise((r) => setTimeout(r, 40)), new Promise((r) => waiters.set(mark, [...(waiters.get(mark) || []), r]))]);
    }
}

function replyFor(body) {
    const raw = JSON.stringify(body.messages || []);
    const marks = MARKS.filter((m) => raw.includes(m));
    if (marks.length !== 1) problems.push(`有一次请求里出现了 ${marks.length} 本书的内容：${marks.join('、') || '（一本都没有）'}`);
    const mark = marks[0] || '无名';
    const n = seen.filter((s) => s.marks[0] === mark).length + 1;
    seen.push({ marks, n });
    return mark + '\u0000' + [
        `<bt>${mark}标题${n}</bt>`,
        `<摘要>${mark}摘要${n}</摘要>`,
        `<补丁>\n</补丁>`,
        `<改写判定>${JSON.stringify({ 触发: false, 规则: '', 说明: '', 回归原文: false })}</改写判定>`,
        `<称呼>${mark}阿主 / 小少爷</称呼>`,
        `<世界书>${JSON.stringify({ 角色: { [`${mark}角色${n}`]: { 关键词: [`${mark}角色${n}`], 内容: `${mark}角色${n}的设定` } } })}</世界书>`,
        `<表格>${JSON.stringify({ 事件历史: [{ 操作: '插入', 数据: { 事件: `${mark}事件${n}`, 日期: `${mark}日期`, 地点: `${mark}地点`, 情绪: `${mark}情绪` } }] })}</表格>`,
    ].join('\n');
}

const MIME = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };
const HARNESS = `<!doctype html><html><head><meta charset="utf-8"><title>harness</title></head><body>
<script>
  window.__toasts = [];
  window.toastr = Object.fromEntries(['info','success','warning','error'].map((t) => [t, (m) => window.__toasts.push(t + ':' + m)]));
  window.SillyTavern = { getContext: () => ({ name1: '测试用户', characters: [], chat: [] }) };
</script>
<script src="/novelImporter/proofread.js"></script>
<script src="/novelImporter/core.js"></script>
<script src="/novelImporter/plotMap.js"></script>
<script src="/novelImporter/stBridge.js"></script>
<script src="/novelImporter/ui.js"></script>
</body></html>`;

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        let data = '';
        for await (const chunk of req) data += chunk;
        const [mark, text] = replyFor(JSON.parse(data)).split('\u0000');
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const step = Math.ceil(text.length / 8);
        for (let i = 0; i < text.length; i += step) {
            await new Promise((r) => setTimeout(r, slow + Math.random() * slow));
            if (i >= step * 4) await passGate(mark, res); // 写到一半，闸门关着就停在这（一直发思考内容）
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + step) } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
    }
    if (url.pathname === '/harness.html') {
        res.writeHead(200, { 'content-type': MIME['.html'] });
        return res.end(HARNESS);
    }
    const file = path.join(ROOT, decodeURIComponent(url.pathname));
    if (file.startsWith(ROOT) && existsSync(file) && MIME[path.extname(file)]) {
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] });
        return res.end(await readFile(file));
    }
    res.writeHead(404);
    res.end('not found');
});

// ---------- 小工具 ----------
let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
    if (ok) pass += 1;
    else fail += 1;
    console.log(`${ok ? '✅' : '❌'} ${name}${!ok && detail ? `\n     ${detail}` : ''}`);
}

/** 在页面里取每本书现在的全部产出，按书名分开 */
async function collect(page) {
    return page.evaluate(() => {
        const hub = window.NovelImporter._hub;
        const out = {};
        for (const [id, inst] of hub.state.instances) {
            const S = inst._state;
            if (!S.text || !S.engine) continue;
            const e = S.engine;
            const floors = e.renderFloors({}).map((f) => `${f.title || ''}\n${f.heading || ''}\n${f.summary || ''}\n${f.body || ''}`);
            out[S.fileName] = {
                id,
                done: e.results.filter((r) => r && r.status === 'done').length,
                total: e.layers.length,
                running: e.running,
                floors: floors.join('\n'),
                worldbook: JSON.stringify(e.exportWorldbook()),
                tables: JSON.stringify(e.exportTables()),
                raw: e.results.map((r) => (r && r.raw) || '').join('\n'),
                log: S.logLines.join('\n'),
                stream: S.stream || '',
                settings: { protagonistName: S.settings.protagonistName, apiModel: S.settings.apiModel, layerChars: S.settings.layerChars, expansionRatio: S.settings.expansionRatio },
            };
        }
        return out;
    });
}

/** 一本书的各项产出里只许有它自己的记号 */
function checkIsolated(label, books) {
    for (const mark of MARKS) {
        const b = books[`${mark}.txt`];
        if (!b) {
            check(`${label}：找得到《${mark}》`, false);
            continue;
        }
        const others = MARKS.filter((m) => m !== mark);
        for (const part of ['floors', 'worldbook', 'tables', 'raw', 'stream', 'log']) {
            const leaked = others.filter((o) => b[part].includes(o));
            check(`${label}：《${mark}》的${{ floors: '正文', worldbook: '世界书', tables: '表格', raw: 'AI 原始输出', stream: '实时输出', log: '日志' }[part]}里没有别的书的内容`, !leaked.length, `混进了：${leaked.join('、')}`);
        }
        check(`${label}：《${mark}》的正文、世界书、表格里是它自己的内容`, b.floors.includes(mark) && b.worldbook.includes(`${mark}角色`) && b.tables.includes(`${mark}事件`));
    }
}

// 「开始」在底栏里，总览页不显示底栏：直接触发它的点击（它自己会切到处理页）
const clickStart = () => page.evaluate(() => document.getElementById('nim-start').click());
// SHOTS=文件夹：顺手在几个关键时刻截图
const shot = async (name) => process.env.SHOTS && page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) });
const waitFor = async (page, fn, arg, timeout = 60000) => page.waitForFunction(fn, arg, { timeout, polling: 100 });

// ---------- 开跑 ----------
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const exe = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => existsSync(p));
const browser = await chromium.launch({ headless: !process.env.HEADFUL, executablePath: exe, args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 420, height: 880 } });
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e && e.stack ? e.stack : e)));
page.on('dialog', (d) => d.accept());

try {
    // 先放好设置：接口指到假接口，每层 1500 字；再放一份「老版本」只存一本书的进度，看能不能搬成书架上的第一本
    await page.goto(`${origin}/harness.html`);
    await page.evaluate(
        async ({ origin, legacyText, bg }) => {
            localStorage.setItem(
                'novelImporterSettings',
                JSON.stringify({ apiEndpoint: `${origin}/v1`, apiModel: 'mock-model', apiKey: 'k', layerChars: 1500, keepAlive: false, bgReceive: bg, reviewMode: 'off', protagonistName: '', glossaryEnabled: false }),
            );
            localStorage.setItem('nim-max-running-books', '2');
            await new Promise((res, rej) => {
                const req = indexedDB.open('NovelImporterDB', 1);
                req.onupgradeneeded = (e) => e.target.result.createObjectStore('task', { keyPath: 'key' });
                req.onsuccess = (e) => {
                    const tx = e.target.result.transaction(['task'], 'readwrite');
                    tx.objectStore('task').put({ key: 'current', value: { text: legacyText, fileName: '甲书.txt', engine: null, meta: {} }, time: Date.now() });
                    tx.oncomplete = () => {
                        e.target.result.close();
                        res();
                    };
                    tx.onerror = () => rej(tx.error);
                };
                req.onerror = () => rej(req.error);
            });
        },
        { origin, legacyText: novel('甲书'), bg: process.env.BG !== '0' },
    );
    await page.reload();

    // 1. 打开：先到书架，老进度变成书架上的一本；点卡片进去
    await page.evaluate(() => window.NovelImporter.open());
    await page.waitForSelector('#nim-shelf');
    let list = await page.evaluate(() => window.NovelImporter._hub.bookList().map((b) => b.name));
    check('老版本存的那一本搬到了书架上', list.length === 1 && list[0] === '甲书', JSON.stringify(list));
    check('打开插件先到书架，上面有《甲书》的卡片', (await page.textContent('#nim-shelf-list')).includes('甲书'));
    await page.click('#nim-shelf-list .nim-book .nim-book-name');
    await page.waitForSelector('#nim-modal');
    check('点卡片进这本书，标题是书名，左上角有「‹ 书架」', await page.evaluate(() => window.NovelImporter._state.fileName === '甲书.txt' && document.getElementById('nim-head-title').textContent === '甲书' && document.getElementById('nim-shelf-btn').textContent.includes('书架')));

    // 给每本书放同一份表格模板（测表格用）
    const setTemplate = () =>
        page.evaluate(() => {
            const C = window.NovelImporterCore;
            const S = window.NovelImporter._state;
            S.tableTemplate = C.parseTableTemplate({ tableStructure: [{ tableName: '事件历史', enable: true, columns: ['事件', '日期', '地点', '情绪'] }] });
        });
    await setTemplate();
    const setField = (id, v) =>
        page.evaluate(
            ([id, v]) => {
                const el = document.getElementById(id);
                el.value = v;
                el.dispatchEvent(new Event('change', { bubbles: true }));
            },
            [id, v],
        );
    const instStatus = (name) => page.evaluate((name) => [...window.NovelImporter._hub.state.instances.values()].map((i) => i.status()).find((s) => s.fileName === name), name);
    const waitStatus = (name, cond, timeout = 60000) => waitFor(page, ([name, cond]) => { const s = [...window.NovelImporter._hub.state.instances.values()].map((i) => i.status()).find((x) => x.fileName === name); return s && new Function('s', `return ${cond}`)(s); }, [name, cond], timeout);
    const liveHas = (name, mark) => waitFor(page, ([name, mark]) => { const i = [...window.NovelImporter._hub.state.instances.values()].find((x) => x._state.fileName === name); return i && (i._state.stream || '').includes(mark); }, [name, mark]);

    // 《甲书》设成每层都停下来审阅；它的回复先卡在一半
    await setField('nim-f-reviewMode', 'every');
    gate('甲书', true);
    await clickStart(); // 甲书：分层并开始
    await waitStatus('甲书.txt', 's.running');
    check('《甲书》开始处理', true);
    await liveHas('甲书.txt', '甲书标题');

    // 2. 甲书在跑的时候加第二本：从书架的「添加小说」选文件
    await page.click('#nim-shelf-btn');
    await page.waitForSelector('#nim-shelf');
    check('回书架后《甲书》还在后台跑', (await instStatus('甲书.txt')).running === true);
    await page.setInputFiles('#nim-shelf-file', { name: '乙书.txt', mimeType: 'text/plain', buffer: Buffer.from(novel('乙书'), 'utf8') });
    await waitFor(page, () => window.NovelImporter._state && window.NovelImporter._state.fileName === '乙书.txt' && window.NovelImporter._state.engine);
    await page.waitForSelector('#nim-modal');
    await setTemplate();
    check('新加的书不带上一本书的主角原名', (await page.evaluate(() => window.NovelImporter._state.settings.protagonistName)) === '');
    // 只管这本的设置改两个（审阅方式、主角原名），共用的设置改一个（模型）
    await setField('nim-f-reviewMode', 'off');
    await setField('nim-f-protagonistName', '乙书主角');
    await setField('nim-f-apiModel', 'mock-model-2');
    gate('乙书', true);
    await clickStart();
    await waitStatus('乙书.txt', 's.running');
    await liveHas('乙书.txt', '乙书标题');
    check('《乙书》开始处理，这时《甲书》也在跑', (await instStatus('甲书.txt')).running && (await instStatus('乙书.txt')).running);
    await waitFor(page, () => !document.getElementById('nim-bg-strip').hidden && document.getElementById('nim-bg-strip').textContent.includes('甲书'));
    check('屏幕上有后台提示条，写着《甲书》', true);
    await shot('书内-后台提示条');

    // 3. 在正在处理的书里再选一本小说：不清空它，而是变成第三本；名额只有 2 个，第三本排队
    await page.setInputFiles('#nim-file', { name: '丙书.txt', mimeType: 'text/plain', buffer: Buffer.from(novel('丙书'), 'utf8') });
    await waitFor(page, () => window.NovelImporter._state && window.NovelImporter._state.fileName === '丙书.txt' && window.NovelImporter._state.engine);
    await setTemplate();
    await setField('nim-f-reviewMode', 'off');
    list = await page.evaluate(() => window.NovelImporter._hub.bookList().map((b) => b.name));
    check('在《乙书》里再选小说：变成第三本，前两本都还在', list.join() === '甲书,乙书,丙书', list.join());
    await clickStart();
    await waitStatus('丙书.txt', 's.queued');
    check('同时最多跑 2 本：《丙书》排队', (await instStatus('丙书.txt')).queued === true && (await instStatus('丙书.txt')).running === false);
    check('《丙书》排队时「开始」按钮写着排队中', (await page.textContent('#nim-start')).includes('排队'));

    // 4. 甲、乙两本都正出字出到一半：来回切书，看每本的界面上是不是只有它自己的内容
    for (let k = 0; k < 6; k++) {
        const id = await page.evaluate((k) => window.NovelImporter._hub.bookList()[k % 3].id, k);
        await page.evaluate((id) => window.NovelImporter._hub.openBook(id), id);
        await page.waitForSelector('#nim-modal');
        const view = await page.evaluate(() => ({ name: window.NovelImporter._state.fileName, info: document.getElementById('nim-head-title').textContent, stream: document.getElementById('nim-stream').textContent, layers: document.getElementById('nim-layers').textContent, log: document.getElementById('nim-log').textContent }));
        const mark = view.name.replace('.txt', '');
        const others = MARKS.filter((m) => m !== mark);
        const all = view.info + view.stream + view.layers + view.log;
        check(`切到《${mark}》：界面上（标题、实时输出、分层列表、日志）没有别的书的内容`, view.info.includes(mark) && !others.some((o) => all.includes(o)), JSON.stringify(view).slice(0, 300));
        if (mark !== '丙书') check(`切到《${mark}》：实时输出里是它自己正在生成的内容`, view.stream.includes(`${mark}标题`), view.stream.slice(0, 120));
        else check('切到《丙书》（还在排队）：实时输出是空的', view.stream === '', view.stream.slice(0, 120));
        await page.waitForTimeout(250);
        // 停留的这一会儿，后台的书一直在出字：再看一眼，界面有没有被别的书画上去
        const again = await page.evaluate(() => document.getElementById('nim-head-title').textContent + document.getElementById('nim-stream').textContent + document.getElementById('nim-layers').textContent + document.getElementById('nim-log').textContent + document.getElementById('nim-status').textContent);
        check(`停在《${mark}》时，后台正在出字的书没有画到它的界面上`, !others.some((o) => again.includes(o)), again.slice(0, 200));
    }

    // 点书名：菜单里列着三本书和各自的状态，点另一本就切过去
    await page.click('#nim-book-switch');
    const menu = await page.evaluate(() => ({ hidden: document.getElementById('nim-book-menu').hidden, text: document.getElementById('nim-book-menu').textContent }));
    check('点书名弹出切书菜单，三本书和状态都在', !menu.hidden && MARKS.every((m) => menu.text.includes(m)) && menu.text.includes('处理中') && menu.text.includes('正在看'), menu.text);
    await page.click('#nim-book-menu .nim-book-item:nth-child(1)');
    await waitFor(page, () => window.NovelImporter._state.fileName === '甲书.txt' && document.getElementById('nim-head-title') && document.getElementById('nim-head-title').textContent === '甲书');
    check('在菜单里点《甲书》就切过去', true);
    await shot('书内-切书菜单前');
    await page.click('#nim-book-switch');
    await shot('书内-切书菜单');
    await page.click('.nim-body');
    check('点菜单外面收起菜单', await page.evaluate(() => document.getElementById('nim-book-menu').hidden));

    // 5. 放行《甲书》：它写完第 1 层停下等审阅，名额空出来，排队的《丙书》自动开始
    await page.evaluate(() => window.NovelImporter._hub.openBook(window.NovelImporter._hub.bookList()[2].id)); // 屏幕上换成《丙书》，《甲书》在后台
    await page.waitForSelector('#nim-modal');
    gate('丙书', true);
    gate('甲书', false);
    await waitStatus('甲书.txt', 's.reviewing === 0 && !s.running');
    check('《甲书》写完第 1 层停下等审阅', true);
    await waitStatus('丙书.txt', 's.running && !s.queued');
    check('《甲书》等审阅不占名额：排队的《丙书》自动开始', true);
    const toasts = await page.evaluate(() => window.__toasts.join('\n'));
    check('后台的书停下等审阅时有提示，并且带着书名', /《甲书》第 1 层写完了，等你审阅/.test(toasts), toasts.slice(-300));
    await liveHas('丙书.txt', '丙书标题');

    // 6. 回书架：三本各是什么状态一目了然；停掉《丙书》再继续；《甲书》一层层审阅通过
    await page.evaluate(() => window.NovelImporter._hub.showShelf());
    await page.waitForSelector('#nim-shelf');
    await waitFor(page, () => /等你审阅/.test(document.getElementById('nim-shelf-list').textContent) && /正在写第 \d+ 层/.test(document.getElementById('nim-shelf-list').textContent));
    const shelfText = await page.textContent('#nim-shelf-list');
    await shot('书架');
    check('书架卡片上显示每本书的状态和正在写第几层', shelfText.includes('甲书') && shelfText.includes('乙书') && shelfText.includes('丙书') && shelfText.includes('等你审阅') && /正在写第 \d+ 层/.test(shelfText), shelfText.slice(0, 300));
    await page.click('#nim-shelf-list .nim-book:nth-child(3) [data-act="stop"]');
    await waitStatus('丙书.txt', '!s.running && !s.busy');
    check('在书架上停止《丙书》，别的书不受影响', (await instStatus('乙书.txt')).running === true);
    gate('丙书', false);
    gate('乙书', false);
    await page.click('#nim-shelf-list .nim-book:nth-child(3) [data-act="start"]');
    // 《甲书》每层都要审阅：停下一次就在书架上点一次「通过并继续」，直到三本都跑完
    const deadline = Date.now() + 150000;
    for (;;) {
        const st = await page.evaluate(() => window.NovelImporter._hub.bookList().map((b) => ({ name: b.name, done: b.done, total: b.total, busy: !!b.busy, reviewing: b.reviewing })));
        if (st.every((b) => b.total > 1 && b.done === b.total && !b.busy && b.reviewing === null)) break;
        if (Date.now() > deadline) throw new Error(`等太久了：${JSON.stringify(st)}`);
        const btn = await page.$('#nim-shelf-list .nim-book:nth-child(1) [data-act="start"]');
        if (btn) await btn.click().catch(() => {});
        await page.waitForTimeout(200);
    }
    check('三本书都跑完了', true);
    const LAYERS = await page.evaluate(() => window.NovelImporter._hub.bookList()[0].total);
    let books = await collect(page);
    for (const mark of MARKS) check(`《${mark}》${LAYERS} 层全部完成`, books[`${mark}.txt`] && books[`${mark}.txt`].done === LAYERS && books[`${mark}.txt`].total === LAYERS);
    checkIsolated('跑完后', books);
    check('发给 AI 的每一次请求都只带一本书的内容', !problems.length, problems.slice(0, 3).join('；'));
    for (const mark of ['甲书', '乙书']) check(`《${mark}》正好请求了 ${LAYERS} 次`, seen.filter((s) => s.marks[0] === mark).length === LAYERS, String(seen.filter((s) => s.marks[0] === mark).length));
    check(`《丙书》中途停过一次，请求了 ${LAYERS + 1} 次`, seen.filter((s) => s.marks[0] === '丙书').length === LAYERS + 1, String(seen.filter((s) => s.marks[0] === '丙书').length));
    for (const mark of MARKS) {
        const b = books[`${mark}.txt`];
        const want = Array.from({ length: LAYERS }, (_, k) => `${mark}角色`).length;
        const got = (b.worldbook.match(new RegExp(`${mark}角色\\d+的设定`, 'g')) || []).length;
        check(`《${mark}》的世界书里每层的条目都在（${LAYERS} 条）`, got >= want, `只有 ${got} 条`);
    }

    // 设置：只管这本的不串，共用的同步
    check('只管这本的设置（主角原名）只在《乙书》里', books['乙书.txt'].settings.protagonistName === '乙书主角' && books['甲书.txt'].settings.protagonistName === '' && books['丙书.txt'].settings.protagonistName === '');
    check('共用的设置（模型）改一处，每本书都跟着变', MARKS.every((m) => books[`${m}.txt`].settings.apiModel === 'mock-model-2'), JSON.stringify(MARKS.map((m) => books[`${m}.txt`].settings.apiModel)));

    // 7. 刷新页面：三本书各自的结果都还在，互不覆盖
    const before = books;
    await page.evaluate(() => Promise.all([...window.NovelImporter._hub.state.instances.values()].map((i) => i.flushSave())));
    await page.waitForTimeout(600);
    await page.reload();
    await page.evaluate(() => window.NovelImporter.open());
    await page.waitForSelector('#nim-shelf');
    check('刷新后有三本书，先到书架', (await page.evaluate(() => window.NovelImporter._hub.bookList().length)) === 3);
    for (const id of await page.evaluate(() => window.NovelImporter._hub.bookList().map((b) => b.id))) {
        await page.evaluate((id) => window.NovelImporter._hub.openBook(id), id);
        await page.waitForSelector('#nim-modal');
    }
    books = await collect(page);
    for (const mark of MARKS) {
        const a = before[`${mark}.txt`];
        const b = books[`${mark}.txt`];
        check(`刷新后《${mark}》的正文、世界书、表格和刷新前一模一样`, !!b && a.floors === b.floors && a.worldbook === b.worldbook && a.tables === b.tables);
    }
    check('刷新后《乙书》自己的设置还在，别的书没被带上', books['乙书.txt'].settings.protagonistName === '乙书主角' && books['甲书.txt'].settings.protagonistName === '');

    // 8. 往酒馆里写东西的锁：一本拿着，别的拿不到
    const lock = await page.evaluate(() => {
        const api = window.NovelImporter._hub.api;
        const [a, b] = window.NovelImporter._hub.bookList().map((x) => x.id);
        const r = [api.lockTavern(a), api.lockTavern(b), api.lockTavern(a)];
        api.unlockTavern(a);
        r.push(api.lockTavern(b));
        api.unlockTavern(a);
        r.push(api.lockTavern(b));
        api.unlockTavern(b);
        return r;
    });
    check('一本书往酒馆里写东西时，别的书不能同时写', JSON.stringify(lock) === '[true,false,true,false,true]', JSON.stringify(lock));

    // 抄设置：把《乙书》的设置抄到《丙书》，《甲书》不受影响
    const ids = await page.evaluate(() => Object.fromEntries(window.NovelImporter._hub.bookList().map((b) => [b.name, b.id])));
    await page.evaluate((id) => window.NovelImporter._hub.openBook(id), ids['丙书']);
    await page.waitForSelector('#nim-modal');
    await page.evaluate((from) => {
        window.NovelImporter.switchTab('settings');
        document.getElementById('nim-set-copy-from').value = from;
        document.getElementById('nim-set-copy').click();
    }, ids['乙书']);
    await waitFor(page, () => window.NovelImporter._state.settings.protagonistName === '乙书主角');
    await shot('设置-共用和本书');
    books = await collect(page);
    check('把《乙书》的设置抄到《丙书》：《丙书》换了，《甲书》没动', books['丙书.txt'].settings.protagonistName === '乙书主角' && books['甲书.txt'].settings.protagonistName === '');
    await page.evaluate(() => Promise.all([...window.NovelImporter._hub.state.instances.values()].map((i) => i.flushSave())));
    await page.waitForTimeout(500);

    // 9. 删掉一本：只删它，另外两本不动
    await page.evaluate(() => window.NovelImporter._hub.showShelf());
    await page.waitForSelector('#nim-shelf');
    await page.click('#nim-shelf-list .nim-book:nth-child(2) [data-act="delete"]');
    await waitFor(page, () => window.NovelImporter._hub.bookList().length === 2);
    await page.reload();
    await page.evaluate(() => window.NovelImporter.open());
    await page.waitForSelector('#nim-shelf');
    list = await page.evaluate(() => window.NovelImporter._hub.bookList().map((b) => `${b.name}:${b.done}/${b.total}`));
    check('删掉《乙书》后只剩另外两本，进度都在', list.join() === `甲书:${LAYERS}/${LAYERS},丙书:${LAYERS}/${LAYERS}`, list.join());
    const keys = await page.evaluate(
        () =>
            new Promise((res) => {
                const req = indexedDB.open('NovelImporterDB', 1);
                req.onsuccess = (e) => {
                    const r = e.target.result.transaction(['task'], 'readonly').objectStore('task').getAllKeys();
                    r.onsuccess = () => res(r.result);
                };
            }),
    );
    check('数据库里每本书各存各的（book:编号 / meta:编号）', keys.filter((k) => String(k).startsWith('book:')).length === 2 && keys.filter((k) => String(k).startsWith('meta:')).length === 2, keys.join());

    // 10. 老版本存的那一份原样留着（万一要退回老版本，它还读得到）
    const legacy = await page.evaluate(
        () =>
            new Promise((res) => {
                const req = indexedDB.open('NovelImporterDB', 1);
                req.onsuccess = (e) => {
                    const r = e.target.result.transaction(['task'], 'readonly').objectStore('task').get('current');
                    r.onsuccess = () => res(r.result ? r.result.value : null);
                };
            }),
    );
    check('老版本存的那一份没有被改动', !!legacy && legacy.text === novel('甲书') && legacy.fileName === '甲书.txt' && legacy.engine === null);

    // 11. 同一本书不能在两个页面里同时打开
    await page.evaluate((id) => window.NovelImporter._hub.openBook(id), ids['甲书']);
    await page.waitForSelector('#nim-modal');
    const page2 = await context.newPage();
    page2.on('pageerror', (e) => pageErrors.push(`第二个页面：${e}`));
    await page2.goto(`${origin}/harness.html`);
    await page2.evaluate(() => window.NovelImporter.open());
    await page2.waitForSelector('#nim-shelf');
    await page2.evaluate((id) => window.NovelImporter._hub.openBook(id), ids['甲书']);
    const second = await page2.evaluate(() => ({ modal: !!document.getElementById('nim-modal'), toasts: window.__toasts.join('\n') }));
    check('《甲书》在第一个页面开着时，第二个页面打不开它，并说明原因', !second.modal && second.toasts.includes('另一个酒馆页面'), JSON.stringify(second));
    await page2.evaluate((id) => window.NovelImporter._hub.openBook(id), ids['丙书']);
    check('第二个页面可以打开没被占用的《丙书》', await page2.evaluate(() => !!document.getElementById('nim-modal') && window.NovelImporter._state.fileName === '丙书.txt'));
    await page2.close();

    // 12. 主角称呼清单：每本书各看各的，删掉的不再换，别的书不受影响
    const aliasOf = () =>
        page.evaluate(() => {
            const S = window.NovelImporter._state;
            return { on: S.engine.finalState().aliases, off: S.settings.aliasBlacklist, mine: S.settings.protagonistAliases };
        });
    await page.evaluate(() => document.getElementById('nim-alias-edit').click());
    await page.waitForSelector('#nim-al:not([hidden])');
    let sheet = await page.evaluate(() => ({
        rows: [...document.querySelectorAll('#nim-al-list .nim-al-row b')].map((b) => b.textContent),
        gen: [...document.querySelectorAll('#nim-al-gen .nim-chip')].map((b) => b.textContent),
        all: document.getElementById('nim-al').textContent,
    }));
    check('《甲书》的称呼清单里是它自己的称呼，没有别的书的', sheet.rows.join() === '甲书阿主' && !sheet.all.includes('丙书') && !sheet.all.includes('乙书'), JSON.stringify(sheet.rows));
    check('通用称谓（小少爷）没进会换的清单，单独列出来', sheet.gen.join() === '小少爷', sheet.gen.join());
    await shot('称呼清单');
    await page.click('#nim-al-list [data-al-del="甲书阿主"]');
    await page.fill('#nim-al-add', '甲书外号');
    await page.click('#nim-al [data-al="add"]');
    sheet = await page.evaluate(() => ({
        rows: [...document.querySelectorAll('#nim-al-list .nim-al-row b')].map((b) => b.textContent),
        off: [...document.querySelectorAll('#nim-al-off .nim-al-row b')].map((b) => b.textContent),
    }));
    check('点「不换这个」后它挪到不换的一栏，手动加的进了清单', sheet.rows.join() === '甲书外号' && sheet.off.join() === '甲书阿主', JSON.stringify(sheet));
    await shot('称呼清单-删了一个');
    await page.click('#nim-al [data-al="save"]');
    let al = await aliasOf();
    check('保存后《甲书》不再换删掉的称呼，手动加的生效', al.on.join() === '甲书外号' && al.off.join() === '甲书阿主' && al.mine.join() === '甲书外号', JSON.stringify(al));
    check('设置页里两个输入框跟着变了', await page.evaluate(() => document.getElementById('nim-f-aliasBlacklist').value === '甲书阿主' && document.getElementById('nim-f-protagonistAliases').value === '甲书外号'));
    const prompt = await page.evaluate(() => {
        const S = window.NovelImporter._state;
        return window.NovelImporter._core.buildUserNameSection(S.engine.settings, S.engine.finalState(), false);
    });
    check('发给 AI 的要求里写明删掉的称呼不换', prompt.includes('甲书阿主'), prompt.slice(0, 200));
    await page.waitForTimeout(600);
    await page.evaluate((id) => window.NovelImporter._hub.openBook(id), ids['丙书']);
    await waitFor(page, () => window.NovelImporter._state.fileName === '丙书.txt');
    al = await aliasOf();
    check('《丙书》的称呼不受影响', al.on.includes('丙书阿主') && !al.on.join().includes('甲书') && !al.off.length && !al.mine.length, JSON.stringify(al));
    await page.reload();
    await page.evaluate(() => window.NovelImporter.open());
    await page.waitForSelector('#nim-shelf');
    await page.evaluate((id) => window.NovelImporter._hub.openBook(id), ids['甲书']);
    await waitFor(page, () => window.NovelImporter._state && window.NovelImporter._state.fileName === '甲书.txt' && !!window.NovelImporter._state.engine);
    al = await aliasOf();
    check('刷新后《甲书》删掉的称呼还是不换', al.on.join() === '甲书外号' && al.off.join() === '甲书阿主', JSON.stringify(al));

    // 12. 导出的文件里没有密钥；选错文件当配置导入不会把设置冲掉
    // 密钥从输入框填（和用户操作一样；导出前会从界面重新收一遍设置）
    await page.evaluate(() => {
        window.NovelImporter.switchTab('settings');
        const put = (el, v) => {
            el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        put(document.getElementById('nim-f-apiKey'), 'sk-E2E-MAIN-SECRET');
        put(document.querySelector('#nim-modal [data-map-set="mapScanKey"]'), 'sk-E2E-SCAN-SECRET');
    });
    const keysIn = await page.evaluate(() => [window.NovelImporter._state.settings.apiKey, window.NovelImporter._state.settings.mapScanKey].join('|'));
    check('两个密钥填进了设置', keysIn === 'sk-E2E-MAIN-SECRET|sk-E2E-SCAN-SECRET', keysIn);
    const grab = async (sel) => {
        const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate((s) => document.querySelector(s).click(), sel)]);
        return readFile(await dl.path(), 'utf8');
    };
    const taskFile = await grab('#nim-task-export');
    const taskJson = JSON.parse(taskFile);
    check('导出的任务进度里没有接口密钥、接口地址，书的内容和这本书自己的设置都在', !taskFile.includes('sk-E2E') && !taskFile.includes('/v1') && !('apiKey' in taskJson.engine.settings) && taskJson.text.includes('甲书') && taskJson.engine.results.length === LAYERS && taskJson.settings.aliasBlacklist.join() === '甲书阿主');
    const cfgFile = await grab('#nim-cfg-export');
    check('导出的配置里没有两个接口的密钥', !cfgFile.includes('sk-E2E') && cfgFile.includes('mock-model') && !('apiKey' in JSON.parse(cfgFile)) && !('mapScanKey' in JSON.parse(cfgFile)));
    const stored = await page.evaluate(
        (id) =>
            new Promise((res) => {
                const req = indexedDB.open('NovelImporterDB', 1);
                req.onsuccess = async (e) => {
                    await window.NovelImporter._hub.state.instances.get(id).saveNow();
                    const g = e.target.result.transaction(['task'], 'readonly').objectStore('task').get('book:' + id);
                    g.onsuccess = () => res(JSON.stringify(g.result.value));
                };
            }),
        ids['甲书'],
    );
    check('存在浏览器里的这本书的进度里也没有密钥', !stored.includes('sk-E2E') && stored.includes('甲书'));
    const settingsBefore = await page.evaluate(() => JSON.stringify(window.NovelImporter._state.settings));
    await page.evaluate(() => (window.__toasts.length = 0));
    await page.setInputFiles('#nim-cfg-import', { name: '某本世界书.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ entries: { 0: { uid: 0, key: ['甲'], content: '乙' } } }), 'utf8') });
    await waitFor(page, () => window.__toasts.some((t) => t.startsWith('error:配置导入失败')));
    check('把世界书文件当配置导入：报错，设置原样不动', (await page.evaluate(() => JSON.stringify(window.NovelImporter._state.settings))) === settingsBefore);
    await page.setInputFiles('#nim-cfg-import', { name: '配置.json', mimeType: 'application/json', buffer: Buffer.from(cfgFile, 'utf8') });
    await waitFor(page, () => window.__toasts.some((t) => t.startsWith('success:配置已导入')));
    const afterCfg = await page.evaluate(() => {
        const s = window.NovelImporter._state.settings;
        return [s.apiKey, s.mapScanKey, s.aliasBlacklist.join()].join('|');
    });
    check('导入自己导出的配置：密钥留着现在的，这本书的主角设置不动', afterCfg === 'sk-E2E-MAIN-SECRET|sk-E2E-SCAN-SECRET|甲书阿主', afterCfg);

    // 13. 书架上连点两下「开始」：一本书只有一个引擎在跑，不会同一层发两次请求
    await page.evaluate(() => window.NovelImporter._hub.showShelf());
    await page.waitForSelector('#nim-shelf');
    await page.setInputFiles('#nim-shelf-file', { name: '乙书.txt', mimeType: 'text/plain', buffer: Buffer.from(novel('乙书'), 'utf8') });
    await waitFor(page, () => window.NovelImporter._state && window.NovelImporter._state.fileName === '乙书.txt' && !!window.NovelImporter._state.engine);
    // 不停下来等审阅，一口气跑完
    await page.evaluate(() => {
        const S = window.NovelImporter._state;
        S.settings.reviewMode = 'off';
        S.engine.settings.reviewMode = 'off';
        return Promise.all([...window.NovelImporter._hub.state.instances.values()].map((i) => i.saveNow()));
    });
    await page.reload();
    await page.evaluate(() => window.NovelImporter.open());
    await page.waitForSelector('#nim-shelf');
    const seenB = () => seen.filter((s) => s.marks[0] === '乙书').length;
    const beforeB = seenB();
    gate('乙书', true);
    const twice = await page.evaluate(() => {
        const card = [...document.querySelectorAll('#nim-shelf-list .nim-book')].find((c) => c.textContent.includes('乙书'));
        const btn = card && card.querySelector('[data-act="start"]');
        if (!btn) return false;
        btn.click();
        btn.click();
        return true;
    });
    check('刷新后书架上《乙书》有「开始」按钮', twice);
    await page.waitForTimeout(2000);
    check('连点两下「开始」：《乙书》同一时间只发了一个请求', seenB() - beforeB === 1, `多了 ${seenB() - beforeB} 个请求`);
    gate('乙书', false);
    await waitFor(page, (n) => window.NovelImporter._hub.bookList().some((b) => b.name === '乙书' && b.done === n && !b.running), LAYERS);
    check('《乙书》跑完，每层只请求了一次', seenB() - beforeB === LAYERS, `${LAYERS} 层，请求了 ${seenB() - beforeB} 次`);
    check('假接口每次收到的都只有一本书的内容', !problems.length, problems.slice(0, 3).join('；'));

    // 14. 「按要求改」改过的地方在详情的「改动」页看得到
    const idB = await page.evaluate(() => window.NovelImporter._hub.bookList().find((b) => b.name === '乙书').id);
    await page.evaluate((id) => window.NovelImporter._hub.openBook(id), idB);
    await waitFor(page, () => window.NovelImporter._state && window.NovelImporter._state.fileName === '乙书.txt' && !!document.getElementById('nim-modal'));
    const chg = await page.evaluate(() => {
        const S = window.NovelImporter._state;
        const r = S.engine.results[0];
        r.edits = [{ at: Date.now(), feedback: '把第一段改得紧凑一点', changes: [{ op: 'replace', n: 1, before: ['改之前的那一段'], after: ['改之后的那一段'] }, { op: 'after', n: 2, before: [], after: ['新加的一段'], near: '挨着的那一段' }] }];
        r.parsed.patches = [{ pid: 1, op: 'after', anchor: '某句', text: '这句补丁后来被改掉了，正文里没有' }];
        S.selected = 0;
        window.NovelImporter.switchTab('run');
        window.NovelImporter._renderAll();
        const pane = document.querySelector('#nim-modal [data-dpane="changes"]');
        return pane ? pane.textContent : '';
    });
    check('「改动」页列出按要求改的前后对比', chg.includes('按要求改的 2 处') && chg.includes('改之前的那一段') && chg.includes('改之后的那一段') && chg.includes('把第一段改得紧凑一点') && chg.includes('新加的一段'), chg.slice(0, 200));
    // 15. 剧情地图：「只针对没处理的」把范围填成第一个没处理的层
    const fromV = await page.evaluate(() => {
        const S = window.NovelImporter._state;
        const saved = S.engine.results[2];
        S.engine.results[2] = null; // 当作第 3 层还没处理
        window.NovelImporter.switchTab('map');
        document.getElementById('nim-map-from-todo').click();
        const v = document.getElementById('nim-map-from').value;
        document.getElementById('nim-map-from-clear').click();
        const cleared = document.getElementById('nim-map-from').value;
        S.engine.results[2] = saved;
        return `${v}|${cleared}`;
    });
    check('「只针对没处理的」填成第一个没处理的层，「清空」回到全书', fromV === '3|', fromV);
    check('AI 最初的补丁后来被改掉的会标出来', chg.includes('其中 1 处后来改掉了') && chg.includes('这句后来改掉了'), chg.slice(0, 300));

    check('整个过程页面没有报错', !pageErrors.length, pageErrors.slice(0, 3).join('\n     '));
} catch (e) {
    check('测试跑完整', false, String(e && e.stack ? e.stack : e));
    if (pageErrors.length) console.log('页面报错：\n' + pageErrors.slice(0, 5).join('\n'));
} finally {
    await browser.close();
    server.close();
}

console.log(`\n多本小说端到端测试：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
