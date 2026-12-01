// RFC 5176 Dynamic Authorization over UDP (P2-DEV-08 lab):
//   * DynAuthClient   - sends Disconnect-Request (40) / CoA-Request (43) to a NAS, retransmits the
//                       SAME packet on timeout (RFC 5176 2.3 / RFC 5080 2.2.1), checks the Response
//                       Authenticator and returns ack / nak (+ Error-Cause) / timeout. A forged or
//                       mismatched reply is ignored, never treated as an ACK.
//   * MockNasCoaServer - a loopback-only stand-in for the NAS's Dynamic Authorization Server
//                       (Omada listens on 3799/udp in deployment). It verifies the Request
//                       Authenticator, records what it received and answers ACK / NAK per policy.
// Both refuse non-loopback addresses: the lab never talks to a real NAS (P2-DEV-14).
import dgram from "node:dgram";
import { isIP } from "node:net";
import { assertLoopback, isPrivateLanAddress, RadiusConfigError } from "./config.ts";
import {
  attr, decodePacket, describeAttributes, encodeRequest, encodeResponse, ErrorCause, getInt, RadiusCode,
  verifyRequestAuthenticator, verifyResponseAuthenticator, type RadiusPacket, type RawAttribute,
} from "./packet.ts";

export interface DynAuthTarget { host: string; port: number; secret: string }

export type DynAuthKind = "disconnect" | "coa";

export interface DynAuthOutcome {
  kind: DynAuthKind;
  result: "ack" | "nak" | "timeout";
  identifier: number;
  attempts: number;
  /** Error-Cause from a NAK (RFC 5176 3.5), when present. */
  errorCause: number | null;
  responseCode: number | null;
  target: string;
}

export interface DynAuthSender {
  send(kind: DynAuthKind, attributes: RawAttribute[]): Promise<DynAuthOutcome>;
}

const REQUEST_CODE = { disconnect: RadiusCode.DisconnectRequest, coa: RadiusCode.CoARequest } as const;
const ACK = { disconnect: RadiusCode.DisconnectACK, coa: RadiusCode.CoAACK } as const;
const NAK = { disconnect: RadiusCode.DisconnectNAK, coa: RadiusCode.CoANAK } as const;

export class DynAuthClient implements DynAuthSender {
  private readonly target: DynAuthTarget;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private nextId = Math.floor(Math.random() * 256);

  /** `allowPrivateLan` (RADIUS_MODE=omada_live only): the target may be an RFC 1918 LAN address. */
  constructor(opts: { target: DynAuthTarget; timeoutMs?: number; retries?: number; allowPrivateLan?: boolean }) {
    if (opts.allowPrivateLan) {
      if (!isPrivateLanAddress(opts.target.host)) {
        throw new RadiusConfigError("radius_non_private_refused", `Dynamic Authorization target ${opts.target.host} is not a private LAN address`);
      }
    } else {
      assertLoopback(opts.target.host, "Dynamic Authorization target");
    }
    this.target = opts.target;
    this.timeoutMs = opts.timeoutMs ?? 1_000;
    this.retries = opts.retries ?? 2;
  }

  send(kind: DynAuthKind, attributes: RawAttribute[]): Promise<DynAuthOutcome> {
    const identifier = this.nextId;
    this.nextId = (this.nextId + 1) & 0xff;
    const packet = encodeRequest(REQUEST_CODE[kind], identifier, attributes, this.target.secret);
    const requestAuth = packet.subarray(4, 20);
    const family = isIP(this.target.host) === 6 ? "udp6" : "udp4";
    const targetLabel = `${this.target.host}:${this.target.port}`;
    return new Promise((resolve) => {
      const socket = dgram.createSocket(family);
      let attempts = 0;
      let timer: NodeJS.Timeout | null = null;
      const finish = (o: Omit<DynAuthOutcome, "kind" | "identifier" | "attempts" | "target">) => {
        if (timer) clearTimeout(timer);
        socket.close();
        resolve({ kind, identifier, attempts, target: targetLabel, ...o });
      };
      const transmit = () => {
        attempts += 1;
        socket.send(packet, this.target.port, this.target.host);
        timer = setTimeout(() => {
          if (attempts > this.retries) finish({ result: "timeout", errorCause: null, responseCode: null });
          else transmit();
        }, this.timeoutMs);
      };
      socket.on("message", (msg) => {
        let reply: RadiusPacket;
        try { reply = decodePacket(msg); } catch { return; }
        if (reply.identifier !== identifier) return;
        if (!verifyResponseAuthenticator(msg, requestAuth, this.target.secret)) return; // forged / wrong secret: ignore
        if (reply.code === ACK[kind]) finish({ result: "ack", errorCause: null, responseCode: reply.code });
        else if (reply.code === NAK[kind]) finish({ result: "nak", errorCause: getInt(reply, "Error-Cause") ?? null, responseCode: reply.code });
      });
      socket.on("error", () => finish({ result: "timeout", errorCause: null, responseCode: null }));
      socket.bind(0, family === "udp6" ? "::1" : "127.0.0.1", transmit);
    });
  }
}

// ---- loopback mock NAS (lab / tests only) ----------------------------------------------

export interface ReceivedDynAuth {
  kind: DynAuthKind;
  identifier: number;
  attributes: Record<string, string | number>;
  answer: "ack" | "nak" | "drop";
}

export type MockNasPolicy = (req: { kind: DynAuthKind; packet: RadiusPacket }) => "ack" | "nak" | "drop";

export class MockNasCoaServer {
  readonly received: ReceivedDynAuth[] = [];
  /** Packets dropped because the Request Authenticator did not verify (wrong secret / forged). */
  rejectedAuthenticators = 0;
  policy: MockNasPolicy;
  private readonly secret: string;
  private readonly host: string;
  private socket: dgram.Socket | null = null;
  private boundPort = 0;

  constructor(opts: { secret: string; host?: string; policy?: MockNasPolicy }) {
    this.host = opts.host ?? "127.0.0.1";
    assertLoopback(this.host, "mock NAS bind address");
    this.secret = opts.secret;
    this.policy = opts.policy ?? (() => "ack");
  }

  get port(): number { return this.boundPort; }

  async start(port = 0): Promise<number> {
    const socket = dgram.createSocket(isIP(this.host) === 6 ? "udp6" : "udp4");
    this.socket = socket;
    socket.on("message", (msg, rinfo) => this.onMessage(msg, rinfo));
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(port, this.host, () => { socket.off("error", reject); resolve(); });
    });
    this.boundPort = socket.address().port;
    return this.boundPort;
  }

  private onMessage(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    let packet: RadiusPacket;
    try { packet = decodePacket(msg); } catch { return; }
    const kind: DynAuthKind | null = packet.code === RadiusCode.DisconnectRequest ? "disconnect"
      : packet.code === RadiusCode.CoARequest ? "coa" : null;
    if (!kind) return;
    if (!verifyRequestAuthenticator(msg, this.secret)) { this.rejectedAuthenticators += 1; return; }
    const answer = this.policy({ kind, packet });
    this.received.push({ kind, identifier: packet.identifier, attributes: describeAttributes(packet), answer });
    if (answer === "drop") return;
    const attrs = answer === "nak" ? [attr("Error-Cause", ErrorCause.SessionContextNotFound)] : [];
    const reply = encodeResponse(answer === "ack" ? ACK[kind] : NAK[kind], packet, attrs, this.secret);
    this.socket?.send(reply, rinfo.port, rinfo.address);
  }

  async stop(): Promise<void> {
    const s = this.socket;
    this.socket = null;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
}
