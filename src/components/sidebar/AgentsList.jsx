// Agents 列表（UI-SPEC §5.3）。行高 34px、绝对定位，收藏切换靠 top 过渡。
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ProviderIcon from './ProviderIcon.jsx';
import { StarIcon, CheckIcon } from '../../lib/icons.jsx';
import { AGENT_ROW_HEIGHT as ROW, visibleWindow } from './agentWindow.js';
import { keepBottomDistance } from '../../lib/sidebarOrder.js';
import { teamRows } from '../../lib/teamRows.js';
import { sweepPicks } from './sweep.js';
import './pick.css';
import { deviceBadgeText } from '../../lib/deviceBadge.js';

const MIN_H = ROW * 2;

const STATE_TITLE = {
  working: '运行中',
  done: '已完成',
  idle: '空闲',
  unknown: '状态未知',
};

/** 状态收敛到闭集，未知值一律当 unknown 渲染成灰空心点 */
const stateOf = (s) => (STATE_TITLE[s] ? s : 'unknown');

const sameAgentRow = (prev, next) => {
  const a = prev.agent;
  const b = next.agent;
  return prev.top === next.top
    && prev.isActive === next.isActive
    && prev.isPicked === next.isPicked
    && prev.isClosing === next.isClosing
    && prev.multiDevice === next.multiDevice
    && prev.onOpen === next.onOpen
    && prev.onContextMenu === next.onContextMenu
    && prev.onPointerDown === next.onPointerDown
    && a.key === b.key
    && a.title === b.title
    && a.provider === b.provider
    && a.state === b.state
    && a.fav === b.fav
    && a.spaceName === b.spaceName
    && a.deviceName === b.deviceName
    && a.deviceUrl === b.deviceUrl;
};

const AgentRow = memo(function AgentRow({
  agent: ag, top, isActive = false, isPicked, isClosing, onOpen, onContextMenu, multiDevice, onPointerDown,
}) {
  const badge = multiDevice ? deviceBadgeText(ag.deviceName, ag.deviceUrl) : null;
  return (
    <div
      className={`agents-row agents-item${isActive ? ' is-active' : ''}${isPicked ? ' is-picked' : ''}`}
      data-agent-key={ag.key}
      style={{
        top,
        opacity: isClosing ? 0 : 1,
        transform: `scale(${isClosing ? 0.94 : 1})`,
      }}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        if (!isClosing && e.detail < 2) onOpen(ag.key);
      }}
      onDoubleClick={() => { if (!isClosing) onOpen(ag.key, 'double'); }}
      onContextMenu={(e) => onContextMenu(e, ag.key)}
      onPointerDown={(e) => onPointerDown && onPointerDown(e, ag)}
    >
      <div className="agents-row-main">
        <span
          className={`agents-dot is-${stateOf(ag.state)}`}
          title={STATE_TITLE[stateOf(ag.state)]}
        />
        <ProviderIcon
          provider={ag.provider}
          size={18}
          active={ag.state === 'working'}
        />
        <span className="agents-row-title">{ag.title}</span>
        <span className="agents-row-marks">
          {ag.state === 'done' ? (
            <CheckIcon size={12} stroke="var(--green-deep)" strokeWidth={2.4} />
          ) : null}
          {ag.fav ? <StarIcon size={12} fill="var(--amber-deep)" /> : null}
        </span>
        {badge ? <span className="agents-badge" title={badge}>{badge}</span> : null}
      </div>
    </div>
  );
}, sameAgentRow);

/**
 * 文字墨迹的重心比基线低多少（CSS px，高于基线为负）。行框、基线和字体的上下沿都说明不了字画在哪里，
 * 所以按同样的字体离屏画一遍，以每个像素的深浅加权。
 */
function inkBelowBaseline(el) {
  const { fontWeight, fontSize, fontFamily } = getComputedStyle(el);
  const scale = window.devicePixelRatio;
  const size = parseFloat(fontSize) * scale;
  const font = `${fontWeight} ${size}px ${fontFamily}`;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.font = font;
  let text = el.textContent;
  if (el.scrollWidth > el.clientWidth) {
    // 放不下时只画得出省略号之前的部分。
    const shown = Array.from(text).slice(0, el.clientWidth);
    while (shown.length > 1 && ctx.measureText(`${shown.join('')}…`).width > el.clientWidth * scale) shown.pop();
    text = `${shown.join('')}…`;
  }
  canvas.width = Math.ceil(ctx.measureText(text).width) + 2;
  canvas.height = Math.ceil(size * 3);
  ctx.font = font; // 改画布尺寸会清掉字体
  const baseline = Math.round(size * 2);
  ctx.fillText(text, 1, baseline);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let ink = 0;
  let moment = 0;
  for (let i = 3; i < data.length; i += 4) {
    ink += data[i];
    moment += data[i] * (Math.floor(i / 4 / canvas.width) + 0.5);
  }
  return ink ? (moment / ink - baseline) / scale : 0;
}

