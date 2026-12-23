const OPEN_MS = 120;
const CLOSE_MS = 250;
/** While open, re-check without pointer events: a finished menu or drag settles within CHECK + CLOSE. */
const CHECK_MS = 200;

/**
 * Hover peek of the collapsed sidebar.
 *
 * @param {Object} opts
 * @param {() => boolean} opts.canOpen   may it float right now
 * @param {() => boolean} opts.isBusy    something holds it open (menu, dialog, editing, pressed button)
 * @param {() => boolean} opts.isInside  the real pointer is inside the keep region
 * @param {(open: boolean) => void} opts.onChange
 */
export function createSidebarPeek({ canOpen, isBusy, isInside, onChange }) {
  let open = false;
  let disposed = false;
  let timer = null;
  let closing = false;

  const cancel = () => {
    clearTimeout(timer);
    timer = null;
    closing = false;
  };
  const after = (ms, fn) => {
    cancel();
    timer = setTimeout(fn, ms);
    timer?.unref?.();
  };
  const set = (next) => {
    if (open === next) return;
    open = next;
    onChange(next);
  };
  const held = () => isBusy() || isInside();

  const check = () => {
    if (held()) {
      after(CHECK_MS, check);
    } else if (!closing) {
      after(CLOSE_MS, () => {
        if (held()) after(CHECK_MS, check);
        else { cancel(); set(false); }
      });
      closing = true;
    }
  };

  return {
    get open() { return open; },
    hover(on) {
      if (disposed) return;
      if (open) check();
      else if (!on) cancel();
      else {
        after(OPEN_MS, () => {
          cancel();
          if (!canOpen()) return;
          set(true);
          if (open && !disposed) check();
        });
      }
    },
    moved() {
      if (open && !disposed) check();
    },
    close() {
      cancel();
      if (!disposed) set(false);
    },
    dispose() {
      cancel();
      disposed = true;
    },
  };
}
