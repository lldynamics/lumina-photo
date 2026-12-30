import { debugFallback } from './logger.js';
import { browserAddressForListener } from './listenerAddress.mjs';
import os from 'node:os';
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { Bonjour, type Service } from 'bonjour-service';
import QRCode from 'qrcode';
import type { LanAddressInfo, NetworkInfo } from '../types.js';

function isTailscaleIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function isLikelyDockerBridgeAddress(interfaceName: string, ip: string, inContainer: boolean): boolean {
  if (/^(docker\d*|br-[0-9a-f]+|veth|cni\d*|podman\d*)/i.test(interfaceName)) return true;
  if (!inContainer) return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return false;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 10 && parts[1] === 88) return true; // Podman default bridge
  return false;
}

function getIpPriority(ip: string): number {
  if (ip.startsWith('192.168.')) return 1;
  if (ip.startsWith('10.')) return 2;
  const parts = ip.split('.').map(Number);
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 3;
  return 4;
}

function localOnly(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    clean === 'localhost' ||
    clean.startsWith('127.') ||
    clean === '::1' ||
    clean === '::ffff:127.0.0.1'
  );
}

export class LanDiscoveryService {
  private listener: { host: string; port: number } | null = null;
  private bonjour: Bonjour | null = null;
  private service: Service | null = null;
  private mdnsStarted = false;
  private tlsCertificate: X509Certificate | null = null;

  constructor(private readonly createBonjour = (onError: () => void) => new Bonjour({}, onError)) {}

  setTlsCertificate(certificate: X509Certificate | null): void {
    this.tlsCertificate = certificate;
  }

  private supportsHost(host: string, tlsEnabled: boolean): boolean {
    if (!tlsEnabled) return true;
    if (!this.tlsCertificate) return false;
    return Boolean(isIP(host) ? this.tlsCertificate.checkIP(host) :
      this.tlsCertificate.checkHost(host, { subject: 'never' }));
  }

  startMdns(port: number, host = '127.0.0.1', tlsEnabled = false): void {
    this.listener = { host, port };
    if (this.bonjour || host !== '0.0.0.0') return;
    const localHost = os.hostname().replace(/\.local$/i, '') + '.local';
    if (!this.supportsHost(localHost, tlsEnabled)) return;
    try {
      const fail = () => {
        if (this.bonjour === instance) this.stop();
      };
      const instance = this.createBonjour(fail);
      this.bonjour = instance;
      // bonjour-service does not forward multicast-dns socket errors.
      const transport = (instance as unknown as { server: { mdns: NodeJS.EventEmitter } }).server.mdns;
      transport.on('error', fail);
      this.service = instance.publish({
        host: localHost,
        name: 'Lumina 相册',
        type: tlsEnabled ? 'https' : 'http',
        port,
        disableIPv6: true,
        txt: { app: 'lumina-photo' },
      });
      this.service.on('error', fail);
      this.mdnsStarted = this.bonjour === instance;
    } catch {
      this.stop();
    }
  }

  stop(): void {
    const { service, bonjour } = this;
    this.service = null;
    this.bonjour = null;
    this.mdnsStarted = false;
    try { service?.stop?.(); } catch { /* already closed */ debugFallback('lanDiscovery.stopService'); }
    try { bonjour?.destroy(); } catch { /* already closed */ debugFallback('lanDiscovery.closeDiscovery'); }
  }

  async getNetworkInfo(
    port: number,
    host = '127.0.0.1',
    options: { tlsEnabled?: boolean; publicOrigin?: string | null; includeQr?: boolean; inContainer?: boolean } = {},
  ): Promise<NetworkInfo> {
    const includeQr = options.includeQr !== false;
    const inContainer = Boolean(options.inContainer);
    host = this.listener?.host ?? host;
    port = this.listener?.port ?? port;
    const browserHost = browserAddressForListener(host);
    const scheme = options.tlsEnabled ? 'https' : 'http';
    const ifaces = localOnly(host) ? {} : os.networkInterfaces();
    const candidates: Array<{ interfaceName: string; ip: string; isLikelyContainerBridge: boolean }> = [];
    let tailscaleCandidate: { interfaceName: string; ip: string } | null = null;
    const seen = new Set<string>();

    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!addrs) continue;
      for (const addr of addrs) {
        const wildcard = addr.family === 'IPv4' ? '0.0.0.0' : '::';
        if (host !== wildcard && host !== addr.address) continue;
        // Link-local IPv6 needs an interface zone, which browsers cannot use in a URL.
        if (addr.family === 'IPv6' && (addr.scopeid || addr.address.includes('%'))) continue;
        if (!addr.internal && !seen.has(addr.address)) {
          seen.add(addr.address);
          if (isTailscaleIp(addr.address)) {
            if (!tailscaleCandidate) {
              tailscaleCandidate = { interfaceName: name, ip: addr.address };
            }
          } else {
            candidates.push({
              interfaceName: name,
              ip: addr.address,
              isLikelyContainerBridge: isLikelyDockerBridgeAddress(name, addr.address, inContainer),
            });
          }
        }
      }
    }

    candidates.sort(
      (a, b) => Number(a.isLikelyContainerBridge) - Number(b.isLikelyContainerBridge) || getIpPriority(a.ip) - getIpPriority(b.ip),
    );

    const lanAddresses: LanAddressInfo[] = await Promise.all(
      candidates.filter(c => this.supportsHost(c.ip, Boolean(options.tlsEnabled))).map(async (c) => {
        const url = `${scheme}://${isIP(c.ip) === 6 ? `[${c.ip}]` : c.ip}:${port}`;
        const qrSvg = includeQr
          ? await QRCode.toString(url, {
              type: 'svg',
              margin: 1,
              width: 180,
            })
          : '';
        return {
          interfaceName: c.interfaceName,
          ip: c.ip,
          url,
          qrSvg,
          ...(c.isLikelyContainerBridge ? { isLikelyContainerBridge: true } : {}),
        };
      }),
    );

    let tailscaleAddress: LanAddressInfo | null = null;
    if (tailscaleCandidate && this.supportsHost(tailscaleCandidate.ip, Boolean(options.tlsEnabled))) {
      const url = `${scheme}://${tailscaleCandidate.ip}:${port}`;
      const qrSvg = includeQr
        ? await QRCode.toString(url, {
            type: 'svg',
            margin: 1,
            width: 180,
          })
        : '';
      tailscaleAddress = {
        interfaceName: tailscaleCandidate.interfaceName,
        ip: tailscaleCandidate.ip,
        url,
        qrSvg,
      };
    }

    const hostname = os.hostname().replace(/\.local$/i, '');
    const mdnsUrl =
      this.mdnsStarted && hostname ? `${scheme}://${hostname}.local:${port}` : null;
    const publicUrl = options.publicOrigin ?? null;
    const publicQrSvg = includeQr && publicUrl ? await QRCode.toString(publicUrl, { type: 'svg', margin: 1, width: 180 }) : null;

    return {
      port,
      hostname,
      mdnsUrl,
      localUrl: browserHost && this.supportsHost(browserHost, Boolean(options.tlsEnabled))
        ? `${scheme}://${isIP(browserHost) === 6 ? `[${browserHost}]` : browserHost}:${port}` : null,
      tlsEnabled: Boolean(options.tlsEnabled),
      inContainer,
      publicUrl,
      publicQrSvg,
      lanAddresses,
      tailscaleAddress,
    };
  }
}
