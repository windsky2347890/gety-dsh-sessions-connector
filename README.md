# DSH Sessions — Gety 连接器

把本机 DeepSeek Harness（DSH）的会话记录索引成可搜索的 Markdown
文档，一个会话一篇。

- 数据源：`~/.dsh/sessions/<工作区投影>/<会话 id>/session*.jsonl.zstd`（正好三层；
  更深不会被扫到，改结构就是改格式 → 加 `sync_version`）
- 索引范围：**用户消息** + **助手正文**；跳过 system
  prompt、request/context、工具调用与工具结果、reasoning、重试噪声，以及 harness
  自己注入的 `user/message`：**只认 `source.kind == "user"`**，其余 kind 跳过
  （`agent-instructions` 含整份 AGENTS.md、`time-context`/`runtime-context`
  时间采样、 `plugin:dsh-workspace-brief` 工作区规则卡、`plugin`
  运行时快照、`skill-catalog`、
  `subagent-settled`、`agent-message`、`compact-checkpoint`、`user-approval`……实测
  语料 23 种 kind，其中 22 种非 user，曾占正文 33%）。**获准放行的只有显式
  `kind == "user"`**：没有 `source`、`source` 不是对象、或 `kind` 不是字符串
  （缺省、`null`、数字）的，都按用户消息保留——老日志可能根本不打标签，
  宁可多收也不误删；要更严就把这条改成白名单失效即丢弃
- 脱敏：`sk-`/`sk_`/`hf_`/`gh[pousr]_`/`github_pat_`/`AIza`/`xox*`/`AKIA`/`ASIA`/
  `Bearer`、JWT（`eyJ…`）、PEM/PGP 私钥、64+ 位十六进制替换成 `<redacted-*>`；
  正文、`cwd`、`session_id`、标题都过一遍。密钥块**有界**：只认 8 KB 以内、
  BEGIN/END **同名**的块；没写 END 的残缺块只吃到第一行非 base64 文本为止
  （无界匹配曾把两行密钥之间 4.6 万字符的正文整段替换掉）。**阈值是设计的
  一部分**：`Bearer` 后面短于 20 位、`ghp_…` 短于 20 位、`sk-…` 短于 16
  位、十六进制短于 64 位 一律不动（误伤普通文本的代价比漏一条短串更高）；40
  位十六进制是 git SHA-1 （公开标识），不脱敏。避开这些阈值的三段 JWT、PEM/PGP
  块不设长度**下限**，整块替换（上限见上：8 KB / 4096 字符一行）
- 文档链接：`metadata.url` 指向原始 `.jsonl.zstd`（`file:///C:/…`），段用
  `encodeURIComponent` 但盘符冒号保留字面值（`file:///C%3A/…` 是 Windows 解不回
  的写法）；空格与中文已实测可转义，`#`/`%` 尚未在 Gety 端验证

助手正文怎么取（这是最容易出错的一段）：

- 正文只来自 `text-chunks` 帧（`frame.type === "text-chunks"`，带 `texts` 数组或
  单个 `text`）与旧式的 `chunk.type === "text"`；同一个流里的
  `reasoning-chunks`/`tool-call-chunks` **绝不**进索引（实测 reasoning 曾占 76
  篇文档、740 万字符的正文位）
- 同回合里既有流式片段又有 `assistant/message` 时先比文本：一方完全包含另一方
  就只留长的那份；互不覆盖就**两份都留**（前言 + 最终答复、状态行 + 长报告），
  宁可重复也不丢内容
- 同回合同 `step` 的多个 `assistant/attempt` 是重试，**后者覆盖前者**；`step`
  变了（工具调用后续写）才算新的一段

会话目录里同时留着多个版本（升级留下的 `session.v3` + `session.v4`）时，按版本号
从高到低试：最新的能读就用它，读不出/撕裂就**回退到次新可读版本**，一篇会话不会
因为最新文件坏了而消失；只有一个版本真正落成文档后，同目录**所有**旧版本的文档才会
被删（包括磁盘上已经消失的那些，否则会留下永远不会被清理的孤儿文档）。
若一次同步要删的文档超过已索引的 20%（且已索引 ≥50 篇），整轮报错、不动索引 ——
那是磁盘没挂上或权限变了的信号，不是会话真的没了。

## 格式契约与兼容性（重要）

连接器按 DSH 会话日志的**行格式版本号**工作，实测支持：

| header `version` | 助手消息事件                                                                                  | 状态      |
| ---------------- | --------------------------------------------------------------------------------------------- | --------- |
| `0`              | `assistant/message`（`data.message.content` 里的 `text` 段）                                  | ✅ 已支持 |
| `3`              | `assistant/message`                                                                           | ✅ 已支持 |
| `4`              | `assistant/attempt` 的流式帧：`{type:"text-chunks",texts:[…]}` 与旧的 `chunk.type === "text"` | ✅ 已支持 |

