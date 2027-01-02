import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import './chrome.css';

/**
 * 单条 Toast（UI-SPEC §4.6）。message 非空即显示，2500ms 后回调 onDone；不排队，新消息覆盖旧的。
 * @param {Object} props
 * @param {string|null} props.message
 * @param {*}           [props.stamp]  每条提示各不相同；文字相同的新提示靠它重新计时
 * @param {() => void}  props.onDone
 * @param {number}      [props.duration=2500]
 */
export default function Toast({ message, stamp, onDone, duration = 2500 }) {
  // onDone 多半是行内箭头函数，进依赖会每次渲染都重置定时器，走 ref。
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => {
      doneRef.current?.();
    }, duration || 2500);
    return () => clearTimeout(t);
  }, [message, stamp, duration]);

  // 提示不接收点击，CSS 无从让它决定指针样式：按最近的鼠标位置判断是否在它范围内。
  const posRef = useRef(null);
  const pointer = useRef(null);
  const syncCursor = () => {
    const r = posRef.current?.getBoundingClientRect();
    const p = pointer.current;
    document.documentElement.classList.toggle('is-under-toast',
      Boolean(r && p && p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom));
  };
  useEffect(() => {
    const track = (e) => {
      pointer.current = { x: e.clientX, y: e.clientY };
      syncCursor();
    };
    // 指针不动时没有 pointermove：界面在它下面出现只有 pointerover，直接按下只有 pointerdown。
    const types = ['pointerover', 'pointermove', 'pointerdown'];
    for (const type of types) window.addEventListener(type, track, { capture: true, passive: true });
    return () => { for (const type of types) window.removeEventListener(type, track, { capture: true }); };
  }, []);
  useLayoutEffect(() => {
    syncCursor();
    return () => document.documentElement.classList.remove('is-under-toast');
  }, [message]);

  if (!message) return null;

  return createPortal(
    <div className="toast-pos" ref={posRef}>
      <div className="toast" role="status">
        {message}
      </div>
    </div>,
    document.body,
  );
}
