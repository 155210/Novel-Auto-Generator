/**
 * 酒馆服务端插件：小说导入改写的「导出文件夹」
 *
 * 浏览器（尤其是柏宝阁这类内嵌网页、手机浏览器）不能直接往指定文件夹写文件，
 * 酒馆在本机（比如 Termux）跑的时候，由酒馆后台代写：主文件夹/小说名/文件名。
 *
 * 安装：把这个文件放到 SillyTavern/plugins/novel-export/index.mjs，
 *       config.yaml 里 enableServerPlugins: true，重启酒馆。
 * 只写 .json / .jsonl / .txt / .epub，文件夹名和文件名里的路径符号会被换掉，不会写到小说文件夹外面。
 * 主文件夹是网页那边填的，所以这里再把一道关：不能选在酒馆自己的目录里、系统目录里，
 * 路径里也不能有点开头的隐藏文件夹（~/.ssh、~/.config 这类）。不然任何能登录酒馆的页面脚本
 * 都能借这个插件改写酒馆的数据文件（settings.json、别的用户的聊天和角色卡）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 2：能写 .epub（二进制，网页那边用 base64 传过来）
// 3：二进制可以分块传（几百 MB 的带图 EPUB 一次传不过来：浏览器的字符串和酒馆的请求体都有上限）
// 4：二进制可以直接传原始字节（/save-raw），不转 base64、不包 JSON，手机上快得多
const VERSION = 4;
const ALLOWED_EXT = new Set(['.json', '.jsonl', '.txt', '.epub']);
/** 二进制文件只认这些扩展名，文本文件照旧按 utf8 写 */
const BINARY_EXT = new Set(['.epub']);

function defaultRoot() {
    const sd = '/storage/emulated/0';
    try {
        fs.accessSync(sd, fs.constants.W_OK);
        return path.join(sd, 'Download', '小说导出');
    } catch (e) {
        return path.join(os.homedir(), '小说导出');
    }
}

/** 路径里已经存在的那一段换成真实路径（解开软链接），还不存在的部分原样接在后面 */
function realish(p) {
    let cur = path.resolve(p);
    const rest = [];
    for (;;) {
        try {
            return path.join(fs.realpathSync(cur), ...rest);
        } catch (e) {
            const up = path.dirname(cur);
            if (up === cur) return path.join(cur, ...rest);
            rest.unshift(path.basename(cur));
            cur = up;
        }
    }
}

const sameOrInside = (p, base) => {
    const a = process.platform === 'win32' ? p.toLowerCase() : p;
    const b = process.platform === 'win32' ? base.toLowerCase() : base;
    return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
};

