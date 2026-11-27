// Loopback-only RADIUS lab server + session worker runner (P2-DEV-08).
//
//   Auth  (RFC 2865) default 127.0.0.1:18120 - Access-Request -> RadiusAuthorizer -> Access-Accept / Reject
//   Acct  (RFC 2866) default 127.0.0.1:18130 - Accounting-Request -> AccountingWorker -> Accounting-Response
//   Sweep (optional timer)                    - AccountingWorker.runExpirySweep (validity expiry -> Disconnect)
//
// Hardening kept even in the lab: packets from non-loopback sources are dropped; an
// Accounting-Request with a bad Request Authenticator is dropped; an Access-Request with an
// invalid Message-Authenticator is dropped and one WITHOUT a Message-Authenticator is dropped
// unless requireMessageAuthenticator is false (BlastRADIUS, CVE-2024-3596); every Access-Accept /
// Reject carries a Message-Authenticator. Retransmissions (same source, identifier and
// authenticator within 30 s) get the cached reply instead of being processed twice.
// Accounting-Response is sent only after the worker recorded the packet (RFC 2866 2).
import dgram from "node:dgram";
import { isIP } from "node:net";
import { AccountingWorker, type AccountingOutcome } from "./accounting.ts";
import type { AuthorizeDecision, RadiusAuthorizer } from "./authorizer.ts";
import { assertLoopback, isLoopback } from "./config.ts";
import {
  decodePacket, decryptUserPassword, encodeResponse, RadiusCode, verifyMessageAuthenticator, verifyRequestAuthenticator,
  type RadiusPacket,
} from "./packet.ts";
import { viewFromPacket } from "./request-view.ts";

export interface LabServerOptions {
  sharedSecret: string;
  host?: string;
  /** 0 = ephemeral (tests). Defaults 18120 / 18130. */
  authPort?: number;
  acctPort?: number;
  authorizer: RadiusAuthorizer;
  worker: AccountingWorker;
  requireMessageAuthenticator?: boolean;
  /** Run the validity-expiry sweep every N ms (off by default). */
  sweepIntervalMs?: number;
  /** Per-packet log line (walkthrough / lab log). */
  log?: (line: string) => void;
}

export interface LabEvent {
  port: "auth" | "acct";
  code: number;
  decision?: AuthorizeDecision;
  accounting?: AccountingOutcome;
  dropped?: string;
}

export class RadiusLabServer {
  readonly events: LabEvent[] = [];
  private readonly o: LabServerOptions;
  private readonly host: string;
  private auth: dgram.Socket | null = null;
  private acct: dgram.Socket | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly cache = new Map<string, { reply: Buffer; at: number }>();
  private inflight = new Set<Promise<unknown>>();
  authPort = 0;
  acctPort = 0;

  constructor(o: LabServerOptions) {
    this.o = o;
    this.host = o.host ?? "127.0.0.1";
    assertLoopback(this.host, "lab RADIUS bind address");
  }

  async start(): Promise<{ authPort: number; acctPort: number }> {
    this.auth = await this.bind(this.o.authPort ?? 18120, (m, r) => this.track(this.onAuth(m, r)));
    this.acct = await this.bind(this.o.acctPort ?? 18130, (m, r) => this.track(this.onAcct(m, r)));
    this.authPort = this.auth.address().port;
    this.acctPort = this.acct.address().port;
    if (this.o.sweepIntervalMs) {
      this.sweepTimer = setInterval(() => { this.track(this.o.worker.runExpirySweep()); }, this.o.sweepIntervalMs);
    }
    this.o.log?.(`lab RADIUS listening on ${this.host}:${this.authPort}/udp (auth) and ${this.host}:${this.acctPort}/udp (acct)`);
    return { authPort: this.authPort, acctPort: this.acctPort };
  }

  private track(p: Promise<unknown>): void {
    const q = p.catch((err) => this.o.log?.(`worker error: ${(err as Error).message}`)).finally(() => this.inflight.delete(q));
    this.inflight.add(q);
  }

