# 发布与更新备忘（DSH Sessions 连接器）

> 这份文件不进 npm tarball、也不进 GitHub Release 的 zip（发布时只用
> `manifest.json` 的 entry/icon 和 README/CHANGELOG/LICENSE）。它只留在仓库里，
> 给以后的自己照做。

## 现状（2026-12-15）

- 连接器 id：`qmasleepy-dsh-sessions`（manifest `id`，发布后不改）
- 版本：`0.1.1`（文档更新：README 增加 npm / GitHub
  安装命令），`sync_version: 10`
- GitHub 仓库：<https://github.com/windsky2347890/gety-dsh-sessions-connector>
- GitHub Release：`v0.1.1`（上一版 `v0.1.0` 也在），资产 `manifest.json` +
  `qmasleepy-dsh-sessions-<version>.zip`
- npm 包：`gety-dsh-sessions-connector`，已发布到 `0.1.1`（`latest`）； npm
  页面会多出一个 `0.0.0-stage`，那是 npm 的 “Temporary package placeholder for
  staged publishing”，不用管）

## 发新版的步骤（二选一或两个都发）

### 0. 改版本 + 验证

```powershell
cd D:\Tools\Gety-connectors\dsh-sessions
# 1) 改 manifest.json 的 "version"（如 0.1.1）；改了输出形状时同时 "sync_version" +1
node tools/sync-manifest.mjs     # 把版本与 gety 字段同步进 package.json
deno task verify                 # 31 tests + fmt/lint/check + 打包出 release/
```

`verify` 会重写 `release/manifest.json` 和 `release/<id>-<version>.zip`。

### 1. GitHub Release

```powershell
git add -A
git commit -m "dsh-sessions connector 0.1.1"
git push
git tag v0.1.1 && git push origin v0.1.1       # 或直接在 Release 页面新建 tag
```

在 GitHub 仓库 → Releases → Draft a new release：tag 用 `v0.1.1`（或 `0.1.1`），
把 **`release/manifest.json`** 与 **`release/qmasleepy-dsh-sessions-0.1.1.zip`**
拖进附件，Publish。

**注意**：GitHub Release 渠道升级时，Gety 不会自动更新——用户要
`gety connector remove <id>` 再装新 Release。想要可升级就用 npm 渠道。

### 2. npm

npm 发布现在必须满足其一：

- **账号开启 Authenticator App 2FA**（npmjs.com → Account → Two-Factor
  Authentication）：之后 `npm publish --otp=<6 位码>`。
- **Granular Access Token 勾 Bypass 2FA**（上次用的办法）：
  1. npmjs.com → Access Tokens → Generate New Token → Granular Access Token
  2. 名字随意（如 `gety-dsh-sessions-connector publish`），勾 **Bypass
     two-factor authentication (2FA)**
  3. Packages and scopes：**Read and write (publish and stage)** → All
     packages（新包发布前没法只选包名，只能 All packages）
  4. 有效期默认 7 天（写权限最多 90 天）
  5. 生成后立刻发布，**发完把 token 删掉**：

```powershell
npm login                          # 浏览器授权（登录时邮箱那个一次性码只用于登录）
npm publish                        # 已被 token 授权时不用 --otp
# 或：npm publish --otp=<6 位码>
```

用 token 时不要把它写进命令历史：在 npm 页面点 Copy → 剪贴板 → PowerShell 里
`$tok = (Get-Clipboard -Raw).Trim()`，再
`npm publish --//registry.npmjs.org/:_authToken=$tok`，之后清剪贴板、删 token。

**本账号的实际 2FA（2026-12-15 实测）**：npm 账号当前登记的是 **1 个安全密钥
（security key / passkey）**，没有 Authenticator App
TOTP（`Manage Two-Factor
Authentication` 页只有 Security Keys + Recovery
Codes）。因此：

- `npm publish` 走浏览器授权（打印 `https://www.npmjs.com/auth/cli/<id>`， 按
  Enter），本机 npm 12.0.2 实测报
  `E404 GET /-/v1/done?authId=… not found`，浏览器里点了 Use security key
  也没成功。
- 可行的办法就是上面第 2 条：建一个 **Bypass 2FA 的 Granular Access Token**
  （生成 token 本身不需要安全密钥），拿它 `npm publish`，发完删掉。
- 若以后改用 Authenticator App，需要先在 npmjs.com 账户里添加该 2FA 方式；
  只登记安全密钥时没有 6 位 OTP 可用。

> npm 已宣布：**2027-01 起 Bypass 2FA token
> 不能再直接发布**（只能用于读取/暂存）。 长期方案是给账号开 Authenticator App
> 2FA，或改用 Trusted Publishing（OIDC）。

### 3. 发布后校验

```powershell
npm view gety-dsh-sessions-connector version dist.tarball
# 下载 tarball 解包，核对 manifest.json / dist/main.js 的 SHA256 与本地一致
gety connector install --npm gety-dsh-sessions-connector --dry-run
```

最后一条若报 `already_installed`，是因为本机装着同 id 的连接器（见下）。

## 本机装的是哪一版？

- 本机现在是**本地文件夹 linked 安装**（改代码后 poll 立刻生效）：
  `gety connector install D:\Tools\Gety-connectors\dsh-sessions --yes`， 安装 id
  `qmasleepy_dsh_sessions_01a277afee417c13a9ba4216bffb9031`， version
  0.1.1，origin `local_folder`，约 4,417 篇文档。改完源码记得
  `deno task build`（或 `deno task verify`）刷新 `dist/main.js`，再
  `gety connector poll <id>`。
- npm
  安装版（`gety connector install --npm gety-dsh-sessions-connector@0.1.1
  --yes`，origin
  `npm`，digest `sha256:509a9946…`）已经验证可用；改本地代码
  不影响它，公开用户要 `npm publish` 新版本再 `gety connector update`。
- 两者同 `id`（`type_key` 相同），同时只能装一个：先
  `gety connector remove <旧 id>` 再装另一个（安装 id 每次会变）。

## 精选列表（社区标签页）

- 已在 [gety-ai/gety-connectors](https://github.com/gety-ai/gety-connectors) 提
  PR：[#20](https://github.com/gety-ai/gety-connectors/pull/20)， 新增
  `community/qmasleepy-dsh-sessions.json`：
  `{"package":"gety-dsh-sessions-connector","version":"0.1.1","author":{"github":"windsky2347890"}}`
  （`deno fmt` + `deno task community:check` 通过）。
- 精选列表只列出登记的那个精确版本；要上架新版本，得改这个 json 里的 `version`
  再提 PR（先发布 npm 新版本）。下架就是删掉这个 json 提 PR。
- 社区登记会重跑检查脚本（包存在、`gety.id` 与文件名一致、版本一致、icon
  可转换、GitHub 用户存在）；改完自己先在 gety-connectors 仓库跑
  `deno task community:check`（设 `GITHUB_TOKEN` 可避免 GitHub API 限流）。

## 发布渠道差异

|          | npm                                                        | GitHub Release                                                        |
| -------- | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| 安装     | `gety connector install --npm gety-dsh-sessions-connector` | `gety connector install --github <owner>/gety-dsh-sessions-connector` |
| 升级     | Gety 检查新版本，可 `gety connector outdated` / `update`   | 用户删掉旧连接器再装新 Release                                        |
| 账号门槛 | npm 账号 + 2FA（见上）                                     | GitHub 仓库即可                                                       |
