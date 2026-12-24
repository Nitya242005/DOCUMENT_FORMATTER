import { el } from '../utils/format.js';

const ICONS = { error: '!', warning: '!', success: '✓', info: 'i' };
const AUTO_DISMISS_MS = { success: 5000, info: 9000 };
const MAX_VISIBLE_ITEMS = 5;
const MAX_NOTICES = 6;

/** Dismissible messages shown under the drop zone. */
export function createNotices(container) {
  function add({ type = 'info', title, items = [] }) {
    const body = el('div', {}, [el('div', { className: 'notice-title', text: title })]);
    if (items.length) {
      const list = el('ul', {}, items.slice(0, MAX_VISIBLE_ITEMS).map((t) => el('li', { text: t })));
      body.append(list);
      if (items.length > MAX_VISIBLE_ITEMS) {
        const rest = el('ul', {}, items.slice(MAX_VISIBLE_ITEMS).map((t) => el('li', { text: t })));
        body.append(el('details', {}, [el('summary', { text: `Show ${items.length - MAX_VISIBLE_ITEMS} more` }), rest]));
      }
    }
    const notice = el('div', { className: `notice notice-${type}`, role: type === 'error' ? 'alert' : 'status' }, [
      el('span', { className: 'notice-icon', 'aria-hidden': 'true', text: ICONS[type] ?? 'i' }),
      body,
      el('button', { type: 'button', className: 'notice-close', 'aria-label': 'Dismiss message', text: '×', onclick: () => notice.remove() }),
    ]);
    container.prepend(notice);
    while (container.children.length > MAX_NOTICES) container.lastElementChild.remove();
    if (AUTO_DISMISS_MS[type]) setTimeout(() => notice.remove(), AUTO_DISMISS_MS[type]);
    return notice;
  }
  const clear = () => container.replaceChildren();
  return { add, clear };
}
