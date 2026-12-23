/** 内联 SVG 图标（UI-SPEC §9）。viewBox 24×24，size/strokeWidth 由调用方给。 */

function Ico({ size = 24, strokeWidth = 1.8, stroke = 'currentColor', fill = 'none', children, ...rest }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={fill}
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: 'none' }}
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

export function SidebarIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <line x1="9" y1="4" x2="9" y2="20" />
    </Ico>
  );
}

export function SearchIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <circle cx="11" cy="11" r="7" />
      <line x1="21" y1="21" x2="16.5" y2="16.5" />
    </Ico>
  );
}

export function SunIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </Ico>
  );
}

export function MoonIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </Ico>
  );
}

export function ChevronDown(p) {
  return (
    <Ico strokeWidth={2.2} {...p}>
      <polyline points="6 9 12 15 18 9" />
    </Ico>
  );
}

export function FolderIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2Z" />
    </Ico>
  );
}

export function GitBranchIcon(p) {
  return (
    <Ico strokeWidth={2} {...p}>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="8" r="2" />
      <path d="M6 7v10M6 12h3c4 0 7-1.8 7-4" />
    </Ico>
  );
}

export function GridIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </Ico>
  );
}

export function StarIcon({ fill = 'currentColor', ...p }) {
  return (
    <Ico fill={fill} stroke="none" strokeWidth={0} {...p}>
      <polygon points="12 2 15 8.5 22 9.3 17 14 18.2 21 12 17.5 5.8 21 7 14 2 9.3 9 8.5" />
    </Ico>
  );
}

export function StarOutline(p) {
  return (
    <Ico fill="none" strokeWidth={1.9} {...p}>
      <polygon points="12 2 15 8.5 22 9.3 17 14 18.2 21 12 17.5 5.8 21 7 14 2 9.3 9 8.5" />
    </Ico>
  );
}

export function LayersIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <polygon points="12 2 2 7 12 12 22 7 12 2" />
      <polyline points="2 17 12 22 22 17" />
      <polyline points="2 12 12 17 22 12" />
    </Ico>
  );
}

export function MonitorIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <rect x="2" y="4" width="20" height="13" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </Ico>
  );
}

export function QrIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <path d="M14 14h3v3h-3zm5 0h2v2h-2zm-5 5h2v2h-2zm5-2h2v4h-2z" />
    </Ico>
  );
}

export function GearIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </Ico>
  );
}

export function CheckIcon(p) {
  return (
    <Ico strokeWidth={2.2} {...p}>
      <polyline points="20 6 9 17 4 12" />
    </Ico>
  );
}

export function XIcon(p) {
  return (
    <Ico strokeWidth={2} {...p}>
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </Ico>
  );
}

export function PlusIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </Ico>
  );
}

export function SplitIcon(p) {
  return (
    <Ico strokeWidth={1.9} {...p}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="12" y1="4" x2="12" y2="20" />
    </Ico>
  );
}

export function CloseLeftIcon(p) {
  return (
    <Ico strokeWidth={1.9} {...p}>
      <line x1="5" y1="4" x2="5" y2="20" />
      <path d="M19 12H9m0 0 4-4m-4 4 4 4" />
    </Ico>
  );
}

export function CloseRightIcon(p) {
  return (
    <Ico strokeWidth={1.9} {...p}>
      <line x1="19" y1="4" x2="19" y2="20" />
      <path d="M5 12h10m0 0-4-4m4 4-4 4" />
    </Ico>
  );
}

export function TerminalIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </Ico>
  );
}

export function ArrowUpIcon(p) {
  return (
    <Ico strokeWidth={2} {...p}>
      <path d="M12 19V5m0 0-6 6m6-6 6 6" />
    </Ico>
  );
}

export function PinIcon(p) {
  return (
    <Ico strokeWidth={1.9} {...p}>
      <line x1="12" y1="17" x2="12" y2="22" />
      <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.89A2 2 0 0 1 15 10.77V5h1a1 1 0 0 0 0-2H8a1 1 0 0 0 0 2h1v5.77a2 2 0 0 1-1.11 1.79l-1.78.89A2 2 0 0 0 5 15.24Z" />
    </Ico>
  );
}

export function ReflowIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" y1="3" x2="14" y2="10" />
      <line x1="3" y1="21" x2="10" y2="14" />
    </Ico>
  );
}

export function EditIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
    </Ico>
  );
}

export function TrashIcon(p) {
  return (
    <Ico strokeWidth={1.8} {...p}>
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <line x1="10" y1="11" x2="10" y2="17" />
      <line x1="14" y1="11" x2="14" y2="17" />
    </Ico>
  );
}

export function MoreIcon(p) {
  return (
    <Ico strokeWidth={2.6} {...p}>
      <path d="M5 12h.01M12 12h.01M19 12h.01" />
    </Ico>
  );
}

export function PaperclipIcon(p) {
  return (
    <Ico {...p}>
      <path d="M20 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />
    </Ico>
  );
}

export function StopIcon(p) {
  return (
    <Ico stroke="none" fill="currentColor" {...p}>
      <rect x="6" y="6" width="12" height="12" rx="2.5" />
    </Ico>
  );
}
