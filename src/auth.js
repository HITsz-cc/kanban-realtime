/**
 * 认证：scrypt 密码哈希 + HS256 JWT（基于 node:crypto 自行实现，不引入额外依赖）。
 */
import crypto from 'node:crypto';
import { ApiError } from './errors.js';

const TOKEN_TTL_SECONDS = 7 * 24 * 3600;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [algo, saltHex, hashHex] = String(stored).split('$');
  if (algo !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return expected.length > 0 && crypto.timingSafeEqual(expected, actual);
}

const b64url = (data) => Buffer.from(data).toString('base64url');
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

export function signToken(userId, secret) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ sub: userId, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS }));
  return `${header}.${payload}.${hmac(secret, `${header}.${payload}`)}`;
}

/** 校验签名与有效期，返回 payload 或 null。任何异常都视为无效令牌。 */
export function verifyToken(token, secret) {
  try {
    const [header, payload, signature] = String(token).split('.');
    if (!header || !payload || !signature) return null;
    const expected = Buffer.from(hmac(secret, `${header}.${payload}`));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (typeof data.sub !== 'number' || data.exp <= Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

export function requireAuth(secret) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = verifyToken(token, secret);
    if (!payload) return next(new ApiError(401, 'UNAUTHORIZED', '登录已失效，请重新登录'));
    req.user = { id: payload.sub };
    next();
  };
}
