// Loopback lab NAS client (P2-DEV-08 tests / walkthrough): plays the Omada AP/Controller's
// RADIUS client role — sends Access-Request / Accounting-Request over real UDP and returns the
// verified reply. Loopback targets only.
import dgram from "node:dgram";
import { isIP } from "node:net";
import { assertLoopback } from "./config.ts";
import {
  decodePacket, encodeRequest, RadiusCode, verifyMessageAuthenticator, verifyResponseAuthenticator,
  type RadiusPacket, type RawAttribute,
} from "./packet.ts";

export class LabNasClient {
  private readonly host: string;
  private readonly secret: string;
  private readonly authPort: number;
  private readonly acctPort: number;
  private readonly timeoutMs: number;
  private nextId = 1;

  constructor(opts: { host?: string; secret: string; authPort: number; acctPort: number; timeoutMs?: number }) {
    this.host = opts.host ?? "127.0.0.1";
    assertLoopback(this.host, "lab NAS client target");
    this.secret = opts.secret;
    this.authPort = opts.authPort;
    this.acctPort = opts.acctPort;
    this.timeoutMs = opts.timeoutMs ?? 3_000;
  }

  accessRequest(attrs: RawAttribute[]): Promise<RadiusPacket | null> {
    return this.exchange(RadiusCode.AccessRequest, attrs, this.authPort);
  }
  accountingRequest(attrs: RawAttribute[]): Promise<RadiusPacket | null> {
    return this.exchange(RadiusCode.AccountingRequest, attrs, this.acctPort);
  }

  /** Sends one request; resolves the verified reply, or null on timeout. */
  private exchange(code: number, attrs: RawAttribute[], port: number): Promise<RadiusPacket | null> {
    const id = this.nextId;
    this.nextId = (this.nextId + 1) & 0xff;
    const packet = encodeRequest(code, id, attrs, this.secret);
    const reqAuth = Buffer.from(packet.subarray(4, 20));
    const socket = dgram.createSocket(isIP(this.host) === 6 ? "udp6" : "udp4");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); resolve(null); }, this.timeoutMs);
      socket.on("message", (msg) => {
        const reply = decodePacket(msg);
        if (reply.identifier !== id) return;
        clearTimeout(timer);
        socket.close();
        if (!verifyResponseAuthenticator(msg, reqAuth, this.secret)) return reject(new Error("bad Response Authenticator"));
        if (code === RadiusCode.AccessRequest && verifyMessageAuthenticator(msg, this.secret, reqAuth) !== "valid") {
          return reject(new Error("Access reply without a valid Message-Authenticator"));
        }
        resolve(reply);
      });
      socket.send(packet, port, this.host);
    });
  }
}