/** 团队标题：只是一行文字，不接任何手势；点它与点列表空白处相同。 */
const TeamHeading = memo(function TeamHeading({ team, folder, count, top }) {
  const rowRef = useRef(null);
  // 团队名、目录名与会话数各自让墨迹重心落在行的中线上。行宽变化会改变省略后画出的字，换到缩放比例
  // 不同的屏幕会改变基线取整的位置，所以按物理像素观察。
  useLayoutEffect(() => {
    const row = rowRef.current;
    const observer = new ResizeObserver(() => {
      const scale = window.devicePixelRatio;
      const rest = row.parentElement.getBoundingClientRect().top + top; // 动画停下后这一行的位置
      for (const el of row.children) {
        el.style.transform = '';
        const probe = document.createElement('i'); // 空的行内块，底边就是基线
        probe.style.display = 'inline-block';
        el.prepend(probe);
        const baseline = rest + probe.getBoundingClientRect().bottom - row.getBoundingClientRect().top;
        probe.remove();
        // 字总是画在整数物理像素的基线上，半个像素进位；0.01 抵掉浮点误差。
        const painted = Math.round(baseline * scale + 0.01) / scale;
        el.style.transform = `translateY(${rest + ROW / 2 - painted - inkBelowBaseline(el)}px)`;
      }
    });
    observer.observe(row, { box: 'device-pixel-content-box' });
    return () => observer.disconnect();
  }, [team, folder, count, top]);
  return (
    <div
      ref={rowRef}
      className="agents-team"
      role="heading"
      aria-level={3}
      aria-label={[team, folder, `${count} 个会话`].filter(Boolean).join('，')}
      style={{ top }}
    >
      <span className="agents-team-name" aria-hidden="true">{team}</span>
      {folder ? <span className="agents-team-folder" aria-hidden="true">{folder}</span> : null}
      <span className="agents-team-count" aria-hidden="true">{count}</span>
    </div>
  );
});

/**
 * @param {Object} props
 * @param {Array}  props.agents                        可见集合，收藏项靠近起始边
 * @param {boolean} [props.grouped]                    按目录与团队归组；收藏视图不归组
 * @param {boolean} [props.showFolder]                 团队标题写目录名（全部空间）
 * @param {'topDown'|'bottomUp'} [props.sidebarOrder]
 * @param {{uid:string}|null} [props.reveal]           侧栏跟随：换新对象时把该行滚到可见
 * @param {Object<string,boolean>} [props.closing]     key → 正在播关闭动画
 * @param {(key:string, gesture?:'single'|'double') => void} props.onOpen
 * @param {(e:MouseEvent, key:string) => void} props.onContextMenu
 * @param {boolean} props.multiDevice
 * @param {string} [props.emptyHint]                   空态第二行文案
 * @param {string} [props.emptyTitle]                  空态第一行文案（搜索无结果时替换）
 */
