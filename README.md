# multigit

精确到文件级的 git，给几个 AI Agent 在同一个项目里并行干活时用。个人项目，在 Windows 上和 Claude Code、Codex 一起用。

需要 Node 22 以上和 git，没有别的依赖。

## 和直接用 git 比

存储、历史和三方合并用的都是 git：仓库是项目里 `.multigit/` 下的一个普通裸 git 仓库，项目原来的 git 仓库不受影响。multigit 改的是几个 Agent 同时在一个项目里干活时的组织方式，管的是 git 不管、Agent 又容易做错的那部分。

**隔离的成本。** 几个 Agent 同时干活，各自得有一份自己的文件，不然就互相覆盖。用 git 只有两条路：大家开在同一个工作区里，没有隔离，同一个文件谁后写谁赢；或者每人一个 worktree 加一个分支，每份都是整个仓库，项目里有几万个日志和归档时根本开不动。multigit 只给每个 session 铺要改的那些源码文件（`work/<名字>/`，普通文件，编译、测试照常指向它）。笔记、脚本、证据全项目只有一份，大家直接改，提交时写明文件名。

**汇总的单位。** git 的提交是整仓快照，几个 Agent 各在一个分支上，最后要几条分支合成一条，整仓对齐，冲突集中在最后爆发。multigit 的提交只针对文件：改不同文件的 session 之间完全不需要合并；改同一个文件时，提交那一刻自动对这一个文件做三方合并，合不了才留冲突标记。不会出现三个 session 各出一个完整版本、最后再拼成第四个的局面。

**谁来合、怎么挑。** git 的合并是分支对分支，要挑就得 cherry-pick 整个提交，或者手工一块块挑。multigit 可以有一个主 session：其他 session 的提交排着等它，它能整份合、只拿一个文件里的某几块，也能放弃；被放弃的 session 下次 `status` 会知道，改动还留在它自己的目录里。没有主 session 时谁提交谁合。用 git 做同样的分工，主 session 得自己管一堆分支，自己记哪些合过、哪些不要。

**让 Agent 少犯错、少花上下文。** 这部分 git 完全不管，却是几个 Agent 一起干活时最费事的：

- 身份：Claude Code 的主会话和子代理共用一个 MCP 进程，git 分不清是谁在提交。multigit 里不写名字的调用都算主会话的，子代理建自己的副本不会把它换走，子代理每次调用写上自己的名字。
- 输出：`git status`、`git log` 是写给人看的，几十个分支时 Agent 读一次就是几万字。multigit 的返回压到几行，按「下一步该做什么」来写。
- 误操作：Agent 用 git 时常见 `git add -A` 把草稿和缓存一起提交、checkout 冲掉别人的成果、在错误的目录里改。multigit 里不写文件的 commit 不带以点开头的新文件（测评脚本留下的 `.last_green` 这类备份），缓存默认不进版本，目录丢了先拦住提交，restore 不碰新文件。
- 留版本：想留住测过的那一版，git 要开分支或打 tag；multigit 用 `save` 存档，不排队、不进主线。

**它不做的。** 不替代 git 的长期历史和对外协作，主线就是一个普通的 git 分支，要交付、备份就用 git。不判断合并后效果好不好，也不分配任务。它只在一台机器上、几个 Agent 共用一个项目目录时有意义；几个人在不同机器上协作，还是 git 加分支更合适。

git 解决的是很多人在不同时间、不同机器上改同一个仓库。multigit 解决的是几个 Agent 在同一台机器、同一个目录、同一时间改同一批小文件，用起来像 git，又不会因为 git 的那些操作互相踩到。这些做法从哪些真实情况里来，见 [docs/design.md](docs/design.md) 第 6 节。

## 安装

在 multigit 目录里运行一次 `npm link`，之后任何目录下都能用 `mg` 命令。不想这样，就用 `node 路径\multigit\bin\mg.mjs` 代替下文的 `mg`。

## 在项目里启用

