import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './service.js';

export const ROLES = ['caja', 'cocina', 'camarero'];
const DEV_PINS = { caja: '1111', cocina: '2222', camarero: '3333' };
const TTL_MS = 1000 * 60 * 60 * 16; // un turno largo

export function createAuth(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const pins = {};
  for (const role of ROLES) {
    const pin = env[`${role.toUpperCase()}_PIN`];
    if (!pin && production) throw new Error(`Falta ${role.toUpperCase()}_PIN en producción`);
    pins[role] = pin || DEV_PINS[role];
  }
  if (!env.SESSION_SECRET && production) throw new Error('Falta SESSION_SECRET en producción');
  const secret = env.SESSION_SECRET || randomBytes(32).toString('hex');
  const usingDevPins = ROLES.some((r) => !env[`${r.toUpperCase()}_PIN`]);

  const sign = (payload) => createHmac('sha256', secret).update(payload).digest('base64url');
  const safeEq = (a, b) => {
    const A = Buffer.from(String(a));
    const B = Buffer.from(String(b));
    return A.length === B.length && timingSafeEqual(A, B);
  };

  return {
    usingDevPins,
    login(role, pin) {
      if (!ROLES.includes(role) || !safeEq(pin, pins[role])) throw new HttpError(401, 'PIN incorrecto');
      const payload = `${role}.${Date.now() + TTL_MS}`;
      return `${payload}.${sign(payload)}`;
    },
    /** Devuelve el rol si el token es válido, o null. */
    verify(token) {
      const parts = String(token || '').split('.');
      if (parts.length !== 3) return null;
      const [role, exp, sig] = parts;
      if (!ROLES.includes(role) || !safeEq(sig, sign(`${role}.${exp}`))) return null;
      if (Number(exp) < Date.now()) return null;
      return role;
    },
  };
}
