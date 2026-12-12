# novel-export：小说导入改写的导出文件夹（酒馆服务端插件）

柏宝阁这类内嵌网页、手机浏览器不能往指定文件夹写文件。酒馆在本机（Termux）跑的时候，装上这个插件，
「小说导入改写」的导出（任务进度、聊天记录、世界书、角色卡、TXT 等）就由酒馆后台写进 `主文件夹/小说名/`，
第一次导出某本小说时自动新建文件夹，换小说自动换文件夹。

酒馆助手脚本「聊天记录导出」v6.0.98 起，文本导出页勾上「存进小说续写的导出文件夹」后，导出的 TXT / EPUB 也写进
`主文件夹/小说名/`（小说名按当前角色卡对上的那本小说）。EPUB 要第 2 版插件，几百 MB 的带图 EPUB 要第 3 版（分块传），第 4 版直接传原始字节、快得多；插件版本不够时会提示更新、照旧下载。

## 安装（Termux）

```bash
# 1. 让 Termux 能写手机存储（只要做一次，弹窗点允许）
termux-setup-storage

# 2. 放插件（酒馆目录不是 ~/SillyTavern 的话换成你的）
cd ~/SillyTavern
mkdir -p plugins/novel-export
curl -L -o plugins/novel-export/index.mjs https://raw.githubusercontent.com/155210/Novel-Auto-Generator/main/serverPlugin/novel-export/index.mjs

# 3. 打开服务端插件开关
sed -i 's/^enableServerPlugins: false/enableServerPlugins: true/' config.yaml
grep enableServerPlugins: config.yaml   # 应该显示 true
```

然后重启酒馆，刷新页面。设置 →「导入导出配置」→ 导出文件夹那里会出现输入框，填主文件夹
（比如 `/storage/emulated/0/Download/小说导出`），点「保存」，提示能写就好了。

## 说明

- 只写 `.json`、`.jsonl`、`.txt`、`.epub`（第 2 版起，给「聊天记录导出」脚本的 EPUB 用）；文件夹名、文件名里的 `/`、`..` 等会被换掉，不会写到小说文件夹外面。
- 主文件夹要写完整路径（`/` 或 `~/` 开头）。
- 主文件夹不能选在酒馆自己的目录里（程序和数据）、系统目录里、磁盘根目录，路径里也不能有点开头的隐藏文件夹（`~/.config` 这类）。主文件夹是网页那边填的，这样限制是为了不让别的页面脚本借这个插件改写酒馆的数据文件。更新插件后要把新的 `index.mjs` 重新拷到 `SillyTavern/plugins/novel-export/` 并重启酒馆。
- 没装插件或写失败时，导出照旧走浏览器下载。
