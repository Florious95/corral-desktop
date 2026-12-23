// Spaces 列表（UI-SPEC §5.2）。All Spaces 和收藏与工作区行一起按方向排列。
import { useLayoutEffect, useRef } from 'react';
import { FolderIcon, GitBranchIcon, GridIcon, StarIcon, PlusIcon, PinIcon } from '../../lib/icons.jsx';
import { isBranchWorkspace } from '../../lib/branchWorkspace.js';
import { isSameSpaceKey } from '../../lib/wslPath.js';
import { formatDeviceBadge, getDeviceBadgeTitle } from '../../lib/deviceBadge.js';
import { nativeCapabilities } from '../../core/nativeCapabilities.js';

const SLIDE = { duration: 380, easing: 'cubic-bezier(.2, .8, .2, 1)' }; // --d-reorder / --ease

/** The last path segment decides the icon; a label extended for uniqueness does not. */
function DirectoryIcon({ cwd }) {
  const isBranch = isBranchWorkspace(cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd);
  const Icon = isBranch ? GitBranchIcon : FolderIcon;
  return <Icon size={15} stroke="var(--icon)" data-space-icon={isBranch ? 'branch' : 'folder'} />;
}

function SpaceRow({
  icon,
  name,
  count,
  workingCount = 0,
  selected,
  pinned = false,
  badge,
  badgeTitle,
  badgeLocal,
  spaceKey,
  onClick,
  onContextMenu,
  onNewAgent,
}) {
  const isWorking = (workingCount ?? 0) > 0;

  return (
    <div
      className={`spaces-row${selected ? ' is-selected' : ''}${pinned ? ' is-pinned' : ''}`}
      data-space-key={spaceKey}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      {icon}
      <span className="spaces-row-name">{name}</span>
      {pinned ? (
        <span className="spaces-row-pin" role="img" aria-label="已固定"><PinIcon size={11} /></span>
      ) : null}
      {onNewAgent ? (
        <button
          type="button"
          className="chr-btn-reset spaces-row-add"
          aria-label={`在 ${name} 中新建 Agent`}
          title={nativeCapabilities.platform === 'windows' ? '新建 Agent (Ctrl+N)' : '新建 Agent'}
          onClick={(e) => { e.stopPropagation(); onNewAgent(); }}
        >
          <PlusIcon size={13} strokeWidth={2} />
        </button>
      ) : null}
      {badge ? (
        <span
          className={`spaces-badge${badgeLocal ? ' is-local' : ''}`}
          title={badgeTitle || badge}
        >
          {badge}
        </span>
      ) : null}
      <div className="spaces-row-counts">
        <span
          className={`spaces-count-working${isWorking ? ' is-working is-active' : ' is-idle is-zero'}`}
          title={`工作中: ${workingCount ?? 0}`}
        >
          {workingCount ?? 0}
        </span>
        <span className="spaces-row-count spaces-count-total" title={`总数: ${count}`}>
          {count}
        </span>
      </div>
    </div>
  );
}

/**
 * @param {Object} props
 * @param {Array}  props.spaces
 * @param {'topDown'|'bottomUp'} [props.sidebarOrder]
 * @param {string[]} [props.pins]                       固定的目录路径；变化时行滑到新位置
 * @param {{spaceKey:string}|null} [props.reveal]       侧栏跟随：换新对象时把该行滚到可见
 * @param {number} props.allCount
 * @param {number} [props.allWorkingCount]
 * @param {number} props.favCount
 * @param {number} [props.favWorkingCount]
 * @param {string} props.selected                       'all' | 'fav' | Space.key
 * @param {(key:string) => void} props.onSelect
 * @param {(e:MouseEvent, key:string) => void} props.onContextMenu
 * @param {(spaceKey:string) => void} [props.onNewAgent]
 * @param {boolean} props.multiDevice
 */
