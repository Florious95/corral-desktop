// 侧栏容器（UI-SPEC §5.1）。折叠动画在外层，内层保持卡宽以免内容重排。
import { useRef } from 'react';
import SpacesList from './SpacesList.jsx';
import AgentsList from './AgentsList.jsx';
import { isSameSpaceKey } from '../../lib/wslPath.js';
import { ChevronDown, LayersIcon, GearIcon } from '../../lib/icons.jsx';
import './sidebar.css';
import './twocolumn.css';

function GroupHeader({ open, onToggle, working = false, children }) {
  if (!onToggle) return <span className="sidebar-group-label sidebar-static-label">{children}</span>;
  return (
    <span className="sidebar-group-btn" onClick={onToggle}>
      <span className="sidebar-chevron" style={{ transform: `rotate(${open ? 0 : -90}deg)` }}>
        <ChevronDown size={11} strokeWidth={2.2} />
      </span>
      <span className="sidebar-group-label">{children}</span>
      {working && !open && (
        <span
          className="spaces-row-state spaces-dot is-working"
          style={{ marginLeft: 'auto', marginRight: 6 }}
          aria-label="有会话正在运行"
        />
      )}
    </span>
  );
}

/**
 * @param {Object} props
 * @param {boolean} props.collapsed
 * @param {boolean} [props.borrowed]                  左边那张卡片正被历史面板盖住，不接收键盘
 * @param {boolean} props.twoColumn
 * @param {number} props.cardWidth
 * @param {'topDown'|'bottomUp'} [props.sidebarOrder]
 * @param {string[]} [props.pins]                       固定的目录路径
 * @param {{uid:string,spaceKey:string}|null} [props.reveal] 侧栏跟随到的会话，两个列表各自滚到可见
 * @param {boolean} props.spacesOpen
 * @param {() => void} props.onToggleSpaces
 * @param {boolean} props.agentsOpen
 * @param {() => void} props.onToggleAgents
 * @param {string}  props.selected                     'all' | 'fav' | Space.key
 * @param {(key:string) => void} props.onSelect
 * @param {Array} props.spaces
 * @param {Array} props.agents                         已按 selected 过滤后的可见集合
 * @param {Object<string,boolean>} [props.closing]     正在播关闭动画的 Agent.key
 * @param {(e:MouseEvent, spaceKey:string) => void} props.onSpaceMenu
 * @param {(spaceKey:string) => void} [props.onNewAgent]
 * @param {(e:MouseEvent, agentKey:string) => void} props.onAgentMenu
 * @param {(key:string) => void} props.onOpenAgent
 * @param {string} props.deviceLabel                   §7.2 规则算好的底部文案
 * @param {boolean} props.anyDeviceOnline
 * @param {() => void} props.onToggleDevices
 * @param {boolean} props.multiDevice                  已勾选设备多于一台，会话行显示来源徽章
 * @param {number} [props.allCount]                    All Spaces 计数，缺省由 spaces 求和
 * @param {number} [props.favCount]                    收藏计数，缺省由可见 agents 求和
 */