流式片段与成品消息的合并规则见上面「助手正文怎么取」：包含关系只留长的，
互不覆盖两份都留。

**不能做到「自动永远兼容」，原因**：DSH 的会话日志是内部格式，版本号只对 DSH
自己有意义；事件类型和字段不承诺稳定（v3→v4 就把 `assistant/message` 换成了
`assistant/attempt` 的流式帧）。连接器能锚定的只有①第一个 `session` 事件
`{"type":"session","version":N}` ②事件 `type` 名。任何一项变化都无法靠猜测推断。

因此行为是**失败要响**，不是静默漏索引：

- 遇到不在 `{0,3,4}` 里的版本 → **整轮同步抛错**（`UnsupportedFormatError`），
  Gety 显示
  `retrying`，**不删除任何已有文档**（不是跳过这一个文件继续跑）。已发出
  的批会留下（增量续跑的自然结果），但不会出现「新格式被静默当空文件索引」；
- 单个文件读不出、解压失败、尾部撕裂、没有 `{"type":"session"}` 事件 → 只跳过
  这一个文件并打日志，整轮继续（这类是文件问题，不是格式变更）；
- 目录读不到 → 抛错，不动索引；
- 目录为空但之前索引过 → 抛错（防止 DSH 改路径时把索引清空）。

**升级时该做什么**：DSH
大版本更新后，先跑一次手动同步（`gety connector poll <id>`），若状态变
`retrying`，看日志里
`unsupported DSH session format in <文件> (type=… version=…)`，把新的事件类型加进
`src/main.ts` 的 `parseSession`（用户消息通常仍是 `user/message` 的
`content[].text`，助手正文看该版本用 `assistant/message` 还是
`assistant/attempt` 或新名字），`sync_version` 加 1 后重建。

## 构建与测试

```sh
npm i                 # fzstd 会被打进产物，esbuild 仅开发用
deno task verify      # manifest↔package.json 一致性 + 类型检查 + 测试 + 打包
deno task test        # 只跑单元测试
deno task build       # 只重建 dist/main.js 并写出 release/
```

`dist/main.js` 是唯一运行时文件（约 34 KB），`@gety-ai/connector-sdk` 由 Gety
注入，`fzstd` 已内联（Deno 的 `DecompressionStream` 不支持 zstd，实测报
`not a valid enum value`）。`vendor/gety-sdk/` 是官方 SDK
的只读副本，只为本地类型检查与测试，不要改。

覆盖：v0/v3/v4 解析、流式 `text-chunks`、流式与成品消息去重、reasoning
丢弃、注入上下文剥离、截断行容忍、未知版本报错、脱敏、超长文档截断。

## 发布

`deno task package`（即 `node tools/package.mjs [--tag v0.1.1]`）产出：

- `release/manifest.json` —— 与仓库根 `manifest.json` **逐字节一致**
- `release/<id>-<version>.zip` ——
  根目录即连接器目录（manifest、入口、图标、CHANGELOG、LICENSE、README），deflate
  压缩

GitHub Release：新建 Release，tag 用版本号（`0.1.1` 或
`v0.1.1`），把这两个文件当资产上传；Gety 安装时只下载 `manifest.json`
预览权限，确认后再下代码包并校验两者一致。

已发布：

- npm：`gety-dsh-sessions-connector`
- GitHub：<https://github.com/windsky2347890/gety-dsh-sessions-connector>

`package.json` 由 `node tools/sync-manifest.mjs` 从 `manifest.json` 生成（`gety`
字段是完整 manifest，`gety.version === version`），`deno task verify`
会先校验两者一致；改完 manifest 跑一次 sync 再 `npm publish`。

许可：MIT（见 `LICENSE`），若要与官方连接器一致可换成 Apache-2.0。

## 安装与验证

从已发布的渠道安装（普通用户）：

```sh
gety connector install --npm gety-dsh-sessions-connector --yes
gety connector install --github windsky2347890/gety-dsh-sessions-connector --yes
```

也可以在 Gety 图形界面：**设置 → 连接器 → 安装连接器 → 从远程 安装**，选 GitHub
或 npm 标签页填入上面的地址。GitHub Release 渠道升级时要
`gety connector remove <id>` 再装新 Release；npm 渠道可以
`gety connector outdated` / `gety connector update`。

从本地文件夹安装（开发用，改代码后 poll 即时生效）：

```sh
gety connector install "D:\Tools\Gety-connectors\dsh-sessions" --yes
gety connector poll <connector_id>
gety connector show <connector_id> --json      # 看 searchable_doc_count / status
```

本地不经过 Gety 跑一遍提取逻辑（项目内 `deno.json` 已把 SDK 指到 `vendor/`）：

```sh
D:\Tools\Gety\deno.exe run --allow-read --allow-env dev/harness.mjs
```

## 规范符合性（对照官方《构建连接器》）

