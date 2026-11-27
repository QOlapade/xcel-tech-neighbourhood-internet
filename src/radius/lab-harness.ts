// Loopback lab wiring shared by the P2-DEV-08 tests and walkthrough: lab RADIUS server
// (auth + acct) + session worker + RFC 5176 client + mock NAS CoA receiver + lab NAS client,
// all on 127.0.0.1 ephemeral ports. stop() closes every socket. Lab-only secrets are passed
// in by the caller (clearly named test values), never read from the repo.
import type { Db } from "../db/client.ts";
import type { EngineOptions } from "../engine/options.ts";
import { AccountingWorker } from "./accounting.ts";
import { RadiusAuthorizer } from "./authorizer.ts";
import { DynAuthClient, MockNasCoaServer } from "./coa.ts";
import { LabAccessHook, LabDisconnectHook } from "./hooks.ts";
import { RadiusLabServer } from "./lab-server.ts";
import { LabNasClient } from "./nas-client.ts";
import { AcctStatusType, attr, splitOctets, type RawAttribute } from "./packet.ts";

export interface LabRig {
  server: RadiusLabServer;
  nas: MockNasCoaServer;
  client: LabNasClient;
  dynAuth: DynAuthClient;
  authorizer: RadiusAuthorizer;
  worker: AccountingWorker;
  disconnectHook: LabDisconnectHook;
  accessHook: LabAccessHook;
  stop(): Promise<void>;
}

export async function startLabRig(opts: {
  db: Db;
  sharedSecret: string;
  coaSecret: string;
  engineOptions?: EngineOptions;
  interimIntervalSeconds?: number;
  dynAuthTimeoutMs?: number;
  dynAuthRetries?: number;
  log?: (line: string) => void;
}): Promise<LabRig> {
  const interim = opts.interimIntervalSeconds ?? 60;
  const nas = new MockNasCoaServer({ secret: opts.coaSecret });
  const coaPort = await nas.start(0);
  const dynAuth = new DynAuthClient({
    target: { host: "127.0.0.1", port: coaPort, secret: opts.coaSecret },
    timeoutMs: opts.dynAuthTimeoutMs ?? 300, retries: opts.dynAuthRetries ?? 1,
  });
  const authorizer = new RadiusAuthorizer({ db: opts.db, interimIntervalSeconds: interim, engineOptions: opts.engineOptions });
  const worker = new AccountingWorker({ db: opts.db, dynAuth, engineOptions: opts.engineOptions });
  const server = new RadiusLabServer({ sharedSecret: opts.sharedSecret, authPort: 0, acctPort: 0, authorizer, worker, log: opts.log });
  const { authPort, acctPort } = await server.start();
  const client = new LabNasClient({ secret: opts.sharedSecret, authPort, acctPort });
  return {
    server, nas, client, dynAuth, authorizer, worker,
    disconnectHook: new LabDisconnectHook({ db: opts.db, sender: dynAuth }),
    accessHook: new LabAccessHook({ db: opts.db, sender: dynAuth, interimIntervalSeconds: interim, engineOptions: opts.engineOptions }),
    async stop() { await server.stop(); await nas.stop(); },
  };
}

/** The attributes an Omada-style NAS sends for one client (lab values: loopback NAS IP). */
export function nasIdentity(mac: string, opts: { nasIp?: string; nasId?: string; userName?: string } = {}): RawAttribute[] {
  const omadaMac = mac.toUpperCase().replace(/:/g, "-"); // Omada reports AA-BB-CC-DD-EE-FF
  return [
    attr("User-Name", opts.userName ?? omadaMac),
    attr("Calling-Station-Id", omadaMac),
    attr("Called-Station-Id", "02-00-00-00-AA-01:XcelTech-LAB"),
    attr("NAS-IP-Address", opts.nasIp ?? "127.0.0.1"),
    attr("NAS-Identifier", opts.nasId ?? "lab-nas-1"),
  ];
}

export function accessRequestAttrs(mac: string, opts: { nasIp?: string; userName?: string } = {}): RawAttribute[] {
  return [...nasIdentity(mac, opts), attr("User-Password", mac.toUpperCase().replace(/:/g, "-")), attr("Service-Type", 1)];
}

export function accountingAttrs(
  mac: string,
  a: { status: "start" | "interim" | "stop" | "accounting_on" | "accounting_off"; sessionId: string; at: number; inBytes?: number; outBytes?: number; sessionTime?: number; terminateCause?: number; nasIp?: string },
): RawAttribute[] {
  const status = { start: AcctStatusType.Start, interim: AcctStatusType.InterimUpdate, stop: AcctStatusType.Stop,
    accounting_on: AcctStatusType.AccountingOn, accounting_off: AcctStatusType.AccountingOff }[a.status];
  const i = splitOctets(a.inBytes ?? 0);
  const o = splitOctets(a.outBytes ?? 0);
  const out = [
    ...nasIdentity(mac, { nasIp: a.nasIp }),
    attr("Acct-Status-Type", status), attr("Acct-Session-Id", a.sessionId), attr("Event-Timestamp", a.at),
    attr("Acct-Delay-Time", 0),
  ];
  if (a.status !== "start") {
    out.push(attr("Acct-Input-Octets", i.octets), attr("Acct-Input-Gigawords", i.gigawords),
      attr("Acct-Output-Octets", o.octets), attr("Acct-Output-Gigawords", o.gigawords),
      attr("Acct-Session-Time", a.sessionTime ?? 0));
  }
  if (a.terminateCause !== undefined) out.push(attr("Acct-Terminate-Cause", a.terminateCause));
  return out;
}
