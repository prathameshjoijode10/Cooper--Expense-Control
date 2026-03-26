function normalizeMoneyInput(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value.toFixed(2);
  }
  const s = String(value).trim();
  if (!s) return null;
  return s;
}

function toPaise(value) {
  const s = normalizeMoneyInput(value);
  if (s === null) return null;

  // Allow "123", "123.", "123.4", "123.45"
  const m = s.match(/^(-?)(\d+)(?:\.(\d{0,2}))?$/);
  if (!m) return null;

  const sign = m[1] === '-' ? -1 : 1;
  const rupees = Number(m[2]);
  const fracRaw = m[3] || '';
  const frac = Number((fracRaw + '00').slice(0, 2));
  const paise = rupees * 100 + frac;
  return sign * paise;
}

function fromPaise(paise) {
  const n = Number(paise || 0);
  const sign = n < 0 ? -1 : 1;
  const abs = Math.abs(n);
  const rupees = Math.floor(abs / 100);
  const frac = abs % 100;
  const str = `${rupees}.${String(frac).padStart(2, '0')}`;
  return sign < 0 ? `-${str}` : str;
}

function fromPaiseNumber(paise) {
  return Number(fromPaise(paise));
}

module.exports = { toPaise, fromPaise, fromPaiseNumber };
