// Omada external web portal hand-off ("External RADIUS Server" + "External Web Portal").
//
// Omada redirects an unauthenticated guest to /portal with query parameters such as
//   ?clientMac=AA-BB-CC-DD-EE-FF&clientIp=192.168.30.101&apMac=..&gatewayMac=..&ssidName=..
//    &radioId=1&vid=30&originUrl=..&target=192.168.0.103&targetPort=8843&scheme=https
// (TP-Link FAQ 2912, Omada Controller 4.1.5+). After the customer signs in, the browser must
// POST the device's username + password together with those values to the controller's
// /portal/radius/browserauth (HTML form, Controller 5.3.1+). The controller then asks RADIUS.
//
// Where that POST goes is NEVER taken from the query string (target / targetPort / scheme could
// be forged to harvest a login): it comes from OMADA_PORTAL_AUTH_URL on the server.
import { normalizeMac } from "./mac.ts";

export interface OmadaPortalConfig {
  enabled: boolean;
  /** e.g. https://192.168.0.103:8843/portal/radius/browserauth */
  authUrl: string | null;
  /**
   * Required "authType" form field (FAQ 2912): 2 = External RADIUS (our setup), 8 = Hotspot RADIUS.
   * Without it newer controllers answer errorCode -41500 "Invalid authentication type".
   */
  authType: "2" | "8";
}

export function loadOmadaPortalConfig(env: Record<string, string | undefined> = process.env): OmadaPortalConfig {
  const raw = env.OMADA_PORTAL_AUTH_URL?.trim();
  const authType = env.OMADA_PORTAL_AUTH_TYPE?.trim() === "8" ? "8" : "2";
  if (!raw) return { enabled: false, authUrl: null, authType };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    console.error("[omada] OMADA_PORTAL_AUTH_URL is not a URL; the portal hand-off is off");
    return { enabled: false, authUrl: null, authType };
  }
  if (!/^https?:$/.test(u.protocol) || !/\/portal\/radius\/(browser)?auth$/.test(u.pathname)) {
    console.error("[omada] OMADA_PORTAL_AUTH_URL must be http(s)://<controller>:<port>/portal/radius/browserauth; the portal hand-off is off");
    return { enabled: false, authUrl: null, authType };
  }
  return { enabled: true, authUrl: u.toString(), authType };
}

/** The guest's details as Omada sent them (strings kept as sent, so the controller gets them back unchanged). */
export interface OmadaClientContext {
  clientMac: string;       // as sent, e.g. AA-BB-CC-DD-EE-FF
  mac: string;             // normalised aa:bb:cc:dd:ee:ff
  clientIp: string | null;
  apMac: string | null;
  gatewayMac: string | null;
  ssidName: string | null;
  radioId: string | null;
  vid: string | null;
  originUrl: string | null;
}

const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.length <= max ? t : null;
};

export type OmadaParse = { ok: true; context: OmadaClientContext } | { ok: false; message: string };

/** Accepts the raw values from the redirect (any object of strings). */
export function parseOmadaContext(raw: unknown): OmadaParse {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const clientMac = text(o.clientMac, 32);
  const mac = clientMac ? normalizeMac(clientMac) : null;
  if (!clientMac || !mac?.ok) return { ok: false, message: "Open this page from the Xcel Tech Wi-Fi so we can recognise your device." };
  const ip = text(o.clientIp ?? o.clientIP, 45);
  const apMac = text(o.apMac ?? o.ap, 32);
  const radioId = text(o.radioId, 2);
  const vid = text(o.vid, 5);
  return {
    ok: true,
    context: {
      clientMac, mac: mac.mac,
      clientIp: ip && /^[0-9a-fA-F.:]+$/.test(ip) ? ip : null,
      apMac: apMac && normalizeMac(apMac).ok ? apMac : null,
      gatewayMac: text(o.gatewayMac, 32),
      ssidName: text(o.ssidName ?? o.ssid, 64),
      radioId: radioId && /^\d$/.test(radioId) ? radioId : null,
      vid: vid && /^\d{1,4}$/.test(vid) ? vid : null,
      originUrl: (() => { const u = text(o.originUrl ?? o.redirectUrl, 2048); return u && /^https?:\/\//i.test(u) ? u : null; })(),
    },
  };
}

/** Hidden form fields for /portal/radius/browserauth (names per TP-Link FAQ 2912). */
export function browserAuthFields(
  c: OmadaClientContext, login: { username: string; password: string }, authType: "2" | "8" = "2",
): Record<string, string> {
  const f: Record<string, string> = { clientMac: c.clientMac, username: login.username, password: login.password, authType };
  if (c.clientIp) f.clientIp = c.clientIp;
  if (c.apMac) f.apMac = c.apMac;
  if (c.gatewayMac) f.gatewayMac = c.gatewayMac;
  if (c.ssidName) f.ssidName = c.ssidName;
  if (c.radioId) f.radioId = c.radioId;
  if (c.vid) f.vid = c.vid;
  if (c.originUrl) f.originUrl = c.originUrl;
  return f;
}
