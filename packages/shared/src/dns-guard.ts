// Workaround for node-opcua-hostname under Bun on this machine.
//
// node-opcua resolves the local FQDN during client/server init via
// dns.lookup(hostname) → dns.lookupService(ip). Bun returns the IPv6 link-local
// address with a `%2` zone suffix (e.g. `fe80::...%2`), and node's
// dns.lookupService throws synchronously (ERR_INVALID_ARG_VALUE) inside the
// lookup callback — an uncaught exception. Swallowing that error lets
// node-opcua-hostname fall back to os.hostname() cleanly.
//
// Harmless on Node and Linux/macOS; no-op on Windows.

import dns from "node:dns";

let installed = false;

export function installDnsGuard(): void {
  if (installed) return;
  installed = true;
  if (process.platform === "win32") return;

  const dnsAny = dns as any;
  const original = dnsAny.lookupService.bind(dns);
  dnsAny.lookupService = (
    address: string,
    port: number,
    callback: (...args: any[]) => void,
    ...rest: any[]
  ) => {
    try {
      return original(address, port, callback, ...rest);
    } catch (err) {
      callback(err, "", "");
      return undefined;
    }
  };
}
