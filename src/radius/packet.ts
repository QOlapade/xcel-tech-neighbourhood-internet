// RADIUS wire format (P2-DEV-08): RFC 2865 (Access-Request / Accept / Reject), RFC 2866
// (Accounting-Request / Response), RFC 5176 (Disconnect-Request / ACK / NAK, CoA-Request /
// ACK / NAK) and RFC 3579 Message-Authenticator, with standard and vendor-specific (VSA)
// attributes. Pure functions over Buffers: no sockets, no clock, no randomness except the
// Access-Request authenticator (injectable for deterministic tests).
//
// Authenticators:
//   * Access-Request:          16 random octets (Request Authenticator).
//   * Accounting / CoA / Disconnect requests:
//                              MD5(Code + Identifier + Length + 16 zero octets + Attributes + Secret).
//   * Every response:          MD5(Code + Identifier + Length + Request Authenticator + Attributes + Secret).
//   * Message-Authenticator:   HMAC-MD5(secret, packet with the attribute zeroed); in a response
//                              the Request Authenticator is in the authenticator field (RFC 3579 3.2),
//                              in a CoA / Disconnect request the authenticator field is zero (RFC 5176 3.3).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const RadiusCode = {
  AccessRequest: 1,
  AccessAccept: 2,
  AccessReject: 3,
  AccountingRequest: 4,
  AccountingResponse: 5,
  AccessChallenge: 11,
  DisconnectRequest: 40,
  DisconnectACK: 41,
  DisconnectNAK: 42,
  CoARequest: 43,
  CoAACK: 44,
  CoANAK: 45,
} as const;
export type RadiusCodeNumber = (typeof RadiusCode)[keyof typeof RadiusCode];

export const CODE_NAMES: Readonly<Record<number, string>> = {
  1: "Access-Request", 2: "Access-Accept", 3: "Access-Reject", 4: "Accounting-Request", 5: "Accounting-Response",
  11: "Access-Challenge", 40: "Disconnect-Request", 41: "Disconnect-ACK", 42: "Disconnect-NAK",
  43: "CoA-Request", 44: "CoA-ACK", 45: "CoA-NAK",
};

/** Acct-Status-Type values (RFC 2866 5.1). */
export const AcctStatusType = { Start: 1, Stop: 2, InterimUpdate: 3, AccountingOn: 7, AccountingOff: 8 } as const;

/** Error-Cause values used here (RFC 5176 3.5). */
export const ErrorCause = {
  ResidualSessionContextRemoved: 201,
  UnsupportedAttribute: 401,
  MissingAttribute: 402,
  NasIdentificationMismatch: 403,
  InvalidRequest: 404,
  SessionContextNotFound: 503,
  RequestNotRoutable: 502,
} as const;

export const VENDOR_WISPR = 14122;
export const VENDOR_CHILLISPOT = 14559;

type Kind = "string" | "integer" | "ipaddr" | "octets" | "date" | "password";
interface AttrDef { name: string; type: number; vendor?: number; kind: Kind }

