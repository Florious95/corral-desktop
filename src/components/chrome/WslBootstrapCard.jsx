import React from 'react';
import { TerminalIcon } from '../../lib/icons.jsx';

const NOT_INSTALLED = 'WSL 2 中尚未安装 Corral 会话服务，点击「重试检测」将自动安装内置服务';
const START_FAILED = { subtitle: 'Corral 会话服务未能在 WSL 2 中启动，点击「重试检测」将重新启动' };
const WSL_FAILED = {
  subtitle: 'WSL 2 命令执行失败或超时。请确认 WSL 可正常启动；若所有 WSL 发行版（含 Docker）都没有正在运行的任务，可先在 PowerShell 关闭 WSL，再点击「重试检测」。',
  commandHint: 'wsl --shutdown',
};
const DEFAULT_ERROR = '无法启动 Corral 会话服务，点击「重试检测」将重新安装并启动内置服务';
/** 未单独映射的原生错误码（snake_case）只显示通用文案。 */
const NATIVE_CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;

/**
 * src-tauri/src/wsl.rs 的中性错误码（首个 ':' 之前）→ 用户文案；原始错误码不展示给用户。
 * service_port_occupied_502 与 App 的 502 文案统一走组件内的 502 分支。
 */
const ERROR_COPY = {
  wsl_external_systemd_service: {
    title: 'WSL 中已有独立的 systemd 会话服务',
    subtitle: 'Corral 未停止或覆盖已有服务。请由管理员确认并停用、移除旧的 systemd 服务及其端口转发，再点击「重试检测」。',
  },
  wsl_external_service: {
    title: 'WSL 中已有非 Corral 管理的会话服务',
    subtitle: 'Corral 未停止或覆盖已有服务。请先确认它的用途并自行停止，再点击「重试检测」。',
  },
  wsl_service_ownership_unknown: {
    title: '无法确认 WSL 会话服务的归属',
    subtitle: '为避免影响现有服务，Corral 未执行升级。请检查 WSL 的服务状态后点击「重试检测」。',
  },
  wsl_service_windows_unreachable: {
    title: 'WSL 服务已启动，但从 Windows 无法连接',
    subtitle: 'WSL 内的会话服务正常响应，但 Windows 无法连接本机 9900 端口。请检查 Windows 的端口转发或 WSL 的 localhost 转发，再点击「重试检测」。',
    commandHint: 'netsh interface portproxy show all',
  },
  service_port_occupied: {
    title: '端口 9900 已被其他程序占用',
    subtitle: '本机 9900 端口已有其他程序在监听，Corral 会话服务无法启动。请关闭该程序后点击「重试检测」。',
    commandHint: 'netstat -ano | findstr :9900',
  },
  wsl_service_resource_unavailable: {
    title: 'Corral 安装不完整',
    subtitle: '安装包缺少内置的 WSL 会话服务文件，请重新下载并安装 Corral',
  },
  wsl_service_install_failed: { subtitle: '内置会话服务安装到 WSL 2 失败，点击「重试检测」将重新安装' },
  wsl_service_install_verification_failed: { subtitle: '内置会话服务安装后校验未通过，点击「重试检测」将重新安装' },
  wsl_service_not_installed: { subtitle: NOT_INSTALLED },
  service_token_not_ready: { subtitle: '会话服务配对令牌尚未就绪，点击「重试检测」重新获取' },
  service_start_failed: START_FAILED,
  wsl_service_start_failed: START_FAILED,
  wsl_service_wait_failed: START_FAILED,
  ubuntu_not_installed: { subtitle: '尚未安装 Ubuntu 发行版，请执行命令安装：', commandHint: 'wsl --install -d Ubuntu' },
  ubuntu_not_running: { subtitle: 'Corral 使用的 Ubuntu 尚未运行，请启动该发行版后点击「重试检测」' },
  token_file_invalid: { subtitle: 'WSL 配对令牌为空或格式无效，Corral 未覆盖该文件。如果确认文件已损坏，先关闭 Corral 并确认该 Ubuntu 中的会话服务已停止，再备份并删除令牌文件；重开 Corral 后会重新生成，旧配对需重新建立。请勿发送令牌内容。' },
  token_file_not_found: { subtitle: '在 Corral 使用的 Ubuntu 用户下找不到配对令牌。若已有后台，请先恢复原配对文件，不要新建另一个令牌。' },
  token_file_unavailable: { subtitle: '无法从 WSL 读取配对令牌，请确认所选 Ubuntu 能正常运行，以及该文件可读。' },
  token_file_write_failed: { subtitle: '无法在 WSL 中创建配对令牌，请检查 Ubuntu 用户的 Corral 配置目录是否可写、磁盘是否有可用空间。' },
  token_generation_failed: { subtitle: 'Windows 未能生成新的配对令牌，Corral 没有写入配置。请点击「重试检测」。' },
  token_file_unsafe: { subtitle: 'WSL 配对文件路径或归属不安全，Corral 未接管。请确认 Ubuntu 用户、目录归属及是否存在链接。' },
  token_file_permission_denied: { subtitle: '当前 Ubuntu 用户没有访问 Corral 配置的权限。请检查该用户的配对文件和父目录权限。' },
  token_ownership_repair_required: { subtitle: 'WSL 配对配置不属于当前用户，可能是旧版留下的 root 归属。请确认使用正确的 Ubuntu 用户，再点击「重试检测」。' },
  token_ownership_repair_failed: { subtitle: '无法自动修复旧配对配置的归属。请检查 Ubuntu 用户和 Corral 配置目录权限，再点击「重试检测」。' },
  token_repair_python_unavailable: {
    subtitle: '当前 Ubuntu 缺少可运行的 Python 3，无法安全修复旧配对配置。请在 PowerShell 执行下方命令，先将 <发行版> 替换为 Corral 所用的 Ubuntu 名称，再点击「重试检测」。不要重建令牌。',
    commandHint: 'wsl -d <发行版> -- sudo apt install python3',
  },
  wsl_unavailable: WSL_FAILED,
  wsl_output_failed: WSL_FAILED,
  wsl_wait_failed: WSL_FAILED,
  wsl_task_failed: WSL_FAILED,
  wsl_timeout: WSL_FAILED,
};

