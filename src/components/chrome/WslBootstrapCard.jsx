import React from 'react';
import { TerminalIcon } from '../../lib/icons.jsx';

const NOT_INSTALLED = 'WSL 2 中尚未安装 Corral 会话服务，点击「重试检测」将自动安装内置服务';
const START_FAILED = { subtitle: 'Corral 会话服务未能在 WSL 2 中启动，点击「重试检测」将重新启动' };
const TOKEN_FAILED = { subtitle: '无法读取或写入 WSL 中的会话服务配对令牌（~/.config/corral/token），请检查该文件后点击「重试检测」' };
const WSL_FAILED = { subtitle: 'WSL 2 命令执行失败或超时，请确认 WSL 可正常启动后点击「重试检测」' };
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
  token_file_invalid: TOKEN_FAILED,
  token_file_not_found: TOKEN_FAILED,
  token_file_unavailable: TOKEN_FAILED,
  token_file_write_failed: TOKEN_FAILED,
  token_generation_failed: TOKEN_FAILED,
  wsl_unavailable: WSL_FAILED,
  wsl_output_failed: WSL_FAILED,
  wsl_wait_failed: WSL_FAILED,
  wsl_task_failed: WSL_FAILED,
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
