const REASONS = {
  network: '无法连接到主机的历史服务，请检查网络',
  deadline: '主机响应超时',
  busy: '主机正忙，请稍后重试',
  stale_view: '会话视图已过期，正在重新建立',
  cursor_expired: '会话视图已过期，正在重新建立',
  source_unavailable: '会话来源已变化',
  source_changed: '会话来源已变化',
  too_large: '内容超过单次传输上限',
  exited: 'Agent 进程已退出',
  unavailable: '该窗格不是受管理的结构化会话',
  lost: '实时数据流中断，正在恢复',
  gap: '实时数据流中断，正在恢复',
  credit_exhausted: '实时数据流中断，正在恢复',
};

export const reasonText = (code) => REASONS[code] ?? `错误代码：${code}`;

const THINKING = { off: '关闭', minimal: '最少', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
/** Only the label is translated; a level this client does not know keeps its own name. */
export const thinkingLabel = (level) => THINKING[level] ?? level;