/** The attribute subset this service reads or writes (names match the FreeRADIUS dictionaries). */
export const DICTIONARY: readonly AttrDef[] = [
  { name: "User-Name", type: 1, kind: "string" },
  { name: "User-Password", type: 2, kind: "password" },
  { name: "NAS-IP-Address", type: 4, kind: "ipaddr" },
  { name: "NAS-Port", type: 5, kind: "integer" },
  { name: "Service-Type", type: 6, kind: "integer" },
  { name: "Framed-IP-Address", type: 8, kind: "ipaddr" },
  { name: "Reply-Message", type: 18, kind: "string" },
  { name: "State", type: 24, kind: "octets" },
  { name: "Class", type: 25, kind: "octets" },
  { name: "Session-Timeout", type: 27, kind: "integer" },
  { name: "Idle-Timeout", type: 28, kind: "integer" },
  { name: "Called-Station-Id", type: 30, kind: "string" },
  { name: "Calling-Station-Id", type: 31, kind: "string" },
  { name: "NAS-Identifier", type: 32, kind: "string" },
  { name: "Acct-Status-Type", type: 40, kind: "integer" },
  { name: "Acct-Delay-Time", type: 41, kind: "integer" },
  { name: "Acct-Input-Octets", type: 42, kind: "integer" },
  { name: "Acct-Output-Octets", type: 43, kind: "integer" },
  { name: "Acct-Session-Id", type: 44, kind: "string" },
  { name: "Acct-Authentic", type: 45, kind: "integer" },
  { name: "Acct-Session-Time", type: 46, kind: "integer" },
  { name: "Acct-Input-Packets", type: 47, kind: "integer" },
  { name: "Acct-Output-Packets", type: 48, kind: "integer" },
  { name: "Acct-Terminate-Cause", type: 49, kind: "integer" },
  { name: "Acct-Multi-Session-Id", type: 50, kind: "string" },
  { name: "Acct-Input-Gigawords", type: 52, kind: "integer" },
  { name: "Acct-Output-Gigawords", type: 53, kind: "integer" },
  { name: "Event-Timestamp", type: 55, kind: "date" },
  { name: "NAS-Port-Type", type: 61, kind: "integer" },
  { name: "Message-Authenticator", type: 80, kind: "octets" },
  { name: "Acct-Interim-Interval", type: 85, kind: "integer" },
  { name: "NAS-Port-Id", type: 87, kind: "string" },
  { name: "Error-Cause", type: 101, kind: "integer" },
  { name: "WISPr-Bandwidth-Max-Up", type: 7, vendor: VENDOR_WISPR, kind: "integer" },
  { name: "WISPr-Bandwidth-Max-Down", type: 8, vendor: VENDOR_WISPR, kind: "integer" },
  { name: "ChilliSpot-Max-Input-Octets", type: 1, vendor: VENDOR_CHILLISPOT, kind: "integer" },
  { name: "ChilliSpot-Max-Output-Octets", type: 2, vendor: VENDOR_CHILLISPOT, kind: "integer" },
  { name: "ChilliSpot-Max-Total-Octets", type: 3, vendor: VENDOR_CHILLISPOT, kind: "integer" },
  { name: "ChilliSpot-Bandwidth-Max-Up", type: 4, vendor: VENDOR_CHILLISPOT, kind: "integer" },
  { name: "ChilliSpot-Bandwidth-Max-Down", type: 5, vendor: VENDOR_CHILLISPOT, kind: "integer" },
  { name: "ChilliSpot-Max-Input-Gigawords", type: 21, vendor: VENDOR_CHILLISPOT, kind: "integer" },
  { name: "ChilliSpot-Max-Output-Gigawords", type: 22, vendor: VENDOR_CHILLISPOT, kind: "integer" },
  { name: "ChilliSpot-Max-Total-Gigawords", type: 23, vendor: VENDOR_CHILLISPOT, kind: "integer" },
];

const BY_NAME = new Map(DICTIONARY.map((d) => [d.name, d]));
const key = (type: number, vendor?: number) => `${vendor ?? 0}:${type}`;
const BY_KEY = new Map(DICTIONARY.map((d) => [key(d.type, d.vendor), d]));

/** One attribute on the wire. `vendor` set = a Vendor-Specific (26) sub-attribute. */
export interface RawAttribute { type: number; vendor?: number; value: Buffer }

export interface RadiusPacket {
  code: number;
  identifier: number;
  authenticator: Buffer;
  attributes: RawAttribute[];
}

export class RadiusPacketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RadiusPacketError";
  }
}

const HEADER = 20;
const MAX_PACKET = 4096;
const U32_MAX = 0xffff_ffff;
export const GIGAWORD = 2 ** 32;

function def(name: string): AttrDef {
  const d = BY_NAME.get(name);
  if (!d) throw new RadiusPacketError(`unknown attribute ${name}`);
  return d;
}

function encodeValue(d: AttrDef, value: string | number | Buffer): Buffer {
  switch (d.kind) {
    case "integer":
    case "date": {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > U32_MAX) {
        throw new RadiusPacketError(`${d.name} must be an unsigned 32-bit integer (got ${String(value)})`);
      }
      const b = Buffer.alloc(4);
      b.writeUInt32BE(value);
      return b;
    }
    case "ipaddr": {
      const parts = String(value).split(".").map(Number);
      if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
        throw new RadiusPacketError(`${d.name} must be an IPv4 address`);
      }
      return Buffer.from(parts);
    }
    case "string":
    case "password":
      return Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
    case "octets":
      if (!Buffer.isBuffer(value)) throw new RadiusPacketError(`${d.name} must be a Buffer`);
      return value;
  }
}