**1. 建仓库。** 在项目根目录运行。下面的例子把 `op/` 下的源码设成每个 session 各一份，把 `notes/` 和 `AGENTS.md` 设成共用文件：

```powershell
mg init --prefix op --include "src/**,include/**,CMakeLists.txt" --workdir work --shared "notes/**,AGENTS.md"
```

它把匹配规则的现有文件导入成主线的第一个版本。规则之外的文件不进版本。不写任何选项时，整个项目都算源码。各个选项的意思用 `mg help init` 看。

**2. 接到 Agent。**

```powershell
mg setup --claude --codex
```

- 往 `AGENTS.md` 里写一段使用说明（夹在两行标记之间，再运行一次会整段换成新的）。
- 让项目原来的 git 忽略 `.multigit/` 和工作副本目录（写在 `.git/info/exclude`）。
- `--claude`：在项目里写 `.mcp.json`，Claude Code 打开这个项目时会起 multigit 的 MCP 服务。
- `--codex`：把 MCP 服务加进 `~/.codex/config.toml`，对所有项目生效。没有 `.multigit` 的项目里它会告诉 Agent 忽略这些工具。

其他客户端照这个格式手工配：命令是 `node`，参数是 `mcp.mjs` 的绝对路径（Windows 上不要用 `mg` 当命令，它是个 `.cmd`，不少客户端起不来）。MCP 服务靠自己的当前目录找项目，客户端不是在项目目录里起它时，设环境变量 `MG_ROOT` 指向项目根目录。客户端只用 MCP 的 roots 告诉服务打开了哪个目录时（比如 Antigravity），它也能找到。

**3. 有主 session 时**，让它第一次调用 `status` 时写 `role: "main"`。

## Agent 怎么用

MCP 里七个工具，名字和 git 一样：

| 工具 | 作用 |
| --- | --- |
| `status` | 我的源码目录在哪；我改了什么；主线上有什么新东西。主 session 还能看到各 session 排着的提交 |
| `commit` | 提交。不写 `files` 时提交全部改动，新文件也算，只有以点开头的新文件要写明。写 `save` 时改为存档 |
| `sync` | 把主线的新版本合进我的目录，没提交的改动保留。写 `from` 时拿某个 session 还没合进主线的改动；再写 `hunks` 时只拿其中几块 |
| `merge` | 主 session 用：把排着的提交合进主线；写 `drop` 时放弃它们 |
| `log` | 某个文件或整条主线的提交记录；写 `v12` 这样的版本号时看那个版本的完整说明 |
| `diff` | 看改动。版本可以写 `base`、`mine`、`main`、`v12`、某个 session 的名字、`s3#4`、存档名。只写 `to` 为某个 session 时，看它自己改了什么，每块编号 |
| `restore` | 恢复文件，版本写法同 `diff` |

平时只要写 `commit` 的 `message`，别的参数在用到时回复会说。

**Claude Code 的主会话和它的子代理共用一个 MCP 服务**，调用里也分不出是谁。不写 `workspace` 的调用都算这个服务第一个用上的工作副本（主会话开工先调 `status`，就是它的），子代理建自己的副本不会把它换走。派子代理时把它的工作副本名写进任务说明，让它每次调用都写 `workspace`。几个副本共用服务时只有 `restore` 必须写名字，免得忘了写名字的子代理冲掉主会话没提交的改动。Codex 每个 session 有自己的服务进程，什么都不用写。

主 session 常用的流程：

1. `status` 看哪些 session 有排着的提交（每个 session 一行，新的在前）。
2. `diff(file, to="s3")` 看 s3 对这个文件改了什么（相对它当初拿到的版本），每块编了号。
3. 全要：直接 `merge(from="s3")`；或者 `sync(from="s3")` 先拿到自己目录里，编译、测好再 `commit`，这样也算合过了。几个 session 的成果可以先在一个验证用的工作副本里拼起来测，主 session 合它的时候，被拼进去的那几个也一起算合过。
4. 只要其中几块：`sync(from="s3", files=["kernel.h"], hunks=[1, 3])`，测好再 `commit`。只拿了一部分时 s3 的提交还排着，剩下的以后还能拿。
5. 不要的用 `merge(from="s3", drop=true)` 放弃，提交它的 session 下次 `status` 会知道，改动仍在它自己的目录里。