| 官方要求                        | 本连接器                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 连接 `id` 加前缀                | `qmasleepy-dsh-sessions`，已发布不改                                                                                |
| 只声明所需权限、沙箱运行        | 仅 `read: ~/.dsh/sessions`，无 net/env/run，`min_gety_app_version: 0.7.0`                                           |
| 10 分钟内要有进度               | 每批产出 + 每检查 200 个会话目录一行 `console.info`                                                                 |
| 按需退出                        | 每个会话目录前检查 `this.signal`                                                                                    |
| state 与删除同批                | 每批都带 `state`；删除项放进第一批，避免「state 已忘、`del` 未到」留下孤儿                                          |
| 更新可安全重放                  | 稳定 doc id + `upsert`；文件消失时 `del`                                                                            |
| state+config ≤ 16 MiB           | state 只有 `format` + 文件路径指纹（约 1.03 MB / 4 400 文件）；每批都是完整快照，中断不会丢键；跳过的文件保留旧指纹 |
| 单篇文档 < 16 MiB、正文 ≤ 10 MB | 正文截到 60 万字符，一批约 4 MiB                                                                                    |
| 不运行时从 URL/npm 导入         | `fzstd` 已内联进 `dist/main.js`                                                                                     |
| `doc_link` 稳定                 | 指向原始 `session*.jsonl.zstd`（用户自己的文件）                                                                    |
| 发布资产                        | `release/manifest.json` 与包内逐字节一致；zip 根即连接器目录，约 20 KB；同源码重复打包哈希相同（固定 DOS 时间戳）   |
| 变更管理                        | 新文档结构时 `sync_version` 加 1；权限变化需发新版本                                                                |

## 已知限制

- **首轮全量很慢**：本机约 4 400 个会话（磁盘上日志文件略多，同一会话保留多版本
  时按版本号取最新可读的）/ 2.45 GiB 压缩日志，纯 JS 解压 + 解析约 **8–11
  分钟**（实测 502 s、514 s、558 s、590 s、632 s、655 s；峰值内存
  `Deno.memoryUsage` 约 510–620 MB，进程 PeakWS 约 790 MB）。之后按 `mtime+size`
  增量，只处理变过的文件（静态 300 会话子集第二轮 0 次更新）。
- **正文只到用户/助手文字**：reasoning、工具调用与结果、system prompt
  不进索引；最近一次全量（4 402 篇）实测：正文全空（既无 `## User` 也无 `## DSH`
  块）的会话 16 篇，无 `## User` 62 篇，无 `## DSH` 180 篇，统计算法
  不同会有差异 —— 这是取舍，不是丢数据。这类文档仍会被索引（只剩
  标题与元数据，仍可被标题搜到），不是 bug。
- **标题也过注入清理**：DSH 的自动标题是截到约 40 字的第一行，偶尔正好截在
  注入消息上（只剩开标签、没有闭标签，块正则匹配不到）；这类标题整条丢弃，
  标题先回退首个用户行，仍为空再回退会话 id，不让 `<system-reminder>` 片段
  进正文首行（曾出现 7 篇）。
- 按字节切批：单篇正文截到 60 万字符，一批约 4 MiB 就发（远低于 16 MiB
  帧预算）；每检查 200 个会话目录（不论更新、未变还是跳过）打一行
  `console.info`，满足 Gety「10 分钟无进展即判挂」的心跳要求。
- 每篇文档正文上限 10 MB（Gety 侧截断）。
- 不做会话内语义切分：一篇会话就是一个文档，长会话命中时定位靠 Gety 的匹配跳转。
- 改了 `STATE_FORMAT` 后指纹会被丢弃，于是所有文件都被当作新文件重抽一遍；文档
  id 由路径推导，仍在磁盘上的会以同一个 id 覆盖，**只有文件已经消失的那些旧文档
  会留到下一次 rebuild** ——升级格式时请顺手跑一次 rebuild。
- 批量删除守卫只在已索引 ≥50 篇时生效：索引还小的时候，磁盘整体没挂上会直接
  删空（重跑 rebuild 即可恢复）。
- 文档 id 由相对路径把 `/` 换成 `~` 得到；路径里本来就有 `~` 的两个会话理论上
  可能撞 id（实测语料 0 例）。
- v0 日志里 `assistant/chunk` 的 `text-delta` 碎片（实测 245 个 v0 中 170 个含，
  多数只有几到几十字符）不进索引；这些轮次都有 `assistant/message` 兜底，缺的是
  碎片、不是整段。
- 单文件没有大小上限（整文件读入再解压）：实测最大 20.3 MiB，更大日志理论上会
  推高内存，未验证。
- 会话如果放在 UNC 网络共享上，`metadata.url` 会生成 `file://server/share/...`；
  Gety 按《连接器参考》会拒绝打开带主机名的 `file:` 链接（本地卷上的
  `file:///C:/...` 正常）。这类文档仍可被搜索，真实路径还能在 `metadata.cwd`
  里看到；当前语料都在本地卷，未触发。