function decodeValue(d: AttrDef, value: Buffer): string | number | Buffer {
  switch (d.kind) {
    case "integer":
    case "date":
      if (value.length !== 4) throw new RadiusPacketError(`${d.name} must be 4 octets`);
      return value.readUInt32BE(0);
    case "ipaddr":
      if (value.length !== 4) throw new RadiusPacketError(`${d.name} must be 4 octets`);
      return [...value].join(".");
    case "string":
      return value.toString("utf8");
    case "password":
    case "octets":
      return value;
  }
}

/** Builds one attribute by dictionary name. User-Password is passed in clear and encrypted on encode. */
export function attr(name: string, value: string | number | Buffer): RawAttribute {
  const d = def(name);
  const encoded = encodeValue(d, value);
  if (encoded.length > (d.vendor ? 247 : 253)) throw new RadiusPacketError(`${name} value too long`);
  return d.vendor ? { type: d.type, vendor: d.vendor, value: encoded } : { type: d.type, value: encoded };
}

export function attrName(a: RawAttribute): string {
  return BY_KEY.get(key(a.type, a.vendor))?.name ?? (a.vendor ? `Vendor-${a.vendor}-Attr-${a.type}` : `Attr-${a.type}`);
}

/** First value of an attribute, decoded per the dictionary (undefined if absent). */
export function getAttr(p: { attributes: RawAttribute[] }, name: string): string | number | Buffer | undefined {
  const d = def(name);
  const a = p.attributes.find((x) => x.type === d.type && (x.vendor ?? 0) === (d.vendor ?? 0));
  return a === undefined ? undefined : decodeValue(d, a.value);
}
export function getString(p: { attributes: RawAttribute[] }, name: string): string | undefined {
  const v = getAttr(p, name);
  return v === undefined ? undefined : Buffer.isBuffer(v) ? v.toString("utf8") : String(v);
}
export function getInt(p: { attributes: RawAttribute[] }, name: string): number | undefined {
  const v = getAttr(p, name);
  return typeof v === "number" ? v : undefined;
}

/** Readable `{ name: value }` view (octets as hex) for logs and tests. */
export function describeAttributes(p: { attributes: RawAttribute[] }): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const a of p.attributes) {
    const d = BY_KEY.get(key(a.type, a.vendor));
    const name = attrName(a);
    if (d?.kind === "password") { out[name] = "<encrypted>"; continue; }
    const v = d ? decodeValue(d, a.value) : a.value;
    out[name] = Buffer.isBuffer(v) ? v.toString("hex") : v;
  }
  return out;
}

/** Splits a decimal byte count (D8) into the low 32-bit octets + gigawords pair. */
export function splitOctets(bytes: number): { octets: number; gigawords: number } {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RadiusPacketError(`byte count must be a non-negative safe integer`);
  return { octets: bytes % GIGAWORD, gigawords: Math.floor(bytes / GIGAWORD) };
}
/** Octets + 2^32 x gigawords (RFC 2869 5.1 / 5.2). */
export function joinOctets(octets: number, gigawords: number): number {
  return octets + gigawords * GIGAWORD;
}

// ---- wire encode / decode ---------------------------------------------------------------

function encodeAttributes(attrs: RawAttribute[]): Buffer {
  const parts: Buffer[] = [];
  for (const a of attrs) {
    if (a.vendor) {
      const vsa = Buffer.alloc(6 + 2 + a.value.length);
      vsa[0] = 26;
      vsa[1] = vsa.length;
      vsa.writeUInt32BE(a.vendor, 2);
      vsa[6] = a.type;
      vsa[7] = 2 + a.value.length;
      a.value.copy(vsa, 8);
      parts.push(vsa);
    } else {
      const b = Buffer.alloc(2 + a.value.length);
      b[0] = a.type;
      b[1] = b.length;
      a.value.copy(b, 2);
      parts.push(b);
    }
  }
  return Buffer.concat(parts);
}

function assemble(code: number, identifier: number, authenticator: Buffer, attrs: Buffer): Buffer {
  const length = HEADER + attrs.length;
  if (length > MAX_PACKET) throw new RadiusPacketError(`packet too long (${length} > ${MAX_PACKET})`);
  const buf = Buffer.alloc(length);
  buf[0] = code;
  buf[1] = identifier & 0xff;
  buf.writeUInt16BE(length, 2);
  authenticator.copy(buf, 4);
  attrs.copy(buf, HEADER);
  return buf;
}

