/* What the host concluded about the terminal and the GUI being the same command line, in words. */

const PROOFS = { environment: '环境一致', launch: '启动方式一致' };
const REFUSALS = {
  switch_in_progress: '切换正在进行',
  identity_changed: 'Agent 进程已变化',
  session_not_persisted: '会话还没有保存',
  flag_not_carried: '有启动参数带不过去',
  adapter_disabled: '这种 Agent 还不能用图形界面',
  directory_untrusted: '这个目录还没有在终端里确认信任',
  environment_changed: '网络或环境设置不同',
  environment_unreadable: '读不到环境，无法确认一致',
  executable_changed: '程序文件不同',
  entry_unresolved: '在你的 shell 里找不到这个命令',
  cwd_changed: '工作目录不同',
  session_changed: '会话不同',
  session_unknown: '无法确认当前会话，可从图形界面新开',
};

const text = (value) => (typeof value === 'string' && value !== '' ? value : null);

/** @returns {{text:string,detail:string}|null} null: the host did not say they are the same */
export function parityLabel(parity) {
  if (parity?.state !== 'same') return null;
  const program = [text(parity.launcher), text(parity.version)].filter(Boolean).join(' ');
  const proof = Object.hasOwn(PROOFS, parity.proof ?? '') ? PROOFS[parity.proof] : null;
  return { text: '与终端一致', detail: [program && `由 ${program} 启动`, proof].filter(Boolean).join(' · ') };
}

/** Why the host refused a switch, as one sentence. */
export function refusalText(data, error) {
  const code = data?.reason_code;
  const reason = Object.hasOwn(REFUSALS, code ?? '') ? REFUSALS[code] : text(error)?.slice(0, 240) ?? '主机拒绝';
  return `未切换：${reason}`;
}
