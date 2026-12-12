import { activeSession, loadDB, readJSON, writeJSON } from './storage.js';
import { siteText } from './messages.js';

// 旧存档的 AES-GCM 信封和口令、恢复码派生。保留现有序列化与派生参数。
const PBKDF2_ITER = 210000;

const ENC_KEY = 'dsh.eckey.v1';
const ENC_VERSION = 1;
function encSaltKey(name, saltHex) { return 'dsh-enc-v1:' + String(name).toLowerCase() + ':' + saltHex; }
// Older installations cache one key by profile name. Ignore a leftover key
// that belongs to another profile, including changes made in a second tab.
export function cachedKey() {
  const rec = readJSON(ENC_KEY, null);
  const uid = activeSession()?.uid;
  const user = uid && loadDB().users[uid];
  if (!rec?.k || !user || rec.name !== user.name.toLowerCase()) return null;
  return rec;
}

async function importKey(raw) {
  if (raw?.length !== 32) return null;
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

const isEnvelope = v => !!(v && typeof v === 'object' && v.e === ENC_VERSION && v.ct && v.iv);
async function encryptSave(obj) {
  const rec = cachedKey();
  if (!rec?.salt) return null;
  const key = await importKey(currentRawKey(rec));
  if (!key) return null;
  var iv = bytes(12);
  var ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, enc(JSON.stringify(obj)));
  return { e: ENC_VERSION, alg: 'A256GCM', kdf: 'PBKDF2-SHA256-' + PBKDF2_ITER, salt: rec.salt || '', iv: b64url(iv), ct: b64url(ct) };
}
async function decryptSave(env2, raw = currentRawKey()) {
  if (!isEnvelope(env2)) return env2;                      // 老数据/明文：原样返回
  const key = await importKey(raw);
  if (!key) return null;                                   // 锁着：让 UI 提示输入口令解锁
  try {
    var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(env2.iv) }, key, fromB64url(env2.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  } catch (e) { console.warn(siteText("arcade.copy.2c74cec3e4b9","[account] 解密失败（换过密码？）"), e); return null; }
}

function b64url(buf) {
  var s = btoa(String.fromCharCode.apply(null, new Uint8Array(buf)));
  return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(str) {
  var s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  var raw = atob(s), out = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function enc(str) { return new TextEncoder().encode(str); }
function bytes(n) { return crypto.getRandomValues(new Uint8Array(n)); }

const KEK_PW = 'dsh-kek-v1:', KEK_RC = 'dsh-rek-v1:', RCV = 'dsh-rcv-v1:';
/** PBKDF2-SHA256(secret, saltStr, 210k) → 32 字节裸密钥 */
async function pbkdf2Raw(secret, saltStr) {
  var base = await crypto.subtle.importKey('raw', enc(secret), 'PBKDF2', false, ['deriveBits']);
  var bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: enc(saltStr), iterations: PBKDF2_ITER, hash: 'SHA-256' }, base, 256);
  return new Uint8Array(bits);
}
function kekRaw(secret, purpose, name, saltHex) { return pbkdf2Raw(secret, purpose + String(name).toLowerCase() + ':' + saltHex); }
async function wrapWith(kekBytes, dekBytes) {
  var kek = await crypto.subtle.importKey('raw', kekBytes, { name: 'AES-GCM' }, false, ['encrypt']);
  var iv = bytes(12);
  var ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, kek, dekBytes);
  return 'v1.' + b64url(iv) + '.' + b64url(ct);
}
async function unwrapWith(kekBytes, str) {
  try {
    var p = String(str || '').split('.');
    if (p.length !== 3 || p[0] !== 'v1') return null;
    var kek = await crypto.subtle.importKey('raw', kekBytes, { name: 'AES-GCM' }, false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(p[1]) }, kek, fromB64url(p[2])));
  } catch (e) { return null; }   // GCM 校验失败 = 密钥不对（口令/恢复码错）
}
/** 恢复码：20 字节随机 → Crockford base32（去掉易混的 I/L/O/U）→ 8 组 4 字符 */
function newRecoveryCode() {
  var A = 'ABCDEFGHJKMNPQRSTVWXYZ0123456789', b = bytes(20), bits = 0, val = 0, out = '';
  for (var i = 0; i < b.length; i++) {
    val = (val << 8) | b[i]; bits += 8;
    while (bits >= 5) { out += A[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += A[(val << (5 - bits)) & 31];
  return out.replace(/(.{4})(?=.)/g, '$1-');
}
/** 归一化：大小写、连字符、I/L→1、O→0、U→V（抄错一个字也能救回来） */
function normCode(c) {
  return String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '')
    .replace(/[ILO]/g, function (m) { return m === 'O' ? '0' : '1'; }).replace(/U/g, 'V');
}
function rcVerifierHex(code, name) { return pbkdf2Raw(normCode(code), RCV + String(name).toLowerCase()).then(toHex); }
export function keyRecord(raw, name, saltHex, version = 2) {
  return { v: version, name: String(name).toLowerCase(), salt: saltHex || '', k: b64url(raw) };
}

function cacheRawKey(raw, name, saltHex, version) {
  return writeJSON(ENC_KEY, keyRecord(raw, name, saltHex, version));
}

function currentRawKey(rec = cachedKey()) {
  if (!rec?.k) return null;
  try {
    const key = fromB64url(rec.k);
    return key.length === 32 ? key : null;
  } catch { return null; }
}

// Derive first, then let the caller verify ownership before caching the result.
// A damaged wrapped key must never trigger a different legacy key.
async function keyFromWrap(pass, name, saltHex, wrap) {
  if (wrap?.pw) {
    const raw = await unwrapWith(await kekRaw(pass, KEK_PW, name, saltHex), wrap.pw);
    return raw?.length === 32 ? { raw, legacy: false } : null;
  }
  const raw = await pbkdf2Raw(pass, encSaltKey(name, saltHex));
  return { raw, legacy: true };
}

async function hashPassword(password, saltB64, iter) {
  var key = await crypto.subtle.importKey('raw', enc(password), 'PBKDF2', false, ['deriveBits']);
  var bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: fromB64url(saltB64), iterations: iter || PBKDF2_ITER, hash: 'SHA-256' }, key, 256);
  return b64url(bits);
}
/** 云后端要的是 hex 形式（服务端只做一次 SHA256(pepper+verifier)，KDF 全在浏览器里跑） */
async function pbkdf2Hex(password, saltHex, iter) {
  var key = await crypto.subtle.importKey('raw', enc(password), 'PBKDF2', false, ['deriveBits']);
  var bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: fromHex(saltHex), iterations: iter || PBKDF2_ITER, hash: 'SHA-256' }, key, 256);
  return [...new Uint8Array(bits)].map(function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
}
function fromHex(s) {
  var out = new Uint8Array(s.length / 2);
  for (var i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}
function toHex(buf) {
  return [...new Uint8Array(buf)].map(function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
}
/** 常数时间比较（防止按字符提前返回） */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export { ENC_KEY, KEK_PW, KEK_RC, PBKDF2_ITER, b64url, bytes, cacheRawKey, currentRawKey, decryptSave, enc, encryptSave, fromB64url, fromHex, hashPassword, isEnvelope, kekRaw, keyFromWrap, newRecoveryCode, normCode, pbkdf2Hex, rcVerifierHex, safeEqual, toHex, unwrapWith, wrapWith };