export function decodePacket(buf: Buffer): RadiusPacket {
  if (buf.length < HEADER) throw new RadiusPacketError("packet shorter than the 20-octet header");
  const length = buf.readUInt16BE(2);
  if (length < HEADER || length > MAX_PACKET || length > buf.length) throw new RadiusPacketError(`bad length field ${length}`);
  const attributes: RawAttribute[] = [];
  let i = HEADER;
  while (i < length) {
    if (i + 2 > length) throw new RadiusPacketError("truncated attribute header");
    const type = buf[i];
    const len = buf[i + 1];
    if (len < 2 || i + len > length) throw new RadiusPacketError(`bad attribute length ${len} for type ${type}`);
    const value = Buffer.from(buf.subarray(i + 2, i + len));
    if (type === 26 && value.length >= 6) {
      const vendor = value.readUInt32BE(0);
      let j = 4;
      while (j < value.length) {
        const vt = value[j];
        const vl = value[j + 1];
        if (vl === undefined || vl < 2 || j + vl > value.length) throw new RadiusPacketError(`bad VSA length for vendor ${vendor}`);
        attributes.push({ type: vt, vendor, value: Buffer.from(value.subarray(j + 2, j + vl)) });
        j += vl;
      }
    } else {
      attributes.push({ type, value });
    }
    i += len;
  }
  return { code: buf[0], identifier: buf[1], authenticator: Buffer.from(buf.subarray(4, 20)), attributes };
}

const md5 = (...parts: Buffer[]) => { const h = createHash("md5"); for (const p of parts) h.update(p); return h.digest(); };
const ZERO16 = Buffer.alloc(16);
const MA_TYPE = 80;

function secretBuf(secret: string): Buffer {
  if (!secret) throw new RadiusPacketError("shared secret is empty");
  return Buffer.from(secret, "utf8");
}

/** RFC 2865 5.2 User-Password hiding (also reverses it: XOR is symmetric per block chain). */
export function encryptUserPassword(password: string, secret: string, requestAuthenticator: Buffer): Buffer {
  const pw = Buffer.from(password, "utf8");
  if (pw.length > 128) throw new RadiusPacketError("User-Password longer than 128 octets");
  const padded = Buffer.alloc(Math.max(16, Math.ceil(pw.length / 16) * 16));
  pw.copy(padded);
  const out = Buffer.alloc(padded.length);
  let prev = requestAuthenticator;
  for (let i = 0; i < padded.length; i += 16) {
    const b = md5(secretBuf(secret), prev);
    for (let j = 0; j < 16; j++) out[i + j] = padded[i + j] ^ b[j];
    prev = out.subarray(i, i + 16);
  }
  return out;
}
export function decryptUserPassword(hidden: Buffer, secret: string, requestAuthenticator: Buffer): string {
  if (hidden.length % 16 !== 0 || hidden.length === 0) throw new RadiusPacketError("User-Password must be a multiple of 16 octets");
  const out = Buffer.alloc(hidden.length);
  let prev = requestAuthenticator;
  for (let i = 0; i < hidden.length; i += 16) {
    const b = md5(secretBuf(secret), prev);
    for (let j = 0; j < 16; j++) out[i + j] = hidden[i + j] ^ b[j];
    prev = hidden.subarray(i, i + 16);
  }
  const end = out.indexOf(0);
  return out.subarray(0, end === -1 ? out.length : end).toString("utf8");
}

/** Writes HMAC-MD5 into the (already present, zeroed) Message-Authenticator of `buf`, with `authField` in the header. */
function signMessageAuthenticator(buf: Buffer, secret: string, authField: Buffer): void {
  const at = findMessageAuthenticator(buf);
  if (at < 0) return;
  const copy = Buffer.from(buf);
  authField.copy(copy, 4);
  ZERO16.copy(copy, at);
  createHmac("md5", secretBuf(secret)).update(copy).digest().copy(buf, at);
}

function findMessageAuthenticator(buf: Buffer): number {
  const length = buf.readUInt16BE(2);
  for (let i = HEADER; i + 2 <= length;) {
    const len = buf[i + 1];
    if (len < 2) return -1;
    if (buf[i] === MA_TYPE && len === 18) return i + 2;
    i += len;
  }
  return -1;
}