/**
 * Windows WSL 2 环境探测与自愈引导卡片
 *
 * @param {Object} props
 * @param {'idle'|'checking'|'installing'|'starting'|'unready'|'error'} props.state
 * @param {Object} [props.envStatus]
 * @param {string} [props.errorMsg]
 * @param {() => void} [props.onRetry]
 */
export default function WslBootstrapCard({
  state = 'checking',
  envStatus = null,
  errorMsg = '',
  onRetry,
}) {
  let title = '正在连接 WSL 会话服务...';
  let subtitle = '正在检测 Windows WSL 2 与 Ubuntu 运行状态';
  let commandHint = '';

  if (state === 'installing') {
    title = '正在为 WSL 2 安装会话服务...';
    subtitle = '正在为 WSL 2 安装会话服务组件...';
  } else if (state === 'starting') {
    title = '正在唤醒 WSL 2 会话服务...';
    subtitle = 'WSL 2 (Ubuntu) 与 tmux 环境已就绪，正在后台启动 Corral 会话服务';
  } else if (state === 'unready') {
    title = 'WSL 2 会话环境未就绪';
    if (envStatus && !envStatus.wsl_installed) {
      subtitle = 'Windows 尚未安装 WSL 2 子系统，请打开终端执行安装：';
      commandHint = 'wsl --install';
    } else if (envStatus && !envStatus.ubuntu_installed) {
      subtitle = '尚未安装 Ubuntu 发行版，请执行命令安装：';
      commandHint = 'wsl --install -d Ubuntu';
    } else if (envStatus && !envStatus.tmux_installed) {
      subtitle = 'Ubuntu 中尚未安装 tmux，Agent 会话管理依赖 tmux：';
      commandHint = 'wsl -d Ubuntu -e sudo apt-get update && sudo apt-get install -y tmux';
    } else if (envStatus && !envStatus.service_installed) {
      subtitle = NOT_INSTALLED;
    } else {
      subtitle = '请检查 WSL 2 运行状态并确保 Ubuntu 可正常启动';
    }
  } else if (state === 'error') {
    const code = errorMsg.split(':')[0].trim();
    const copy = ERROR_COPY[code];
    title = 'WSL 会话服务连接失败';
    subtitle = errorMsg || DEFAULT_ERROR;
    if (errorMsg.includes('502')) {
      title = '端口 9900 冲突或健康检查失败 (502)';
      subtitle = '本机 9900 端口被旧转发或适配层占用，或网关返回 HTTP 502，请检查残留进程后重试。';
      commandHint = 'wsl -d Ubuntu -e lsof -nP -iTCP:9900';
    } else if (copy) {
      title = copy.title || title;
      subtitle = copy.subtitle;
      commandHint = copy.commandHint || '';
    } else if (envStatus && !envStatus.service_installed) {
      subtitle = NOT_INSTALLED;
    } else if (NATIVE_CODE.test(code)) {
      subtitle = DEFAULT_ERROR;
    }
  }

  const isLoading = state === 'checking' || state === 'installing' || state === 'starting';

  return (
    <div className="app-empty wsl-bootstrap-card" data-wsl-state={state}>
      <div className={`app-empty-icon wsl-icon${isLoading ? ' is-loading' : ''}`}>
        <TerminalIcon size={24} />
      </div>
      <div className="app-empty-title">{title}</div>
      <div className="app-empty-sub">{subtitle}</div>

      {commandHint && (
        <div className="wsl-command-box">
          <code>{commandHint}</code>
        </div>
      )}

      {onRetry && (
        <button
          type="button"
          className="app-empty-btn wsl-retry-btn"
          onClick={onRetry}
        >
          {isLoading ? '重新检测' : '重试检测'}
        </button>
      )}
    </div>
  );
}