export default function SpacesList({
  spaces,
  sidebarOrder = 'topDown',
  pins,
  reveal = null,
  allCount,
  allWorkingCount = 0,
  favCount,
  favWorkingCount = 0,
  selected,
  onSelect,
  onContextMenu,
  onNewAgent,
  multiDevice,
}) {
  // 反向弹性列以底边为滚动原点，增删行或调整窗口时原生保持底距。
  const listRef = useRef(null);
  useLayoutEffect(() => { listRef.current.scrollTop = 0; }, [sidebarOrder]);

  const revealed = useRef(reveal);
  useLayoutEffect(() => {
    if (!reveal || revealed.current === reveal) return;
    revealed.current = reveal;
    const list = listRef.current;
    const row = [...list.children].find((el) => isSameSpaceKey(el.dataset.spaceKey, reveal.spaceKey));
    if (!row) return;
    // 不用 scrollIntoView：侧栏收起时它会把零宽的外层横向滚走。
    const at = row.getBoundingClientRect();
    const view = list.getBoundingClientRect();
    if (at.top < view.top) list.scrollTop += at.top - view.top;
    else if (at.bottom > view.bottom) list.scrollTop += at.bottom - view.bottom;
  }, [reveal]);

  const shown = useRef({ pins, keys: [] });
  useLayoutEffect(() => {
    const before = shown.current;
    const keys = spaces.map((sp) => sp.key);
    shown.current = { pins, keys };
    if (before.pins === pins || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const down = sidebarOrder === 'bottomUp' ? -1 : 1;
    for (const row of listRef.current.children) {
      const from = before.keys.indexOf(row.dataset.spaceKey);
      const moved = (from - keys.indexOf(row.dataset.spaceKey)) * down * row.offsetHeight;
      if (from >= 0 && moved) row.animate?.([{ transform: `translateY(${moved}px)` }, { transform: 'none' }], SLIDE);
    }
  }, [spaces, pins, sidebarOrder]);

  return (
    <div
      className="spaces-list"
      ref={listRef}
      style={sidebarOrder === 'bottomUp' ? { flexDirection: 'column-reverse', overflowAnchor: 'none' } : undefined}
    >
      <SpaceRow
        icon={<GridIcon size={15} stroke="var(--icon-strong)" />}
        name="All Spaces"
        count={allCount}
        workingCount={allWorkingCount}
        selected={selected === 'all'}
        spaceKey="all"
        onClick={() => onSelect('all')}
        onContextMenu={(e) => e.preventDefault()}
      />
      <SpaceRow
        icon={<StarIcon size={15} fill="var(--amber-deep)" />}
        name="收藏"
        count={favCount}
        workingCount={favWorkingCount}
        selected={selected === 'fav'}
        spaceKey="fav"
        onClick={() => onSelect('fav')}
        onContextMenu={(e) => e.preventDefault()}
      />
      {spaces.map((sp) => {
        const workingCount = sp.workingCount ?? (sp.sessions?.filter((s) => s.state === 'working' || s.status === 'working').length || 0);
        const badgeLabel = multiDevice
          ? formatDeviceBadge(sp.deviceName, { deviceLocal: sp.deviceLocal, deviceUrl: sp.deviceUrl })
          : null;
        const badgeTitle = multiDevice
          ? getDeviceBadgeTitle(sp.deviceName, { deviceUrl: sp.deviceUrl })
          : null;

        return (
          <SpaceRow
            key={sp.key}
            icon={<DirectoryIcon cwd={sp.cwd || ''} />}
            name={sp.name}
            pinned={pins?.includes(sp.cwd)}
            count={sp.count}
            workingCount={workingCount}
            selected={isSameSpaceKey(selected, sp.key)}
            badge={badgeLabel}
            badgeTitle={badgeTitle}
            badgeLocal={sp.deviceLocal}
            spaceKey={sp.key}
            onClick={() => onSelect(sp.key)}
            onContextMenu={(e) => onContextMenu(e, sp.key)}
            onNewAgent={onNewAgent ? () => onNewAgent(sp.key) : undefined}
          />
        );
      })}
    </div>
  );
}