export interface EncodeRequestOptions {
  /** Access-Request only: the Request Authenticator (default 16 random octets). */
  authenticator?: Buffer;
  /** Add an RFC 3579 Message-Authenticator (default true for Access-Request, false otherwise). */
  messageAuthenticator?: boolean;
}

/**
 * Encodes a request. Access-Request gets a random Request Authenticator (User-Password is
 * hidden with it); Accounting-Request, CoA-Request and Disconnect-Request get the MD5
 * Request Authenticator over the packet and the shared secret.
 */
export function encodeRequest(
  code: number, identifier: number, attributes: RawAttribute[], secret: string, opts: EncodeRequestOptions = {},
): Buffer {
  const isAccess = code === RadiusCode.AccessRequest;
  const withMa = opts.messageAuthenticator ?? isAccess;
  const reqAuth = isAccess ? (opts.authenticator ?? randomBytes(16)) : ZERO16;
  const attrs = attributes.filter((a) => !(a.type === MA_TYPE && !a.vendor)).map((a) =>
    a.type === 2 && !a.vendor && isAccess ? { type: 2, value: encryptUserPassword(a.value.toString("utf8"), secret, reqAuth) } : a);
  if (withMa) attrs.push({ type: MA_TYPE, value: Buffer.alloc(16) });
  const buf = assemble(code, identifier, reqAuth, encodeAttributes(attrs));
  if (isAccess) {
    signMessageAuthenticator(buf, secret, reqAuth);
  } else {
    signMessageAuthenticator(buf, secret, ZERO16);
    md5(buf, secretBuf(secret)).copy(buf, 4); // header still holds 16 zero octets here
  }
  return buf;
}

/** Encodes a response to `request` (Response Authenticator; Message-Authenticator if requested). */
export function encodeResponse(
  code: number, request: Pick<RadiusPacket, "identifier" | "authenticator">, attributes: RawAttribute[], secret: string,
  opts: { messageAuthenticator?: boolean } = {},
): Buffer {
  const attrs = attributes.filter((a) => !(a.type === MA_TYPE && !a.vendor));
  if (opts.messageAuthenticator) attrs.push({ type: MA_TYPE, value: Buffer.alloc(16) });
  const buf = assemble(code, request.identifier, request.authenticator, encodeAttributes(attrs));
  signMessageAuthenticator(buf, secret, request.authenticator);
  md5(buf, secretBuf(secret)).copy(buf, 4); // header holds the Request Authenticator here
  return buf;
}

const safeEq = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** Accounting / CoA / Disconnect request: Request Authenticator check (RFC 2866 3, RFC 5176 2.3). */
export function verifyRequestAuthenticator(buf: Buffer, secret: string): boolean {
  const copy = Buffer.from(buf.subarray(0, buf.readUInt16BE(2)));
  const got = Buffer.from(copy.subarray(4, 20));
  ZERO16.copy(copy, 4);
  return safeEq(md5(copy, secretBuf(secret)), got);
}

/** Response Authenticator check against the request that was sent. */
export function verifyResponseAuthenticator(buf: Buffer, requestAuthenticator: Buffer, secret: string): boolean {
  const copy = Buffer.from(buf.subarray(0, buf.readUInt16BE(2)));
  const got = Buffer.from(copy.subarray(4, 20));
  requestAuthenticator.copy(copy, 4);
  return safeEq(md5(copy, secretBuf(secret)), got);
}

/**
 * Message-Authenticator check. Returns "absent" when the packet has none. `authField` is what
 * the header authenticator held when it was signed: the packet's own (Access-Request), the
 * Request Authenticator (responses) or zeros (CoA / Disconnect requests).
 */
export function verifyMessageAuthenticator(buf: Buffer, secret: string, authField?: Buffer): "valid" | "invalid" | "absent" {
  const at = findMessageAuthenticator(buf);
  if (at < 0) return "absent";
  const copy = Buffer.from(buf.subarray(0, buf.readUInt16BE(2)));
  const got = Buffer.from(copy.subarray(at, at + 16));
  if (authField) authField.copy(copy, 4);
  ZERO16.copy(copy, at);
  return safeEq(createHmac("md5", secretBuf(secret)).update(copy).digest(), got) ? "valid" : "invalid";
}

export function codeName(code: number): string {
  return CODE_NAMES[code] ?? `Code-${code}`;
}
