type Box = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;

/** 以头像中心为原点，计算气泡可以向左右各延伸多少像素。 */
export function bubbleSpace(avatar: Box, others: Box[], table: Box, compact: boolean, pot?: Box) {
  const center = (box: Box) => (box.left + box.right) / 2;
  const x = center(avatar);
  let left = table.left;
  let right = table.right;

  // 按两行文字或紧凑模式的一行文字加箭头间距预留高度。
  const gap = 11;
  const height = compact ? 24 : 46;
  const top = avatar.top - height - gap;
  for (const other of pot ? [...others, pot] : others) {
    const dx = center(other) - x;
    if (dx === 0) continue;
    if (other !== pot && Math.abs(other.top - avatar.top) < height + 4) {
      // 同排玩家各用一半空间。
      if (dx < 0) left = Math.max(left, x + dx / 2);
      else right = Math.min(right, x + dx / 2);
    }
    if (other.bottom > top && other.top < avatar.top - gap) {
      // 给上一排头像及底池留出空间。
      if (dx < 0) left = Math.max(left, other.right);
      else right = Math.min(right, other.left);
    }
  }
  // 留出 6px 间隔，同时保证箭头不落在圆角上。
  return { left: Math.max(18, x - left - 6), right: Math.max(18, right - x - 6) };
}
