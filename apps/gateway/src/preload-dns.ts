// Must be the very first import of the process entry point: node-opcua-hostname
// runs prepareFQDN() at module import time, and on Bun that can throw before a
// later installDnsGuard() call gets a chance to run. See apps/mes-client/src/preload-dns.ts.
import { installDnsGuard } from "@laser/shared";

installDnsGuard();
