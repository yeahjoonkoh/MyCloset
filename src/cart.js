// Demo shopping cart (public/garments/cart.json): every item is a product (t-shirt, hoodie, trousers,
// shorts) made from a base garment JSON with its own name, colour, fit type, price and a size-chart
// delta. buildItemGarment() returns a complete garment JSON (the base's schema) that Garment.setData() can wear.

const round1 = (x) => Math.round(x * 10) / 10;

/** Darker shade for the inside of the garment. */
function shade(hex, k = 0.78) {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v * k));
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** Garment JSON for one cart item (the base is not modified). */
export function buildItemGarment(base, item) {
  const g = structuredClone(base);
  g.id = `${base.id}--${item.id}`;
  g.name = item.name;
  g.fitType = item.fitType ?? base.fitType;
  g.color = item.color ?? base.color;
  g.insideColor = shade(g.color);
  for (const [key, d] of Object.entries(item.delta ?? {})) {
    if (key.startsWith('pattern.')) {
      const k = key.slice(8);
      const v = g.pattern?.[k];
      if (typeof v === 'number') g.pattern[k] = round1(v + d);
      else if (v && typeof v === 'object') for (const s of Object.keys(v)) v[s] = round1(v[s] + d);
      else throw new Error(`cart item ${item.id}: unknown pattern parameter ${k}`);
    } else {
      // a measurement some sizes / types do not have (shorts: no knee) is left out there; a key no size has is an error
      if (!g.sizes.some((s) => typeof s[key] === 'number')) throw new Error(`cart item ${item.id}: unknown size measurement ${key}`);
      for (const s of g.sizes) if (typeof s[key] === 'number') s[key] = round1(s[key] + d);
    }
  }
  if (item.recommendMinEase) Object.assign(g.fit.recommend.minEase, item.recommendMinEase);
  if (item.size && g.sizes.some((s) => s.id === item.size)) g.defaultSize = item.size;
  return g;
}

/** Load cart.json and its base garments; resolves to { currency, items: [{ ...item, garment }] }. */
export async function loadCart(loadJson, base) {
  const cart = await loadJson('garments/cart.json', base);
  const bases = new Map();
  for (const it of cart.items) if (!bases.has(it.base)) bases.set(it.base, await loadJson(`garments/${it.base}`, base));
  return { currency: cart.currency ?? 'USD', items: cart.items.map((it) => ({ ...it, garment: buildItemGarment(bases.get(it.base), it) })) };
}
