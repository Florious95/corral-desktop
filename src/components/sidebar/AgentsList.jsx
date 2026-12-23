// Agents 列表（UI-SPEC §5.3）。行高 34px、绝对定位，收藏切换靠 top 过渡。
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ProviderIcon from './ProviderIcon.jsx';
import { StarIcon, CheckIcon } from '../../lib/icons.jsx';
import { AGENT_ROW_HEIGHT as ROW, sortAgents, visibleWindow } from './agentWindow.js';
import { keepBottomDistance, orderRows } from '../../lib/sidebarOrder.js';
import { sweepPicks } from './sweep.js';
import './pick.css';
import { formatDeviceBadge, getDeviceBadgeTitle } from '../../lib/deviceBadge.js';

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
    && prev.isOpen === next.isOpen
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
    && a.deviceLocal === b.deviceLocal
    && a.deviceUrl === b.deviceUrl;
};

const AgentRow = memo(function AgentRow({
  agent: ag, top, isOpen, isActive = false, isPicked, isClosing, onOpen, onContextMenu, multiDevice, onPointerDown,
}) {
  const badgeLabel = multiDevice
    ? formatDeviceBadge(ag.deviceName, { deviceLocal: ag.deviceLocal, deviceUrl: ag.deviceUrl })
    : null;
  const badgeTitle = multiDevice
    ? getDeviceBadgeTitle(ag.deviceName, { deviceUrl: ag.deviceUrl })
    : null;
  return (
    <div
      className={`agents-row agents-item${isOpen ? ' is-open' : ''}${isActive ? ' is-active' : ''}${isPicked ? ' is-picked' : ''}`}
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
          {ag.fav ? <StarIcon size={12} fill="var(--amber)" /> : null}
        </span>
        {multiDevice && badgeLabel ? (
          <span
            className={`agents-badge${ag.deviceLocal ? ' is-local' : ''}`}
            title={badgeTitle || badgeLabel}
          >
            {badgeLabel}
          </span>
        ) : null}
      </div>
    </div>
  );
}, sameAgentRow);

/**
 * @param {Object} props
 * @param {Array}  props.agents                        可见集合，收藏项靠近起始边
 * @param {'topDown'|'bottomUp'} [props.sidebarOrder]
 * @param {{uid:string}|null} [props.reveal]           侧栏跟随：换新对象时把该行滚到可见
 * @param {string[]} props.openKeys
 * @param {Object<string,boolean>} [props.closing]     key → 正在播关闭动画
 * @param {(key:string, gesture?:'single'|'double') => void} props.onOpen
 * @param {(e:MouseEvent, key:string) => void} props.onContextMenu
 * @param {boolean} props.multiDevice
 * @param {string} [props.emptyHint]                   空态第二行文案
 * @param {string} [props.emptyTitle]                  空态第一行文案（搜索无结果时替换）
 */
export default function AgentsList({
  agents,
  sidebarOrder = 'topDown',
  bottomScrollRef,
  reveal = null,
  openKeys,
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
  const sorted = useMemo(() => orderRows(sortAgents(agents), sidebarOrder), [agents, sidebarOrder]);
  const tops = useMemo(() => new Map(sorted.map((ag, i) => [ag.key, i * ROW])), [sorted]);
  const openSet = useMemo(() => new Set(openKeys), [openKeys]);
  const totalHeight = sorted.length * ROW;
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
    const keys = sorted.map((agent) => agent.key);
    const press = tops.get(ag.key) / ROW;
    let last = press;
    const sweep = (x, y, moved) => {
      if ((moved || swept.current) && x >= column.left && x <= column.right && y >= viewport.top && y < viewport.bottom) {
        const index = press + Math.floor((y - row.top) / ROW);
        if (index >= 0 && index < keys.length && index !== last) {
          swept.current = true;
          last = index;
          onPicksChange(sweepPicks(keys, press, index));
        }
      }
      return swept.current;
    };
    onPointerDown?.(e, ag, { row, right: column.right, sweep });
  }, [closing, sorted, tops, onPicksChange, onPointerDown]);

  const handleClick = useCallback((key, gesture) => {
    if (!swept.current) onOpen(key, gesture);
  }, [onOpen]);

  const { start, end } = visibleWindow(sorted.length, renderTop, vpH);
  const windowed = sorted.slice(start, end);
  // 倒序收藏时只改 top；移动 DOM 节点会重播 rowIn，打断滑动。扫选仍按 sorted 的视觉顺序。
  if (bottomUp) windowed.sort((a, b) => a.key.localeCompare(b.key));

  return (
    <div
      className="agents-host"
      ref={hostRef}
      onClick={picks.length ? () => onPicksChange([]) : undefined}
      onContextMenuCapture={picks.length ? (e) => {
        const uids = sorted.filter((ag) => picks.includes(ag.key)).map((ag) => ag.key);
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
          {windowed.map((ag) => (
            <AgentRow
              key={ag.key}
              agent={ag}
              top={tops.get(ag.key)}
              isOpen={openSet.has(ag.key)}
              isActive={!picks.length && activeUid === ag.key}
              isPicked={picks.includes(ag.key)}
              isClosing={!!closing[ag.key]}
              onOpen={handleClick}
              onContextMenu={onContextMenu}
              multiDevice={multiDevice}
              onPointerDown={handlePress}
            />
          ))}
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
