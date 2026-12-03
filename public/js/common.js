// Utilidades compartidas por todas las pantallas.
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function money(cents, currency = 'eur', locale = 'es-ES') {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100);
}

export function time(iso, withSeconds = false) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}) });
}

export function minutesSince(iso) {
  return iso ? Math.floor((Date.now() - new Date(iso)) / 60000) : 0;
}

export async function api(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const storage = {
  get(key, fallback = null) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {}
  },
};

export function toast(message, kind = 'info', ms = 6000) {
  let box = $('#toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toasts';
    box.setAttribute('aria-live', 'polite');
    document.body.append(box);
  }
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  box.append(el);
  setTimeout(() => el.remove(), ms);
}

let audioCtx;
/** Pitido de aviso (los navegadores lo permiten tras la primera interacción). */
export function beep(times = 2) {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    for (let i = 0; i < times; i++) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.frequency.value = 880;
      osc.connect(gain).connect(audioCtx.destination);
      const t = audioCtx.currentTime + i * 0.35;
      gain.gain.setValueAtTime(0.25, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
      osc.start(t);
      osc.stop(t + 0.3);
    }
  } catch {}
}

export function vibrate() {
  try {
    navigator.vibrate?.([200, 100, 200]);
  } catch {}
}

/**
 * Acceso del personal con PIN. Devuelve el token guardado o muestra el formulario.
 * `onReady(token)` se llama cuando hay una sesión válida.
 */
export function staffLogin(role, title, onReady) {
  const key = `staff:${role}`;
  const saved = storage.get(key);
  if (saved && saved.exp > Date.now()) return onReady(saved.token, logout);

  const root = $('#app');
  root.innerHTML = `
    <form class="login card" autocomplete="off">
      <h1>${esc(title)}</h1>
      <label>PIN <input name="pin" type="password" inputmode="numeric" autofocus required></label>
      <button class="btn btn-primary" type="submit">Entrar</button>
      <p class="error" hidden></p>
    </form>`;
  $('form', root).addEventListener('submit', async (e) => {
    e.preventDefault();
    const pin = e.target.pin.value;
    try {
      const { token } = await api('/api/staff/login', { method: 'POST', body: { role, pin } });
      storage.set(key, { token, exp: Date.now() + 15 * 3600 * 1000 });
      onReady(token, logout);
    } catch (err) {
      const p = $('.error', root);
      p.hidden = false;
      p.textContent = err.message;
    }
  });

  function logout() {
    storage.remove(key);
    location.reload();
  }
}

export function staffLogoutOn401(role) {
  return (err) => {
    if (err.status === 401) {
      storage.remove(`staff:${role}`);
      location.reload();
    } else {
      toast(err.message, 'error');
    }
  };
}

export const KITCHEN_LABEL = {
  waiting_payment: 'Esperando pago',
  new: 'Nueva',
  preparing: 'En preparación',
  ready: 'Lista',
  delivered: 'Entregada',
  cancelled: 'Cancelada',
};
export const PAYMENT_LABEL = { awaiting_payment: 'Pendiente', paid: 'Pagado', cancelled: 'Cancelado' };
export const METHOD_LABEL = { card: 'Tarjeta', cash: 'Efectivo' };
