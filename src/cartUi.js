// Cart tab (step 2): the demo cart's t-shirts as cards with a "Try on" button; the worn item is
// marked. Holds no state besides what it shows; picks go through onTry(item).

import { el, ICONS } from './ui.js';
import { teeThumb, fitLabel } from './garmentUi.js';

/**
 * @param {HTMLElement} slot  panel.cartSlot
 * @param {{ currency: string, items: object[] }} cart
 * @param {{ onTry(item) }} h
 */
export function createCart(slot, cart, h) {
  const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: cart.currency });
  const cards = new Map();
  const list = el('div', { className: 'cart-list' });
  const sizeEls = new Map();
  for (const it of cart.items) {
    const size = el('span', { className: 'chip' });
    sizeEls.set(it.id, size);
    const btn = el('button', { type: 'button', className: 'btn primary sm try' });
    btn.addEventListener('click', () => h.onTry(it));
    const card = el('article', { className: 'cart-item' }, [
      teeThumb(it.color, it.garment?.type),
      el('div', { className: 'ci-text' }, [
        el('div', { className: 'ci-name', textContent: it.name }),
        el('div', { className: 'ci-sub', textContent: `${it.colorName} · ${fitLabel(it.fitType)}` }),
        el('div', { className: 'ci-meta' }, [size, typeof it.price === 'number' ? el('span', { className: 'ci-price', textContent: money.format(it.price) }) : null]),
      ]),
      btn,
    ]);
    cards.set(it.id, { card, btn });
    list.append(card);
  }
  const total = el('span', { className: 'cart-total' });
  slot.replaceChildren(
    el('div', { className: 'tp-scroll' }, [
      el('div', { className: 'section-title' }, [el('span', { textContent: 'Your cart' }), el('span', { className: 'section-hint', textContent: 'demo' })]),
      el('p', { className: 'muted small', textContent: 'Try each piece on your avatar before you buy. Only the finished drape is shown.' }),
      list,
    ]),
    el('div', { className: 'tp-foot cart-foot' }, [el('span', { className: 'muted small', textContent: `${cart.items.length} item${cart.items.length === 1 ? '' : 's'}` }), total]),
  );
  const api = {
    /** sizes: item id -> size in the cart; worn: item id or null */
    set({ sizes, worn }) {
      let sum = 0, priced = 0;
      for (const it of cart.items) {
        sizeEls.get(it.id).textContent = `Size ${sizes[it.id]}`;
        const { card, btn } = cards.get(it.id);
        const on = it.id === worn;
        card.classList.toggle('worn', on);
        btn.replaceChildren(...(on ? [Object.assign(el('span', { className: 'ic', ariaHidden: 'true' }), { innerHTML: ICONS.check }), el('span', { textContent: 'Wearing' })] : [el('span', { textContent: 'Try on' })]));
        btn.classList.toggle('primary', !on);
        btn.classList.toggle('secondary', on);
        btn.ariaLabel = on ? `${it.name} (${it.colorName}): wearing, show the fit` : `Try on ${it.name} (${it.colorName})`;
        if (typeof it.price === 'number') { sum += it.price; priced++; }
      }
      total.replaceChildren(...(priced ? [el('span', { className: 'muted small', textContent: 'Subtotal ' }), el('b', { textContent: money.format(sum) })] : []));
    },
  };
  return api;
}
