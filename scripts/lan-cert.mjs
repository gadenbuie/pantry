import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CERT_DIR = path.resolve(process.cwd(), '.lan-certs');
const CA_KEY = path.join(CERT_DIR, 'rootCA.key');
const CA_PEM = path.join(CERT_DIR, 'rootCA.pem');
const CA_CRT = path.join(CERT_DIR, 'Pantry-Local-RootCA.crt');
const SERVER_KEY = path.join(CERT_DIR, 'server.key');
const SERVER_CERT = path.join(CERT_DIR, 'server.pem');
const SERVER_CSR = path.join(CERT_DIR, 'server.csr');
const META_PATH = path.join(CERT_DIR, 'meta.json');
const SNI_FILE = path.join(CERT_DIR, 'openssl-root.cnf');
const SERVER_EXT_FILE = path.join(CERT_DIR, 'openssl-server-ext.cnf');
const SERVER_REQ_FILE = path.join(CERT_DIR, 'openssl-server.cnf');

function openssl(args) {
  const result = spawnSync('openssl', args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  if (result.error?.code === 'ENOENT') {
    throw new Error('OpenSSL was not found. Install openssl (preinstalled on macOS) and re-run.');
  }
  if (result.status !== 0) {
    throw new Error(`openssl ${args[0]} failed:\n${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function certValidForDays(file, days) {
  if (!existsSync(file)) return false;
  const result = spawnSync('openssl', ['x509', '-in', file, '-noout', '-checkend', String(days * 86_400)], {
    encoding: 'utf8'
  });
  return result.status === 0;
}

function getNetworkAddresses() {
  const ips = new Set(['127.0.0.1']);
  const dns = new Set(['localhost']);
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family === 'IPv4' || entry.family === 4) ips.add(entry.address);
    }
  }

  const rawHostname = os.hostname().trim();
  if (rawHostname && /^[a-zA-Z0-9._-]+$/.test(rawHostname)) dns.add(rawHostname);
  if (rawHostname && !rawHostname.endsWith('.local') && /^[a-zA-Z0-9_-]+$/.test(rawHostname)) {
    dns.add(`${rawHostname}.local`);
  }

  // macOS Bonjour name is the most stable address for iPhone bookmarks when Wi-Fi IPs change.
  const scutil = spawnSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8' });
  if (scutil.status === 0) {
    const bonjour = scutil.stdout.trim();
    if (bonjour && /^[a-zA-Z0-9-]+$/.test(bonjour)) dns.add(`${bonjour}.local`);
  }

  const extra = (process.env.PANTRY_LAN_HOST ?? '').trim();
  if (extra && net.isIP(extra)) ips.add(extra);
  else if (extra && /^[a-zA-Z0-9._-]+$/.test(extra)) dns.add(extra);

  return { ips: [...ips].sort(), dns: [...dns].sort() };
}

export function getLanInfo() {
  mkdirSync(CERT_DIR, { recursive: true, mode: 0o700 });
  const { ips, dns } = getNetworkAddresses();
  const sans = [
    ...ips.map((ip) => `IP:${ip}`),
    ...dns.map((name) => `DNS:${name}`)
  ];
  const sansKey = [...sans].sort().join(',');
  return {
    certDir: CERT_DIR,
    caPath: CA_PEM,
    caDownloadFile: CA_CRT,
    serverKeyPath: SERVER_KEY,
    serverCertPath: SERVER_CERT,
    ips,
    dns,
    sans,
    sansKey,
    lanAddresses: [...new Set([...dns.filter((d) => d.includes('.local')), ...ips.filter((ip) => ip !== '127.0.0.1')])]
  };
}

export function ensureLanCerts(force = false) {
  const info = getLanInfo();
  let meta = null;
  try {
    meta = JSON.parse(readFileSync(META_PATH, 'utf8'));
  } catch {
    // Missing metadata simply triggers a clean issue.
  }

  const caValid =
    !force &&
    existsSync(CA_KEY) &&
    certValidForDays(CA_PEM, 365);
  if (!caValid) {
    writeFileSync(
      SNI_FILE,
      `[req]\ndistinguished_name = dn\nx509_extensions = v3_ca\nprompt = no\n[dn]\nCN = Pantry Local Root CA\nO = Pantry Local Development\n[v3_ca]\nbasicConstraints = critical, CA:TRUE\nkeyUsage = critical, keyCertSign, cRLSign\nsubjectKeyIdentifier = hash\n`
    );
    openssl([
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
      '-days', '3650', '-keyout', CA_KEY, '-out', CA_PEM, '-config', SNI_FILE
    ]);
    chmodSync(CA_KEY, 0o600);
    writeFileSync(CA_CRT, readFileSync(CA_PEM));
    meta = null; // Server certificate must be reissued by the new CA.
  }
  writeFileSync(CA_CRT, readFileSync(CA_PEM));

  const serverValid =
    !force &&
    meta?.sansKey === info.sansKey &&
    existsSync(SERVER_KEY) &&
    certValidForDays(SERVER_CERT, 45);

  if (!serverValid) {
    writeFileSync(
      SERVER_REQ_FILE,
      `[req]\ndistinguished_name = dn\nreq_extensions = v3_req\nprompt = no\n[dn]\nCN = Pantry LAN Server\nO = Pantry Local\n[v3_req]\nbasicConstraints = CA:FALSE\nkeyUsage = critical, digitalSignature, keyEncipherment\nextendedKeyUsage = serverAuth\nsubjectAltName = ${info.sans.join(',')}\n`
    );
    writeFileSync(
      SERVER_EXT_FILE,
      `basicConstraints = CA:FALSE\nkeyUsage = critical, digitalSignature, keyEncipherment\nextendedKeyUsage = serverAuth\nsubjectAltName = ${info.sans.join(',')}\n`
    );
    openssl([
      'req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256',
      '-keyout', SERVER_KEY, '-out', SERVER_CSR, '-config', SERVER_REQ_FILE
    ]);
    openssl([
      'x509', '-req', '-in', SERVER_CSR, '-CA', CA_PEM, '-CAkey', CA_KEY, '-CAcreateserial',
      '-out', SERVER_CERT, '-days', '397', '-sha256', '-extfile', SERVER_EXT_FILE
    ]);
    chmodSync(SERVER_KEY, 0o600);
    if (existsSync(SERVER_CSR)) unlinkSync(SERVER_CSR);
    writeFileSync(
      META_PATH,
      JSON.stringify({ version: 1, sansKey: info.sansKey, sans: info.sans, issuedAt: new Date().toISOString() }, null, 2)
    );
  }

  const fingerprint = openssl(['x509', '-in', CA_PEM, '-noout', '-fingerprint', '-sha256']).trim();
  return { ...info, fingerprint };
}

function formatHost(host) {
  return net.isIP(host) === 6 ? `[${host}]` : host;
}

export function printLanInstructions(info) {
  console.log('\nLAN HTTPS certificates ready.');
  console.log(`  Root CA file: ${info.caDownloadFile}`);
  console.log(`  ${info.fingerprint}`);
  console.log('\nOpen on this computer:');
  console.log('  Dev:      https://localhost:5174');
  console.log('  Personal: https://localhost:8443');
  console.log('\nOpen on your phone (use the SAME address every time for the same browser storage):');
  for (const host of info.lanAddresses) {
    const formatted = formatHost(host);
    console.log(`  Dev:      https://${formatted}:5174`);
    console.log(`  Personal: https://${formatted}:8443`);
  }
  console.log('\nPhone certificate trust (one-time setup):');
  console.log('  Option A (file): AirDrop this file to the phone and open it to install the profile:');
  console.log(`    ${info.caDownloadFile}`);
  console.log('  Option B (browser): visit this URL on the phone (continue past the initial warning if needed):');
  console.log(`    https://${formatHost(info.lanAddresses[0])}:8443/lan-root-ca.crt`);
  console.log('  Then on iPhone: Settings > General > VPN & Device Management > install "Pantry Local Root CA",');
  console.log('  and Settings > General > About > Certificate Trust Settings > enable full trust for it.');
  console.log('  (Only the public root certificate is served. The CA private key stays private in .lan-certs.)');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const info = ensureLanCerts(process.argv.includes('--force'));
  printLanInstructions(info);
}
