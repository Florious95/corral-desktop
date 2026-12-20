export function normalizeOrder(value) {
  return value === 'bottomUp' ? 'bottomUp' : 'topDown';
}

export function orderRows(rows, order) {
  const copy = rows.slice();
  return order === 'bottomUp' ? copy.reverse() : copy;
}

export function keepBottomDistance({ scrollTop, scrollHeight, clientHeight }, nextScrollHeight) {
  const distance = scrollHeight - clientHeight - scrollTop;
  const maxTop = nextScrollHeight - clientHeight;
  return Math.max(0, Math.min(maxTop, maxTop - distance));
}