export default function AgentsList({
  agents,
  grouped = true,
  showFolder = false,
  sidebarOrder = 'topDown',
  bottomScrollRef,
  reveal = null,
  activeUid = null,
  closing = {},
  onOpen,
  onContextMenu,
  multiDevice,
  onPointerDown,
  picks = [],
  onPicksChange,
  emptyHint = '会话由主机发现后会出现在这里',
  emptyTitle = '这个空间还没有 Agent',
}) {
  const hostRef = useRef(null);
  const viewportRef = useRef(null);
  const [vpH, setVpH] = useState(MIN_H);
  const bottomUp = sidebarOrder === 'bottomUp';
  const [scroll, setScroll] = useState(() => {
    const saved = bottomUp && bottomScrollRef?.current;
    if (saved) return { ...saved, restore: true };
    return { order: sidebarOrder, scrollTop: 0, scrollHeight: MIN_H, clientHeight: MIN_H };
  });

  // 视口高度量化到 ROW (34px) 的整数倍，贴边一侧不留余量。
  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return undefined;
    const measure = () => {
      const h = Math.floor(el.clientHeight / ROW) * ROW || el.clientHeight;
      setVpH((prev) => (prev === h ? prev : h));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleScroll = useCallback((event) => {
    const { scrollTop } = event.currentTarget;
    setScroll((prev) => prev.scrollTop === scrollTop ? prev : { ...prev, scrollTop });
  }, []);
  const rows = useMemo(
    () => teamRows(agents, { order: sidebarOrder, grouped, showFolder }),
    [agents, sidebarOrder, grouped, showFolder],
  );
  const tops = useMemo(() => new Map(rows.map((row, i) => [row.key, i * ROW])), [rows]);
  const totalHeight = rows.length * ROW;
  const scrollHeight = Math.max(totalHeight, vpH);
  const maxTop = scrollHeight - vpH;
  const switched = scroll.order !== sidebarOrder;
  // 把视口高度变化折算到内容高度，先定位虚拟窗口，再同步真实滚动条。
  let renderTop = switched ? 0 : Math.min(scroll.scrollTop, maxTop);
  if (bottomUp) renderTop = switched ? maxTop : keepBottomDistance(scroll, maxTop + scroll.clientHeight);

  useLayoutEffect(() => {
    if (bottomScrollRef) bottomScrollRef.current = bottomUp ? scroll : null;
    if (!scroll.restore && !switched && scroll.scrollHeight === scrollHeight && scroll.clientHeight === vpH) return;
    const el = viewportRef.current;
    if (switched || bottomUp) {
      // 镜像与底距补偿应立即生效；单独切换收藏仍用原有滑动过渡。
      for (const animation of el.getAnimations({ subtree: true })) {
        if (animation.transitionProperty === 'top' || (switched && animation.animationName === 'rowIn')) {
          animation.cancel();
        }
      }
    }
    el.scrollTop = renderTop;
    setScroll({ order: sidebarOrder, scrollTop: renderTop, scrollHeight, clientHeight: vpH });
  }, [bottomUp, bottomScrollRef, switched, sidebarOrder, scroll, scrollHeight, vpH, renderTop]);

  // 目标行可能不在虚拟窗口里，按行号算位置。
  const revealed = useRef(reveal);
  useLayoutEffect(() => {
    if (revealed.current === reveal) return;
    revealed.current = reveal;
    const top = tops.get(reveal?.uid);
    if (top === undefined) return;
    const rowTop = top + (bottomUp ? scrollHeight - totalHeight : 0);
    const scrollTop = Math.max(Math.min(renderTop, rowTop), rowTop + ROW - vpH);
    if (scrollTop === renderTop) return;
    viewportRef.current.scrollTop = scrollTop;
    setScroll((prev) => ({ ...prev, scrollTop }));
  }, [reveal, tops, bottomUp, scrollHeight, totalHeight, renderTop, vpH]);

  const swept = useRef(false);
  const handlePress = useCallback((e, ag) => {
    if (e.button !== 0 || closing[ag.key]) return;
    swept.current = false;
    // 按下时缓存几何；以按下行作锚点，滚动与底部留白都已计入。
    const row = e.currentTarget.getBoundingClientRect();
    const column = hostRef.current.getBoundingClientRect();
    const viewport = viewportRef.current.getBoundingClientRect();
    const keys = rows.filter((r) => r.type === 'agent').map((r) => r.key);
    const pressRow = tops.get(ag.key) / ROW;
    const press = keys.indexOf(ag.key);
    let last = press;
    const sweep = (x, y, moved) => {
      if ((moved || swept.current) && x >= column.left && x <= column.right && y >= viewport.top && y < viewport.bottom) {
        const at = pressRow + Math.floor((y - row.top) / ROW);
        // 标题不是会话：停在标题上时，算沿途最后一条会话。
        const passed = rows[at]?.type === 'team' ? rows[at < pressRow ? at + 1 : at - 1] : rows[at];
        const index = passed ? keys.indexOf(passed.key) : -1;
        if (index >= 0 && index !== last) {
          swept.current = true;
          last = index;
          onPicksChange(sweepPicks(keys, press, index));
        }
      }
      return swept.current;
    };
    onPointerDown?.(e, ag, { row, right: column.right, sweep });
  }, [closing, rows, tops, onPicksChange, onPointerDown]);

  const handleClick = useCallback((key, gesture) => {
    if (!swept.current) onOpen(key, gesture);
  }, [onOpen]);

  const { start, end } = visibleWindow(rows.length, renderTop, vpH);
  const windowed = rows.slice(start, end);
  // 倒序收藏时只改 top；移动 DOM 节点会重播 rowIn，打断滑动。扫选仍按 rows 的视觉顺序。
  if (bottomUp) windowed.sort((a, b) => a.key.localeCompare(b.key));

  return (
    <div
      className="agents-host"
      ref={hostRef}
      onClick={picks.length ? () => onPicksChange([]) : undefined}
      onContextMenuCapture={picks.length ? (e) => {
        const uids = rows.filter((row) => picks.includes(row.key)).map((row) => row.key);
        onContextMenu(e, null, { picks, uids });
      } : undefined}
      style={bottomUp ? { display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' } : undefined}
    >
      <div
        className="agents-viewport"
        ref={viewportRef}
        style={{ height: vpH, overflowAnchor: bottomUp ? 'none' : undefined }}
        onScroll={handleScroll}
      >
        <div
          className="agents-track"
          style={{ height: totalHeight, marginTop: bottomUp && totalHeight ? scrollHeight - totalHeight : 0 }}
        >
          {windowed.map(({ type, key, agent, team, folder, count }) => (type === 'team' ? (
            <TeamHeading key={key} team={team} folder={folder} count={count} top={tops.get(key)} />
          ) : (
            <AgentRow
              key={key}
              agent={agent}
              top={tops.get(key)}
              isActive={!picks.length && activeUid === key}
              isPicked={picks.includes(key)}
              isClosing={!!closing[key]}
              onOpen={handleClick}
              onContextMenu={onContextMenu}
              multiDevice={multiDevice}
              onPointerDown={handlePress}
            />
          )))}
        </div>
        {agents.length === 0 ? (
          <div className="agents-empty">
            <div>{emptyTitle}</div>
            <div>{emptyHint}</div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