export default function Sidebar({
  collapsed,
  borrowed = false,
  spacesOpen,
  onToggleSpaces,
  agentsOpen,
  onToggleAgents,
  selected,
  onSelect,
  spaces,
  agents,
  closing,
  onSpaceMenu,
  onNewAgent,
  onAgentMenu,
  onOpenAgent,
  onAgentPointerDown,
  activeUid = null,
  deviceLabel,
  anyDeviceOnline,
  onToggleDevices,
  onOpenSettings,
  multiDevice,
  allCount,
  allWorkingCount,
  favCount,
  favWorkingCount,
  twoColumn = false,
  cardWidth = 274,
  sidebarOrder = 'topDown',
  pins,
  reveal = null,
  picks,
  onPicksChange,
}) {
  const spaceName = spaces.find((s) => isSameSpaceKey(s.key, selected))?.name;
  const agentsTitle =
    selected === 'fav' ? '收藏的 Agents' : spaceName ? `${spaceName} 的 Agents` : 'Agents';

  const spacesHasWorking = spaces.some((s) => s.state === 'working' || (s.workingCount ?? 0) > 0);
  const agentsHasWorking = agents.some((a) => a.state === 'working' || a.status === 'working');

  // 切列时会话列表会换卡片重挂，滚动快照留在共同的上层。
  const agentBottomScroll = useRef(null);
  const agentsGroup = (
    <>
      <div className="sidebar-group-head sidebar-group-head-agents">
        <GroupHeader open={agentsOpen} onToggle={twoColumn ? undefined : onToggleAgents} working={agentsHasWorking}>
          {agentsTitle}
        </GroupHeader>
      </div>
      {twoColumn || agentsOpen ? (
        <AgentsList
          agents={agents}
          grouped={selected !== 'fav'}
          showFolder={selected === 'all'}
          sidebarOrder={sidebarOrder}
          bottomScrollRef={agentBottomScroll}
          reveal={reveal}
          activeUid={activeUid}
          closing={closing}
          onOpen={onOpenAgent}
          onContextMenu={onAgentMenu}
          onPointerDown={onAgentPointerDown}
          multiDevice={multiDevice}
          picks={picks}
          onPicksChange={onPicksChange}
        />
      ) : (
        <div className="agents-host" />
      )}
    </>
  );

  const cardStyle = { width: collapsed ? 0 : cardWidth };
  const spacesCard = (
    <aside className="sidebar" style={cardStyle} inert={borrowed}>
      <div className="sidebar-inner" style={{ width: cardWidth }}>
        <div className="sidebar-group-head sidebar-group-head-spaces">
          <GroupHeader open={spacesOpen} onToggle={twoColumn ? undefined : onToggleSpaces} working={spacesHasWorking}>
            Spaces
          </GroupHeader>
        </div>
        {twoColumn || spacesOpen ? (
          <SpacesList
            spaces={spaces}
            sidebarOrder={sidebarOrder}
            pins={pins}
            reveal={reveal}
            allCount={allCount ?? spaces.reduce((n, s) => n + (s.count ?? 0), 0)}
            allWorkingCount={allWorkingCount ?? spaces.reduce((n, s) => n + (s.workingCount ?? 0), 0)}
            favCount={favCount ?? agents.filter((a) => a.fav).length}
            favWorkingCount={favWorkingCount ?? agents.filter((a) => a.fav && (a.state === 'working' || a.status === 'working')).length}
            selected={selected}
            onSelect={onSelect}
            onContextMenu={onSpaceMenu}
            onNewAgent={onNewAgent}
          />
        ) : null}

        {!twoColumn && agentsGroup}

        <div className="sidebar-footer">
          <button
            type="button"
            className="chr-btn-reset sidebar-devices"
            title={deviceLabel}
            aria-label={`设备列表: ${deviceLabel}`}
            onClick={onToggleDevices}
          >
            <LayersIcon size={15} stroke="var(--icon-strong)" />
            <span className="sidebar-devices-label">{deviceLabel}</span>
            <span className={`sidebar-devices-dot${anyDeviceOnline ? ' is-online' : ''}`} />
          </button>
          <button
            type="button"
            className="chr-btn-reset sidebar-settings-btn sidebar-devices-gear"
            title="设置"
            aria-label="设置"
            onClick={onOpenSettings}
          >
            <GearIcon size={16} stroke="var(--icon)" />
          </button>
        </div>
      </div>
    </aside>
  );

  if (!twoColumn) return spacesCard;
  return (
    <>
      {spacesCard}
      <aside className="sidebar" style={cardStyle}>
        <div className="sidebar-inner" style={{ width: cardWidth }}>{agentsGroup}</div>
      </aside>
    </>
  );
}
