/** Pi's six native bottom regions in regular mode: pending, status, above, editor, below, footer. */
export type BottomSlice = { rows: readonly string[]; start: number; sourceHeight: number; prefix?: number };

export function fitBottom(regions: readonly (readonly string[])[], height: number, cursorMarker: string, editorStatusRows = 0, selectedTask = -1): BottomSlice[] {
  const budgets = regions.map((rows) => rows.length);
  if (budgets.reduce((sum, count) => sum + count, 0) > height) {
    budgets.fill(0);
    let remaining = height;
    const editorMinimum = regions[3].length ? 1 : 0;
    budgets[5] = Math.min(regions[5].length, Math.max(0, remaining - editorMinimum));
    remaining -= budgets[5];
    // Keep a pending line on tiny screens. At normal sizes, preserve the
    // editor's padding and working line before allocating the queue.
    const panel = Math.min(regions[3].length, editorStatusRows + 3);
    const editorPriority = remaining >= panel + Number(regions[0].length > 0)
      ? panel : Math.min(regions[3].length, editorStatusRows ? 2 : 1);
    budgets[0] = Math.min(regions[0].length, Math.max(0, remaining - editorPriority));
    remaining -= budgets[0];
    budgets[3] = Math.min(regions[3].length, remaining);
    remaining -= budgets[3];
    for (const index of selectedTask >= 0 ? [4, 1, 2] : [1, 2, 4]) {
      budgets[index] = Math.min(regions[index].length, remaining);
      remaining -= budgets[index];
    }
  }
  return regions.map((rows, index) => {
    const count = budgets[index];
    // A playing entry can temporarily leave less space than the widget
    // requested. Keep its selection visible and preserve native mouse offsets.
    if (index === 4 && count > 0 && selectedTask >= count) {
      const prefix = count > 1 ? 1 : 0;
      const start = selectedTask + 1 - (count - prefix);
      return { rows: [...rows.slice(0, prefix), ...rows.slice(start, selectedTask + 1)], start, sourceHeight: rows.length, prefix };
    }
    const caret = index === 3 ? rows.findIndex((row) => row.includes(cursorMarker)) : -1;
    const prefix = index === 3 && editorStatusRows > 0 && count > 1 && count < rows.length
      ? (count >= editorStatusRows + 3 ? editorStatusRows : 1) : 0;
    if (prefix) {
      const tailCount = count - prefix;
      const start = Math.max(editorStatusRows, Math.min(rows.length - tailCount, caret - Math.floor((tailCount - 1) / 2)));
      return { rows: [...rows.slice(0, prefix), ...rows.slice(start, start + tailCount)], start, sourceHeight: rows.length, prefix };
    }
    const start = index === 0 && count < rows.length
      ? Math.max(0, rows.length - 1 - count)
      : caret >= 0
      ? Math.max(0, Math.min(rows.length - count, caret - Math.floor((count - 1) / 2)))
      : index === 4 ? 0 : Math.max(0, rows.length - count);
    return { rows: count === rows.length ? rows : rows.slice(start, start + count), start, sourceHeight: rows.length };
  });
}