/** 不让写的地方：酒馆自己的目录（程序和所有用户的数据）、系统目录 */
function forbiddenBases() {
    const list = [process.cwd()];
    // 数据目录可以配到别处：酒馆启动后记在 globalThis.DATA_ROOT
    if (typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT) list.push(globalThis.DATA_ROOT);
    if (process.platform === 'win32') {
        for (const k of ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) if (process.env[k]) list.push(process.env[k]);
    } else {
        list.push('/etc', '/bin', '/sbin', '/usr', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/system', '/vendor');
        // Termux 的程序目录（/data/data/com.termux/files/usr）
        if (process.env.PREFIX) list.push(process.env.PREFIX);
    }
    return list.map((p) => realish(p));
}

/** 主文件夹：支持 ~ 开头；只认绝对路径；不能在酒馆目录、系统目录、隐藏文件夹里 */
function resolveRoot(root) {
    let r = String(root || '').trim();
    if (!r) throw new Error('主文件夹没填');
    if (r === '~' || r.startsWith('~/')) r = path.join(os.homedir(), r.slice(1));
    if (!path.isAbsolute(r)) throw new Error(`主文件夹要写完整路径（以 / 或 ~/ 开头）：${r}`);
    const abs = path.resolve(r);
    const real = realish(abs);
    for (const p of [abs, real]) {
        // 家目录本身可以在隐藏路径下面（Termux 的家就在 /data/data/com.termux/files/home），只看家目录以下的部分
        const home = [os.homedir(), realish(os.homedir())].find((h) => sameOrInside(p, h));
        const tail = home ? p.slice(home.length) : p;
        if (tail.split(/[\\/]+/).some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..')) throw new Error(`主文件夹不能放在点开头的隐藏文件夹里：${r}`);
    }
    if (real === path.parse(real).root) throw new Error('主文件夹不能是磁盘根目录，请选一个专门放导出文件的文件夹');
    for (const base of forbiddenBases()) {
        if (sameOrInside(real, base)) throw new Error(`主文件夹不能放在酒馆自己的目录或系统目录里：${r}（请选别的地方，比如 ~/小说导出）`);
    }
    return real;
}

/** 一段名字：去掉路径符号和系统不让用的字符，不能是 . 或 .. */
function safePart(s, fallback) {
    const v = String(s || '')
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .replace(/^[. ]+|[. ]+$/g, '')
        .trim()
        .slice(0, 150);
    return v || fallback;
}

function checkWritable(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.nim-probe-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
}

export async function init(router) {
    router.get('/ping', (req, res) => {
        res.json({ ok: true, version: VERSION, defaultRoot: defaultRoot() });
    });

    router.post('/check', (req, res) => {
        try {
            const root = resolveRoot(req.body && req.body.root);
            checkWritable(root);
            res.json({ ok: true, root });
        } catch (e) {
            res.status(400).json({ ok: false, error: hint(e) });
        }
    });

    /**
     * 原始字节直接写（第 4 版起）：参数放在网址上，请求体就是这一块文件本身（Content-Type: application/octet-stream），
     * 边收边写进临时文件，不经过 JSON 和 base64。分块规则和 /save 的 chunk 一样。
     */
    router.post('/save-raw', (req, res) => {
        const fail = (e) => {
            if (!res.headersSent) res.status(400).json({ ok: false, error: hint(e) });
        };
        try {
            const q = req.query || {};
            const root = resolveRoot(q.root);
            const name = safePart(q.name, 'export.epub');
            if (!BINARY_EXT.has(path.extname(name).toLowerCase())) throw new Error(`只有 .epub 能这样传：${name}`);
            const dir = path.join(root, safePart(q.folder, '小说'));
            const file = path.join(dir, name);
            if (path.dirname(file) !== dir || !dir.startsWith(root + path.sep)) throw new Error('路径不对');
            fs.mkdirSync(dir, { recursive: true });
            const { part, offset } = partFor(dir, name, q.id, q.offset);
            const ws = fs.createWriteStream(part, { flags: offset === 0 ? 'w' : 'a' });
            let n = 0;
            req.on('data', (c) => (n += c.length));
            req.on('error', (e) => {
                ws.destroy();
                fail(e);
            });
            ws.on('error', fail);
            ws.on('finish', () => {
                try {
                    const got = offset + n;
                    if (q.final !== '1') return res.json({ ok: true, received: got });
                    res.json(finishPart(part, file, got, Number(q.size)));
                } catch (e) {
                    fail(e);
                }
            });
            req.pipe(ws);
        } catch (e) {
            req.resume(); // 请求体丢掉，不然连接一直挂着
            fail(e);
        }
    });

    router.post('/save', (req, res) => {
        try {
            const b = req.body || {};
            const root = resolveRoot(b.root);
            const name = safePart(b.name, 'export.txt');
            const ext = path.extname(name).toLowerCase();
            if (!ALLOWED_EXT.has(ext)) throw new Error(`只能存 .json / .jsonl / .txt / .epub：${name}`);
            if (typeof b.content !== 'string') throw new Error('没有内容');
            const isBinary = b.encoding === 'base64';
            if (BINARY_EXT.has(ext) && !isBinary) throw new Error(`${ext} 要用 base64 传`);
            if (isBinary && !BINARY_EXT.has(ext)) throw new Error(`只有 .epub 能用 base64 传：${name}`);
            const dir = path.join(root, safePart(b.folder, '小说'));
            const file = path.join(dir, name);
            if (path.dirname(file) !== dir || !dir.startsWith(root + path.sep)) throw new Error('路径不对');
            fs.mkdirSync(dir, { recursive: true });
            if (isBinary && b.chunk) return res.json(saveChunk(dir, file, name, b.chunk, Buffer.from(b.content, 'base64')));
            if (isBinary) {
                const buf = Buffer.from(b.content, 'base64');
                if (!buf.length) throw new Error('收到的内容是空的（文件太大的话请更新导出脚本，改用分块传）');
                fs.writeFileSync(file, buf);
                return res.json({ ok: true, path: file, size: buf.length });
            }
            fs.writeFileSync(file, b.content, 'utf8');
            res.json({ ok: true, path: file });
        } catch (e) {
            res.status(400).json({ ok: false, error: hint(e) });
        }
    });
}

/** 分块的临时文件：校验编号和位置，位置不是 0 时临时文件必须正好已经有 offset 个字节 */
function partFor(dir, name, idRaw, offsetRaw) {
    const id = String(idRaw || '');
    if (!/^[a-z0-9]{6,40}$/i.test(id)) throw new Error('分块编号不对');
    const offset = Number(offsetRaw);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('分块位置不对');
    const part = path.join(dir, `.${name}.${id}.part`);
    if (path.dirname(part) !== dir) throw new Error('路径不对');
    if (offset > 0) {
        let have = -1;
        try {
            have = fs.statSync(part).size;
        } catch (e) {
            /* 临时文件没了 */
        }
        if (have !== offset) throw new Error(`分块接不上（已收到 ${have < 0 ? 0 : have} 字节，这块从 ${offset} 开始），请重新导出`);
    }
    return { part, offset };
}

/**
 * 分块写：先写进同一文件夹里的隐藏临时文件（.文件名.编号.part），一块块按顺序接上，
 * 最后一块到了、总大小对上了才改成正式文件名。中途断了不会留下半个 EPUB 冒充完整的。
 * chunk：{ id, offset（这块从第几个字节开始）, final（是不是最后一块）, size（最后一块带上总大小） }
 */
function saveChunk(dir, file, name, chunk, buf) {
    const { part, offset } = partFor(dir, name, chunk.id, chunk.offset);
    if (offset === 0) fs.writeFileSync(part, buf);
    else fs.appendFileSync(part, buf);
    const got = offset + buf.length;
    if (!chunk.final) return { ok: true, received: got };
    return finishPart(part, file, got, Number(chunk.size));
}

/** 最后一块到了：总大小对上才改成正式文件名，对不上删掉临时文件 */
function finishPart(part, file, got, want) {
    if (!got || (Number.isSafeInteger(want) && want !== got)) {
        try {
            fs.unlinkSync(part);
        } catch (e) {
            /* 删不掉也不影响 */
        }
        throw new Error(`大小对不上（应该 ${want} 字节，收到 ${got} 字节），请重新导出`);
    }
    fs.renameSync(part, file);
    return { ok: true, path: file, size: got };
}

/** Termux 没授权存储时给个能照着做的提示 */
function hint(e) {
    const msg = e && e.message ? e.message : String(e);
    if (e && (e.code === 'EACCES' || e.code === 'EPERM') && /storage|sdcard/.test(msg)) return `${msg}（Termux 里先运行 termux-setup-storage 并允许存储权限，再重启酒馆）`;
    return msg;
}

export async function exit() {}

export const info = { id: 'novel-export', name: '小说导入改写-导出文件夹', description: '把小说导入改写的导出文件写进 主文件夹/小说名/' };
