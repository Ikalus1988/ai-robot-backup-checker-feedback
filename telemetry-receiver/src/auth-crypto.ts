/**
 * 账号认证与离线许可密码学工具（纯 WebCrypto，零 Node 依赖）
 *
 * - OTP 哈希：HMAC-SHA256 hex（绝不存明文）
 * - Access Token 哈希：SHA-256 hex（绝不存明文）
 * - 离线许可 offline_lease：ECDSA P-256 + SHA-256，IEEE P1363 64 字节 r||s，base64url（无 padding）
 * - 验签公钥导出：65 字节未压缩 SEC1 点 (0x04 || X(32) || Y(32)) 的 base64url（无 padding）
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function randomHex(byteLength: number): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

/** u_ + 12 位 hex */
export function generateUserId(): string {
  return `u_${randomHex(6)}`;
}

/** 6 位加密随机数字验证码（拒绝采样，无模偏差） */
export function generateOtpCode(): string {
  const limit = 4_294_000_000; // floor(2^32 / 1_000_000) * 1_000_000
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return String(buf[0] % 1_000_000).padStart(6, "0");
    }
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

export interface LeasePayload {
  v: 1;
  kid: string;
  uid: string;
  email: string;
  did: string;
  iat: number;
  exp: number;
  grace_days: number;
}

interface ParsedP256Jwk {
  kty: string;
  crv: string;
  x: string;
  y: string;
  d: string;
}

function parseSigningKeyJwk(raw: string): ParsedP256Jwk {
  let jwk: unknown;
  try {
    jwk = JSON.parse(raw);
  } catch {
    throw new Error("LEASE_SIGNING_KEY is not valid JSON JWK");
  }
  if (!jwk || typeof jwk !== "object") {
    throw new Error("LEASE_SIGNING_KEY must be a JWK object");
  }
  const k = jwk as Record<string, unknown>;
  if (k.kty !== "EC" || k.crv !== "P-256" || typeof k.x !== "string" || typeof k.y !== "string" || typeof k.d !== "string") {
    throw new Error("LEASE_SIGNING_KEY must be an EC P-256 private JWK with x, y, d");
  }
  return { kty: "EC", crv: "P-256", x: k.x, y: k.y, d: k.d };
}

function pad32(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 32) return bytes;
  if (bytes.length > 32) {
    throw new Error(`Invalid P-256 coordinate length: ${bytes.length}`);
  }
  const out = new Uint8Array(32);
  out.set(bytes, 32 - bytes.length);
  return out;
}

/**
 * 从 LEASE_SIGNING_KEY (P-256 JWK JSON) 导出 65 字节未压缩 SEC1 公钥 (0x04 || X(32) || Y(32)) 的 base64url（无 padding）。
 * 不含任何私钥信息，可安全暴露给客户端与 /healthz。
 */
export function deriveLeasePublicKeyB64Url(signingKeyJwkJson: string): string {
  const jwk = parseSigningKeyJwk(signingKeyJwkJson);
  const x = pad32(base64UrlDecode(jwk.x));
  const y = pad32(base64UrlDecode(jwk.y));
  const sec1 = new Uint8Array(65);
  sec1[0] = 0x04;
  sec1.set(x, 1);
  sec1.set(y, 33);
  return base64UrlEncode(sec1);
}

/**
 * 签发离线许可 offline_lease = "<payload_b64url>.<sig_b64url>"
 * 对 payload_b64url 的 ASCII 字节直接 ECDSA P-256 + SHA-256 签名，输出 IEEE P1363 64 字节 r||s。
 */
export async function signOfflineLease(
  signingKeyJwkJson: string,
  payload: LeasePayload,
): Promise<string> {
  const jwk = parseSigningKeyJwk(signingKeyJwkJson);
  const privKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const payloadJson = JSON.stringify(payload);
  const payloadB64Url = base64UrlEncode(enc.encode(payloadJson));
  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privKey,
    enc.encode(payloadB64Url),
  );
  const sigBytes = new Uint8Array(sigBuf);
  if (sigBytes.length !== 64) {
    throw new Error(`Unexpected ECDSA P-256 signature length: ${sigBytes.length}`);
  }
  return `${payloadB64Url}.${base64UrlEncode(sigBytes)}`;
}

/**
 * 使用 65 字节未压缩 SEC1 base64url 公钥验签 offline_lease（测试与自检用）。
 */
export async function verifyOfflineLease(
  lease: string,
  sec1PubkeyB64Url: string,
): Promise<{ valid: true; payload: LeasePayload } | { valid: false; reason: string }> {
  const parts = lease.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: "malformed_lease" };
  }
  const [payloadB64Url, sigB64Url] = parts;
  let pubBytes: Uint8Array;
  let sigBytes: Uint8Array;
  try {
    pubBytes = base64UrlDecode(sec1PubkeyB64Url);
    sigBytes = base64UrlDecode(sigB64Url);
  } catch {
    return { valid: false, reason: "invalid_base64url" };
  }
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    return { valid: false, reason: "invalid_pubkey_sec1" };
  }
  if (sigBytes.length !== 64) {
    return { valid: false, reason: "invalid_sig_length" };
  }
  const pubKey = await crypto.subtle.importKey(
    "raw",
    pubBytes as unknown as BufferSource,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    pubKey,
    sigBytes as unknown as BufferSource,
    enc.encode(payloadB64Url),
  );
  if (!ok) return { valid: false, reason: "signature_mismatch" };
  try {
    const payload = JSON.parse(dec.decode(base64UrlDecode(payloadB64Url))) as LeasePayload;
    return { valid: true, payload };
  } catch {
    return { valid: false, reason: "invalid_payload_json" };
  }
}
