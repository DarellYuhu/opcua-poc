// Must be the very first import of the process entry point.
//
// node-opcua-hostname runs prepareFQDN() at module *import* time (dns.lookup →
// dns.lookupService), and on Bun the callback throws synchronously on the
// IPv6 link-local address with a `%zone` suffix — an uncaught exception. The
// guard has to be installed before that first async callback fires, so this
// module must be imported ahead of anything that (transitively) imports
// node-opcua.
import { installDnsGuard } from "@laser/shared";

installDnsGuard();
