# Corral 安装与卸载完整生命周期核验清单（Install & Uninstall Checklist）

- **立案依据**：GitHub Issue [#192](https://github.com/Florious95/corral-desktop/issues/192)
- **修订日期**：2026-12-07
- **适用平台**：Windows（NSIS 安装包 + WSL 2 Ubuntu 内置会话服务）
- **WSL 运行时来源与校验**：`docs/wsl-runtime/README.md`

`agentmirrord`、`AGENTMIRROR_*` 环境变量是内置会话服务二进制的运行时契约名，不是产品名。

---

## 1. WSL 2 管理文件（仅以下 7 个）

| 文件 | 路径 | 权限 | 作用 |
|---|---|---|---|
| 会话服务 | `~/.local/bin/agentmirrord` | `0755` | Linux 静态会话服务 |
| 版本标记 | `~/.local/bin/agentmirrord.version` | `0600` | 与安装包内置版本一致才跳过重装 |
| 状态探针 | `~/.local/bin/nodeprobe` | `0755` | Agent 识别与状态探测，SHA256 固定 |
| Provider 表 | `~/tools/nodeprobe/fixtures/providers.tsv` | `0600` | 进程名 → Provider 映射 |
| 标题表 | `~/tools/nodeprobe/fixtures/titles.tsv` | `0600` | 会话标题映射 |
| Pi 状态扩展 | `~/.pi/agent/extensions/nodeprobe-pi-activity.js` | `0644` | Pi 自动发现的 Working/Idle 上报扩展 |
| 配对令牌 | `~/.config/corral/token` | `0600` | 本机客户端与会话服务的配对密钥 |

会话服务运行时另以 `~/.config/corral` 为状态目录、`~/Downloads/corral-uploads` 为上传目录。

---

## 2. 安装 / 更新核验（客户端冷启动自愈）

- [ ] **WSL 2 / Ubuntu 就绪**：未安装 WSL 2 或 Ubuntu 时停在引导卡片并给出安装命令，不继续安装服务。
- [ ] **版本一致即跳过**：上表文件齐全、版本标记与探针 SHA256 均匹配时不重装、不停止任何进程。
- [ ] **先校验后换包**：安装包内置探针 SHA256 不匹配时直接失败，不停止正在运行的服务。
- [ ] **只停本用户托管进程**：仅对 `/proc/<pid>/exe` 等于 `~/.local/bin/agentmirrord` 的本用户进程发送 `TERM`；不跨发行版、不按进程名批量结束，其他用户自建的服务保持原样。
- [ ] **原子写入**：每个文件先写同目录临时文件再 `mv`；中断不留半写文件，临时文件随退出清理。
- [ ] **启动与就绪**：以前台 `wsl.exe` 托管进程监听 `127.0.0.1:9900`，以首个 HTTP 200 判定就绪；端口被其他程序占用或返回 502 时卡片显示对应错误，不挂起。
- [ ] **零命令配对**：客户端读取本机令牌发送 `auth`，收到 `auth_ack {ok: true}` 与 `listing`，无配对弹窗。

---

## 3. 卸载核验

- [ ] **Windows 侧**：NSIS 卸载程序移除 `%LOCALAPPDATA%\Programs\Corral`、开始菜单与桌面快捷方式、卸载注册表项；按卸载向导选项清理 `%LOCALAPPDATA%\com.corral.desktop` 应用数据。
- [ ] **WSL 侧不动**：卸载不进入 WSL、不结束任何进程、不删除第 1 节文件或用户数据。重新安装后按第 2 节版本标记直接复用。
