import { ensureLanCerts } from './lan-cert.mjs';

const info = ensureLanCerts();
console.log(`LAN HTTPS ready · ${info.dns.includes('localhost') ? 'localhost' : 'local'} and ${info.ips.length} IP SANs · CA: ${info.caDownloadFile}`);
