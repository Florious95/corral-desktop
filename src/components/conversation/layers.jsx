import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import '../chrome/chrome.css';

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
const layers = []; // open popovers and dialogs, topmost last

/** Escape closes only the topmost layer, Tab stays inside it, and focus returns to where it was. */
function useLayer(ref, onEscape) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    const opener = document.activeElement;
    const layer = {};
    layers.push(layer);
    const root = ref.current;
    if (!root.contains(document.activeElement)) (root.querySelector('[data-autofocus]') ?? root).focus();
    const onKey = (e) => {
      if (layers.at(-1) !== layer || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        escape.current?.();
      } else if (e.key === 'Tab') {
        const stops = [...root.querySelectorAll(FOCUSABLE)];
        const at = stops.indexOf(document.activeElement);
        if (at < 0 || (e.shiftKey ? at === 0 : at === stops.length - 1)) {
          e.preventDefault();
          (e.shiftKey ? stops.at(-1) : stops[0])?.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      layers.splice(layers.indexOf(layer), 1);
      if (opener?.isConnected && (document.activeElement === document.body || root.contains(document.activeElement))) opener.focus();
    };
  }, [ref]);
}

/** React events of a portal bubble through the pane that opened it; they are none of its business. */
const contained = {
  onMouseDown: (e) => e.stopPropagation(),
  onContextMenu: (e) => { e.stopPropagation(); if (!e.target.closest('input, textarea')) e.preventDefault(); },
};

export function Dialog({ label, className = '', role = 'dialog', style, onClose, children }) {
  const ref = useRef(null);
  useLayer(ref, onClose);
  return createPortal(
    <div {...contained}>
      <div className="chr-scrim" />
      <div className="chr-dialog-pos">
        <div ref={ref} className={`chr-dialog cv-dialog ${className}`} role={role} aria-modal="true" aria-label={label} tabIndex={-1} style={style}>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A card below its anchor, sharing its left (`start`) or right edge, kept inside the window. */
export function Popover({ anchor, align = 'end', label, className = '', role = 'dialog', onClose, children }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = ref.current;
      setPos({
        left: Math.max(8, Math.min(align === 'start' ? a.left : a.right - width, window.innerWidth - width - 8)),
        top: Math.max(8, Math.min(a.bottom + 6, window.innerHeight - height - 8)),
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(ref.current);
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [anchor, align]);
  useLayer(ref, onClose);
  return createPortal(
    <div {...contained}>
      <div className="cm-overlay" onClick={onClose} />
      <div ref={ref} className={`cm ${className}`} role={role} aria-label={label} tabIndex={-1} style={pos}>{children}</div>
    </div>,
    document.body,
  );
}