拿别人的改动（整份或挑块）都以对方当初拿到的版本为起点做三方合并，只带对方自己改的部分，主线后来的改动不会被它的旧内容冲掉。

排着的提交没有主线版本号，提交时会返回 `s3#4` 这样的编号（s3 的第 4 次提交），`diff`、`restore` 里都能用。

**存档**给「测过的那一版先留着，再去试更激进的改法」用：`commit(save="green")` 把源码目录里现在的全部文件存一份快照，只给自己用，不排队、不进主线；试坏了 `restore(version="green")` 整个回去，`diff` 的版本也能写 `green`。同一个名字可以反复存，用的是最近那份；别人的存档写 `s3/green`。不要为了留版本把研究稿提交给主 session，也不要在目录里放 `.last_green` 这类副本。

## 命令行

人和编排脚本用 `mg`，和 MCP 是同一套命令，另外有几个管理用的：

```text
mg status | commit | merge | sync | log | diff | restore   同 MCP
mg list              每个工作副本一行：目录、有没有没提交的改动、排着的提交、最近一次提交
mg pending           全部排着的提交，不截断
mg drop 名字…        删掉工作副本（状态、待合并里的提交、归它管的文件）；默认只删删了不丢东西的，
                     目录里不归它管的文件（编译产物等）留着，加 --force 才整个删
mg drop --idle       删掉所有闲着的子 session 副本
mg share 规则…       加共用文件规则
mg ignore 规则…      加不进版本的文件规则（__pycache__、*.pyc、node_modules 本来就不进）
mg gc                把仓库打包，用久了能小很多（提交多了也会在后台自动整理）
mg setup             见上文
mg mcp               在标准输入输出上运行 MCP 服务
```

全局选项：`-C 目录` 在那个目录找仓库；`--ws 名字` 指定工作副本（默认是当前目录所在的那个，或者环境变量 `MG_WORKSPACE`）；`--json` 输出 JSON，编排脚本不用再去读 `.multigit` 里的文件。`mg help 命令` 看每个命令的详细说明。

## 文件放在哪

```text
项目根/
  .multigit/
    repo.git/        主线和各 session 排着的提交，一个普通的裸 git 仓库
    config.json      规则：单元、共用文件、忽略的文件
    ws/<名字>.json   每个工作副本的状态
  work/
    main/            主 session 的源码目录
    s1/              子 session 的源码目录
  notes/             共用文件，只有一份
```

主线是 `repo.git` 里的 `main` 分支，可以用任何 git 工具看：

```powershell
git --git-dir .multigit/repo.git log --stat main
```

设计和取舍见 [docs/design.md](docs/design.md)。

## 限制

- 有主 session 时，子 session 删除文件不会排队，要由主 session 自己删。
- 排着的提交按「每个 session 对每个文件的最新版本」算。同一个 session 对同一个文件连提交几次，主 session 看到的是最后那一次。
- 二进制文件不做合并，也不能挑块，冲突时只能二选一。
- 块是按行分的（相隔不超过两行的改动算一块），不认函数这类代码结构。
- 一个工作副本同一时间只给一个 session 用。两个还活着的进程用同一个时，`status` 会提醒。
- 文件名里不能有制表符和换行。

## 测试

```powershell
npm test
```

大约两分钟。除了手写场景，还有三个参与者随机操作并每一步核对结果的随机测试（种子固定，环境变量 `MG_FUZZ_SEEDS` 调数量）、几个进程同时提交和合并的并发测试、真的起进程走命令行和 MCP 协议的测试，以及从真实项目里出过的问题还原的场景（`test/realworld.test.mjs`）。

## 许可

MIT