  private async bind(port: number, onMessage: (msg: Buffer, rinfo: dgram.RemoteInfo) => void): Promise<dgram.Socket> {
    const s = dgram.createSocket(isIP(this.host) === 6 ? "udp6" : "udp4");
    s.on("message", onMessage);
    await new Promise<void>((resolve, reject) => {
      s.once("error", reject);
      s.bind(port, this.host, () => { s.off("error", reject); resolve(); });
    });
    return s;
  }

  private cached(rinfo: dgram.RemoteInfo, p: RadiusPacket): { key: string; reply: Buffer | null } {
    const now = Date.now();
    for (const [k, v] of this.cache) if (now - v.at > 30_000) this.cache.delete(k);
    const key = `${rinfo.address}:${rinfo.port}:${p.code}:${p.identifier}:${p.authenticator.toString("hex")}`;
    return { key, reply: this.cache.get(key)?.reply ?? null };
  }

  private drop(port: "auth" | "acct", code: number, why: string): void {
    this.events.push({ port, code, dropped: why });
    this.o.log?.(`dropped ${port} packet: ${why}`);
  }

  private async onAuth(msg: Buffer, rinfo: dgram.RemoteInfo): Promise<void> {
    if (!isLoopback(rinfo.address)) return this.drop("auth", msg[0] ?? 0, `non-loopback source ${rinfo.address}`);
    let p: RadiusPacket;
    try { p = decodePacket(msg); } catch (e) { return this.drop("auth", msg[0] ?? 0, (e as Error).message); }
    if (p.code !== RadiusCode.AccessRequest) return this.drop("auth", p.code, "not an Access-Request");
    const ma = verifyMessageAuthenticator(msg, this.o.sharedSecret);
    if (ma === "invalid") return this.drop("auth", p.code, "invalid Message-Authenticator");
    if (ma === "absent" && this.o.requireMessageAuthenticator !== false) return this.drop("auth", p.code, "missing Message-Authenticator");
    const { key, reply: hit } = this.cached(rinfo, p);
    if (hit) { this.auth?.send(hit, rinfo.port, rinfo.address); return; }
    const pw = p.attributes.find((a) => a.type === 2 && !a.vendor);
    if (pw) decryptUserPassword(pw.value, this.o.sharedSecret, p.authenticator); // decoded; credential method is undecided (see authorizer.ts)
    const decision = await this.o.authorizer.authorize(viewFromPacket(p), "udp");
    const reply = encodeResponse(decision.decision === "accept" ? RadiusCode.AccessAccept : RadiusCode.AccessReject,
      p, decision.replyAttributes, this.o.sharedSecret, { messageAuthenticator: true });
    this.cache.set(key, { reply, at: Date.now() });
    this.events.push({ port: "auth", code: p.code, decision });
    this.auth?.send(reply, rinfo.port, rinfo.address);
  }

  private async onAcct(msg: Buffer, rinfo: dgram.RemoteInfo): Promise<void> {
    if (!isLoopback(rinfo.address)) return this.drop("acct", msg[0] ?? 0, `non-loopback source ${rinfo.address}`);
    let p: RadiusPacket;
    try { p = decodePacket(msg); } catch (e) { return this.drop("acct", msg[0] ?? 0, (e as Error).message); }
    if (p.code !== RadiusCode.AccountingRequest) return this.drop("acct", p.code, "not an Accounting-Request");
    if (!verifyRequestAuthenticator(msg, this.o.sharedSecret)) return this.drop("acct", p.code, "bad Request Authenticator");
    const { key, reply: hit } = this.cached(rinfo, p);
    if (hit) { this.acct?.send(hit, rinfo.port, rinfo.address); return; }
    const outcome = await this.o.worker.handle(viewFromPacket(p), "udp"); // throws -> no response, NAS retransmits
    const reply = encodeResponse(RadiusCode.AccountingResponse, p, [], this.o.sharedSecret);
    this.cache.set(key, { reply, at: Date.now() });
    this.events.push({ port: "acct", code: p.code, accounting: outcome });
    this.acct?.send(reply, rinfo.port, rinfo.address);
  }

  /** Waits for in-flight packets, then closes both sockets and the sweep timer. */
  async stop(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    await Promise.all([...this.inflight]);
    for (const s of [this.auth, this.acct]) if (s) await new Promise<void>((r) => s.close(() => r()));
    this.auth = this.acct = null;
    this.o.log?.("lab RADIUS sockets closed");
  }
}
