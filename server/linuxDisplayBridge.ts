import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveHelperPath } from './terminalManager';
import { mediaBridge } from './mediaBridge';

let ipv6ProbePromise: Promise<boolean> | null = null;
let googleIpv6Blocked = false;
let ipv4ProxyServer: http.Server | null = null;
let ipv4ProxyPort = 0;
let ipv4ProxyPromise: Promise<number> | null = null;

function probeHostHttpCode(hostname: string, family: 4 | 6, timeoutMs = 2400): Promise<number> {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname,
        port: 443,
        path: '/',
        method: 'HEAD',
        family,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode || 0);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(0);
    });
    req.on('error', () => {
      resolve(0);
    });
    req.end();
  });
}

function patchGaiConfPreferIpv4(): void {
  const gaiPath = '/etc/gai.conf';
  try {
    if (!fs.existsSync(gaiPath)) return;
    const content = fs.readFileSync(gaiPath, 'utf-8');
    const hasActiveRule = content
      .split(/\r?\n/)
      .some((line) => /^\s*precedence\s+::ffff:0:0\/96\s+100\b/.test(line));
    if (hasActiveRule) return;
    fs.appendFileSync(gaiPath, '\n# TamgaVDesktop: prefer IPv4 when host IPv6 is blocked\nprecedence ::ffff:0:0/96  100\n', 'utf-8');
  } catch {
    // Non-root installs can still rely on GODEBUG/NODE_OPTIONS env preferences
  }
}

function isIpv6FallbackNeededByGai(): boolean {
  if (googleIpv6Blocked) return true;
  try {
    if (fs.existsSync('/etc/gai.conf')) {
      const txt = fs.readFileSync('/etc/gai.conf', 'utf-8');
      if (txt.split(/\r?\n/).some((l) => /^\s*precedence\s+::ffff:0:0\/96\s+100\b/.test(l))) {
        googleIpv6Blocked = true;
      }
    }
  } catch {}
  return googleIpv6Blocked;
}

/**
 * Starts a local loopback HTTP/CONNECT tunnel that forces outbound TCP connections to use IPv4
 * (`family: 4`) without inspecting or terminating TLS. Chromium & Electron ignore `/etc/gai.conf`
 * on Linux, so routing them via this local IPv4 forwarder prevents Google `403` errors on broken
 * VPS IPv6 prefixes (e.g. `signaler-pa.clients6.google.com` during QR verification).
 */
export async function ensureIpv4LoopbackProxy(): Promise<number> {
  if (process.platform !== 'linux') return 0;
  if (ipv4ProxyPort > 0 && ipv4ProxyServer) return ipv4ProxyPort;
  if (ipv4ProxyPromise) return ipv4ProxyPromise;

  ipv4ProxyPromise = new Promise<number>((resolve) => {
    try {
      const srv = http.createServer((req, res) => {
        if (!req.url) {
          res.writeHead(400);
          res.end('Bad Request');
          return;
        }
        let target: URL;
        try {
          target = new URL(req.url);
        } catch {
          res.writeHead(400);
          res.end('Invalid URL');
          return;
        }
        const headers: http.OutgoingHttpHeaders = { ...req.headers };
        delete headers['proxy-connection'];
        const up = http.request(
          {
            hostname: target.hostname,
            port: Number(target.port) || 80,
            path: `${target.pathname}${target.search}`,
            method: req.method,
            headers,
            family: 4,
          },
          (upRes) => {
            res.writeHead(upRes.statusCode || 502, upRes.headers);
            upRes.pipe(res);
          }
        );
        up.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.on('error', () => up.destroy());
        req.pipe(up);
      });

      srv.on('connect', (req, clientSock, head) => {
        const raw = req.url || '';
        const lastColon = raw.lastIndexOf(':');
        const host = (lastColon > 0 ? raw.slice(0, lastColon) : raw).replace(/^\[|\]$/g, '');
        const port = Number(lastColon > 0 ? raw.slice(lastColon + 1) : 443) || 443;
        if (!host) {
          clientSock.destroy();
          return;
        }
        const upstream = net.connect({ host, port, family: 4 }, () => {
          upstream.setNoDelay(true);
          if ('setNoDelay' in clientSock && typeof clientSock.setNoDelay === 'function') {
            clientSock.setNoDelay(true);
          }
          clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length > 0) upstream.write(head);
          upstream.pipe(clientSock);
          clientSock.pipe(upstream);
        });
        upstream.on('error', () => clientSock.destroy());
        clientSock.on('error', () => upstream.destroy());
      });

      srv.on('error', () => {
        resolve(0);
      });

      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        ipv4ProxyServer = srv;
        ipv4ProxyPort = addr && typeof addr === 'object' ? addr.port : 0;
        srv.unref();
        resolve(ipv4ProxyPort);
      });
    } catch {
      resolve(0);
    }
  });

  return ipv4ProxyPromise;
}

export function getIpv4ProxyPort(): number {
  return ipv4ProxyPort;
}

/**
 * Probes Google API endpoints over IPv6 vs IPv4 once at startup. If IPv6 is 403-blocked
 * (common on VPS IPv6 prefixes), enables system/glibc IPv4 precedence AND spins up the
 * loopback IPv4 relay so Chrome, Antigravity, and Electron apps never hit 403 on IPv6.
 */
export async function ensureGoogleApiIpv4Preference(): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  if (!ipv6ProbePromise) {
    ipv6ProbePromise = (async () => {
      const [ccV6, ccV4, sigV6, sigV4] = await Promise.all([
        probeHostHttpCode('daily-cloudcode-pa.googleapis.com', 6),
        probeHostHttpCode('daily-cloudcode-pa.googleapis.com', 4),
        probeHostHttpCode('signaler-pa.clients6.google.com', 6),
        probeHostHttpCode('signaler-pa.clients6.google.com', 4),
      ]);
      const ccBlocked = ccV4 > 0 && ccV4 !== 403 && ccV4 < 500 && (ccV6 === 403 || ccV6 === 0);
      const sigBlocked = sigV4 > 0 && sigV4 !== 403 && sigV4 < 500 && (sigV6 === 403 || sigV6 === 0);
      if (ccBlocked || sigBlocked || isIpv6FallbackNeededByGai()) {
        googleIpv6Blocked = true;
        patchGaiConfPreferIpv4();
        await ensureIpv4LoopbackProxy();
      }
      return googleIpv6Blocked;
    })();
  }
  return ipv6ProbePromise;
}

export function applyIpv4PreferenceToEnv<T extends Record<string, string | undefined>>(env: T): T {
  if (process.platform !== 'linux') return env;
  isIpv6FallbackNeededByGai();
  const mut = env as Record<string, string | undefined>;
  const existingGodebug = String(mut.GODEBUG || '');
  if (!/\bnetdns=/.test(existingGodebug)) {
    mut.GODEBUG = existingGodebug ? `${existingGodebug},netdns=cgo` : 'netdns=cgo';
  }
  const existingNodeOpts = String(mut.NODE_OPTIONS || '');
  if (!existingNodeOpts.includes('--dns-result-order=')) {
    mut.NODE_OPTIONS = existingNodeOpts
      ? `${existingNodeOpts} --dns-result-order=ipv4first`
      : '--dns-result-order=ipv4first';
  }
  return env;
}

let cachedDevShmOk: boolean | null = null;
function hasSufficientDevShm(): boolean {
  if (cachedDevShmOk !== null) return cachedDevShmOk;
  try {
    const stat = fs.statfsSync('/dev/shm');
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    cachedDevShmOk = freeBytes >= 256 * 1024 * 1024;
  } catch {
    cachedDevShmOk = false;
  }
  return cachedDevShmOk;
}

function buildChromiumRuntimeFlags(
  isRoot: boolean,
  isBrowser: boolean,
  alreadyHas: (flag: string) => boolean
): string[] {
  const flags: string[] = [];
  if (isRoot && !alreadyHas('--no-sandbox')) flags.push('--no-sandbox');
  if (isBrowser) {
    if (!alreadyHas('--test-type')) flags.push('--test-type');
    if (!alreadyHas('--no-first-run')) flags.push('--no-first-run');
    if (!alreadyHas('--no-default-browser-check')) flags.push('--no-default-browser-check');
    if (!alreadyHas('--metrics-recording-only')) flags.push('--metrics-recording-only');
    if (!alreadyHas('--no-pings')) flags.push('--no-pings');
  }
  if (!alreadyHas('--disable-gpu')) flags.push('--disable-gpu');
  if (!alreadyHas('--disable-gpu-compositing')) flags.push('--disable-gpu-compositing');
  if (!alreadyHas('--disable-gpu-vsync')) flags.push('--disable-gpu-vsync');
  if (!alreadyHas('--num-raster-threads')) {
    const rasterThreads = Math.min(4, Math.max(2, os.cpus().length || 2));
    flags.push(`--num-raster-threads=${rasterThreads}`);
  }
  if (!alreadyHas('--enable-smooth-scrolling') && !alreadyHas('--disable-smooth-scrolling')) {
    flags.push('--enable-smooth-scrolling');
  }
  if (!alreadyHas('--disable-renderer-backgrounding')) flags.push('--disable-renderer-backgrounding');
  if (!alreadyHas('--disable-background-timer-throttling')) {
    flags.push('--disable-background-timer-throttling');
  }
  if (!alreadyHas('--wm-window-animations-disabled')) flags.push('--wm-window-animations-disabled');
  if (!alreadyHas('--disable-features')) {
    flags.push(
      '--disable-features=UseChromeOSDirectVideoDecoder,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion'
    );
  }
  if (ipv4ProxyPort > 0 && !alreadyHas('--proxy-server')) {
    flags.push(`--proxy-server=http://127.0.0.1:${ipv4ProxyPort}`);
    if (!alreadyHas('--proxy-bypass-list')) {
      flags.push("'--proxy-bypass-list=<-loopback>;localhost;127.0.0.1'");
    }
  }
  if (!hasSufficientDevShm() && !alreadyHas('--disable-dev-shm-usage')) {
    flags.push('--disable-dev-shm-usage');
  }
  return flags;
}

export interface X11StreamConfig {
  fps?: number;
  maxQuality?: number;
  motionQuality?: number;
  dynamicDrop?: boolean;
  settleMs?: number;
  smoothBuffer?: boolean;
}

export interface BridgeEndpointInfo {
  url: string;
  token: string;
}

export interface LinuxAppSessionOptions {
  sessionId: string;
  desktopId: string;
  appId: string;
  appName: string;
  command: string;
  initialUrl?: string;
  initialFiles?: string[];
  reuseExisting?: boolean;
  needsNoSandbox?: boolean;
  desktopDataRoot: string;
  bridgeInfo?: BridgeEndpointInfo;
  width?: number;
  height?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  fps?: number;
  quality?: number;
  maxQuality?: number;
  motionQuality?: number;
  dynamicDrop?: boolean;
  settleMs?: number;
  smoothBuffer?: boolean;
  enableAudio?: boolean;
}

const TAMGA_OPEN_URL_PYTHON = `#!/usr/bin/env python3
import json
import os
import re
import sys
import urllib.request

REAL_XDG_OPEN = '/usr/bin/xdg-open'
SCHEME_RE = re.compile(r'^[a-zA-Z][a-zA-Z0-9+.-]*:')

def fallback_xdg(args):
    if os.path.exists(REAL_XDG_OPEN):
        os.execv(REAL_XDG_OPEN, [REAL_XDG_OPEN] + args)
    sys.exit(0)

def load_bridge_cfg():
    url = os.environ.get('TAMGA_BRIDGE_URL', '')
    token = os.environ.get('TAMGA_BRIDGE_TOKEN', '')
    desktop_id = os.environ.get('TAMGA_DESKTOP_ID', '')
    try:
        here = os.path.dirname(os.path.abspath(__file__))
        cfg_path = os.path.normpath(os.path.join(here, '..', 'share', 'tamga-bridge.json'))
        if os.path.exists(cfg_path):
            with open(cfg_path, 'r', encoding='utf-8') as f:
                data = json.load(f)
            url = data.get('bridgeUrl') or url
            token = data.get('token') or token
            desktop_id = desktop_id or data.get('desktopId') or 'main'
    except Exception:
        pass
    return url, token, desktop_id or 'main'

def main():
    args = sys.argv[1:]
    if not args or '--help' in args or '--version' in args or '--manual' in args:
        fallback_xdg(args)

    target = None
    for a in args:
        if not a.startswith('-'):
            target = a
            break

    if not target or not SCHEME_RE.match(target) or target.lower().startswith('file:'):
        fallback_xdg(args)

    bridge_url, token, desktop_id = load_bridge_cfg()
    if not bridge_url or not token:
        fallback_xdg(args)

    payload = json.dumps({
        'token': token,
        'desktopId': desktop_id,
        'sessionId': os.environ.get('TAMGA_SESSION_ID', ''),
        'appId': os.environ.get('TAMGA_APP_ID', ''),
        'url': target,
    }).encode('utf-8')

    try:
        req = urllib.request.Request(
            bridge_url,
            data=payload,
            headers={'Content-Type': 'application/json'},
            method='POST',
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            resp.read()
        sys.exit(0)
    except Exception:
        sys.exit(1)

if __name__ == '__main__':
    main()
`;

const TAMGA_GIO_PYTHON = `#!/usr/bin/env python3
import os
import re
import sys

REAL_GIO = '/usr/bin/gio'
SCHEME_RE = re.compile(r'^[a-zA-Z][a-zA-Z0-9+.-]*:')

args = sys.argv[1:]
if len(args) >= 2 and args[0] == 'open':
    target = None
    for a in args[1:]:
        if not a.startswith('-'):
            target = a
            break
    if target and SCHEME_RE.match(target) and not target.lower().startswith('file:'):
        here = os.path.dirname(os.path.abspath(__file__))
        opener = os.path.join(here, 'tamga-open-url')
        os.execv(opener, [opener, target])

if os.path.exists(REAL_GIO):
    os.execv(REAL_GIO, [REAL_GIO] + args)
sys.exit(0)
`;

export function ensureDesktopUrlHandlerShims(
  desktopDataRoot: string,
  desktopId: string,
  bridge?: BridgeEndpointInfo
): { binDir: string; xdgConfigHome: string; xdgDataHome: string } {
  const localDir = path.join(desktopDataRoot, '.local');
  const binDir = path.join(localDir, 'bin');
  const xdgDataHome = path.join(localDir, 'share');
  const appsDir = path.join(xdgDataHome, 'applications');
  const xdgConfigHome = path.join(desktopDataRoot, '.config');

  try {
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(appsDir, { recursive: true });
    fs.mkdirSync(xdgConfigHome, { recursive: true });

    if (bridge?.url && bridge?.token) {
      fs.writeFileSync(
        path.join(xdgDataHome, 'tamga-bridge.json'),
        JSON.stringify(
          {
            bridgeUrl: bridge.url,
            token: bridge.token,
            desktopId,
          },
          null,
          2
        ),
        'utf-8'
      );
    }

    const writeExec = (filePath: string, content: string) => {
      fs.writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o755 });
      fs.chmodSync(filePath, 0o755);
    };

    const openUrlBin = path.join(binDir, 'tamga-open-url');
    writeExec(openUrlBin, TAMGA_OPEN_URL_PYTHON);
    writeExec(path.join(binDir, 'xdg-open'), TAMGA_OPEN_URL_PYTHON);
    writeExec(path.join(binDir, 'gio'), TAMGA_GIO_PYTHON);

    const browserForwarder = `#!/bin/sh\nexec "${openUrlBin}" "$@"\n`;
    for (const alias of ['x-www-browser', 'sensible-browser', 'gnome-www-browser']) {
      writeExec(path.join(binDir, alias), browserForwarder);
    }

    const schemes = [
      'x-scheme-handler/http',
      'x-scheme-handler/https',
      'text/html',
      'x-scheme-handler/antigravity',
      'x-scheme-handler/vscode',
      'x-scheme-handler/vscode-insiders',
      'x-scheme-handler/vscodium',
      'x-scheme-handler/cursor',
      'x-scheme-handler/obsidian',
      'x-scheme-handler/discord',
      'x-scheme-handler/tg',
    ];

    fs.writeFileSync(
      path.join(appsDir, 'tamga-url-handler.desktop'),
      [
        '[Desktop Entry]',
        'Version=1.0',
        'Type=Application',
        'Name=Google Chrome (TamgaVDesktop)',
        `Exec="${openUrlBin}" %u`,
        'StartupNotify=false',
        'Terminal=false',
        'NoDisplay=true',
        `MimeType=${schemes.join(';')};`,
        '',
      ].join('\n'),
      'utf-8'
    );

    fs.writeFileSync(
      path.join(xdgConfigHome, 'mimeapps.list'),
      [
        '[Default Applications]',
        ...schemes.map((s) => `${s}=tamga-url-handler.desktop`),
        '',
        '[Added Associations]',
        ...schemes.map((s) => `${s}=tamga-url-handler.desktop;`),
        '',
      ].join('\n'),
      'utf-8'
    );
  } catch {}

  return { binDir, xdgConfigHome, xdgDataHome };
}

export interface LinuxAppSubscriber {
  onVideoFrame: (jpegBytes: Buffer, done?: () => void) => void;
  onAudioChunk: (pcm16Bytes: Buffer) => void;
  onEvent: (event: { type: string; [key: string]: unknown }) => void;
}

interface ViewStream {
  viewId: string;
  title: string;
  width: number;
  height: number;
  hasGeometry: boolean;
  targetMode: 'root' | 'pixmap';
  targetWid: string | number;
  offsetX: number;
  offsetY: number;
  lastFrame: Buffer | null;
  streamerProc: ChildProcess | null;
  webrtcProc?: ChildProcess | null;
  webrtcBuf?: string;
  streamerMode: 'xdamage' | 'ffmpeg';
  resizeTimer: ReturnType<typeof setTimeout> | null;
  clientAckActive: boolean;
  subscribers: Set<LinuxAppSubscriber>;
}

const DEFAULT_SCREEN_W = 1440;
const DEFAULT_SCREEN_H = 840;

const PROFILE_LOCKED_APPS = new Set([
  'firefox',
  'firefox-esr',
  'thunderbird',
  'chrome',
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'brave',
  'brave-browser',
  'antigravity',
]);

function findFreeDisplay(inUse: Set<number>): number {
  for (let d = 100; d < 250; d++) {
    if (inUse.has(d)) continue;
    if (!fs.existsSync(`/tmp/.X11-unix/X${d}`) && !fs.existsSync(`/tmp/.X${d}-lock`)) {
      return d;
    }
  }
  return 100 + Math.floor(Math.random() * 100);
}

function hasTurboJpegAndXDamage(): boolean {
  const tjCandidates = [
    '/lib/x86_64-linux-gnu/libturbojpeg.so.0',
    '/usr/lib/x86_64-linux-gnu/libturbojpeg.so.0',
    '/lib/aarch64-linux-gnu/libturbojpeg.so.0',
    '/usr/lib/aarch64-linux-gnu/libturbojpeg.so.0',
    '/usr/lib/libturbojpeg.so.0',
  ];
  const dmgCandidates = [
    '/lib/x86_64-linux-gnu/libXdamage.so.1',
    '/usr/lib/x86_64-linux-gnu/libXdamage.so.1',
    '/lib/aarch64-linux-gnu/libXdamage.so.1',
    '/usr/lib/aarch64-linux-gnu/libXdamage.so.1',
    '/usr/lib/libXdamage.so.1',
  ];
  return tjCandidates.some((p) => fs.existsSync(p)) && dmgCandidates.some((p) => fs.existsSync(p));
}

function buildOpenboxRcXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <resistance><strength>0</strength><screen_edge_strength>0</screen_edge_strength></resistance>
  <focus><focusNew>yes</focusNew><followMouse>no</followMouse></focus>
  <placement><policy>Smart</policy><center>no</center></placement>
  <theme><name>Clearlooks</name><titleLayout>NLIMC</titleLayout><keepBorder>no</keepBorder></theme>
  <desktops><number>1</number></desktops>
  <margins><top>0</top><bottom>0</bottom><left>0</left><right>0</right></margins>
  <applications>
    <application class="*">
      <decor>no</decor>
      <maximized>no</maximized>
    </application>
  </applications>
</openbox_config>
`;
}

function clampDim(w: number, h: number, maxW = 1920, maxH = 1080): { width: number; height: number } {
  const cw = Math.max(240, Math.min(maxW, Math.round(w || 720)));
  const ch = Math.max(180, Math.min(maxH, Math.round(h || 480)));
  return {
    width: cw - (cw % 2),
    height: ch - (ch % 2),
  };
}

export class LinuxAppSession {
  public readonly sessionId: string;
  public readonly desktopId: string;
  public readonly appId: string;
  public readonly appName: string;
  public readonly displayNum: number;
  public readonly displayStr: string;
  public title: string;
  public cursor = 'default';
  public width: number;
  public height: number;
  public startedAt = Date.now();

  private readonly screenWidth: number;
  private readonly screenHeight: number;
  private fps: number;
  private quality: number;
  private maxQuality: number;
  private motionQuality: number;
  private dynamicDrop: boolean;
  private settleMs: number;
  private smoothBuffer: boolean;
  private clientRttMs = 40;
  private enableAudio: boolean;
  private desktopDataRoot: string;
  private command: string;
  private initialUrl: string;
  private initialFiles: string[];
  private bridgeInfo?: BridgeEndpointInfo;
  private needsNoSandbox: boolean;
  private tempDir: string;
  private baseEnv: NodeJS.ProcessEnv = {};

  private xvfbProc: ChildProcess | null = null;
  private openboxProc: ChildProcess | null = null;
  private appProc: ChildProcess | null = null;
  private x11BridgeProc: ChildProcess | null = null;
  private parecProc: ChildProcess | null = null;
  private pulseSinkName = '';

  private views = new Map<string, ViewStream>();
  private hadWindow = false;
  private closed = false;
  private onCloseCb: () => void;
  private onClipboardCb?: (text: string) => void;

  constructor(
    opts: LinuxAppSessionOptions,
    displayNum: number,
    onCloseCb: () => void,
    onClipboardCb?: (text: string) => void
  ) {
    this.sessionId = opts.sessionId;
    this.desktopId = opts.desktopId;
    this.appId = opts.appId;
    this.appName = opts.appName;
    this.title = opts.appName;
    this.command = opts.command;
    this.initialUrl = opts.initialUrl ? opts.initialUrl.trim() : '';
    this.initialFiles = Array.isArray(opts.initialFiles) ? opts.initialFiles.filter(Boolean) : [];
    this.bridgeInfo = opts.bridgeInfo;
    this.needsNoSandbox = Boolean(opts.needsNoSandbox);
    this.desktopDataRoot = opts.desktopDataRoot;
    this.displayNum = displayNum;
    this.displayStr = `:${displayNum}`;

    const rawScreenW = Math.max(1920, Math.min(2560, Math.round(opts.viewportWidth || DEFAULT_SCREEN_W)));
    const rawScreenH = Math.max(1080, Math.min(1440, Math.round(opts.viewportHeight || DEFAULT_SCREEN_H)));
    this.screenWidth = rawScreenW - (rawScreenW % 2);
    this.screenHeight = rawScreenH - (rawScreenH % 2);

    const dims = clampDim(opts.width || 720, opts.height || 480, this.screenWidth, this.screenHeight);
    this.width = dims.width;
    this.height = dims.height;
    this.fps = Math.max(8, Math.min(60, opts.fps || 60));
    this.quality = Math.max(2, Math.min(10, opts.quality || 4));
    this.maxQuality = Math.max(45, Math.min(95, opts.maxQuality ?? Math.max(60, Math.min(88, 92 - this.quality * 4))));
    this.motionQuality = Math.max(30, Math.min(this.maxQuality, opts.motionQuality ?? Math.max(40, this.maxQuality - 24)));
    this.dynamicDrop = opts.dynamicDrop ?? true;
    this.settleMs = Math.max(100, Math.min(1200, opts.settleMs ?? 200));
    this.smoothBuffer = Boolean(opts.smoothBuffer);
    this.enableAudio = opts.enableAudio ?? true;
    this.tempDir = path.join(
      os.tmpdir(),
      `tamga-gui-${this.sessionId.replace(/[^a-z0-9_-]/gi, '')}`
    );
    this.onCloseCb = onCloseCb;
    this.onClipboardCb = onClipboardCb;

    // Seed primary view 'main' (initial native dimensions are populated when app maps)
    this.views.set('main', {
      viewId: 'main',
      title: this.appName,
      width: this.width,
      height: this.height,
      hasGeometry: false,
      targetMode: 'root',
      targetWid: 0,
      offsetX: 0,
      offsetY: 0,
      lastFrame: null,
      streamerProc: null,
      streamerMode: 'xdamage',
      resizeTimer: null,
      clientAckActive: false,
      subscribers: new Set(),
    });
  }

  public isSmoothBufferEnabled(): boolean {
    return this.smoothBuffer;
  }

  public updateClientRtt(rttMs: number, viewId?: string): void {
    if (this.closed || !Number.isFinite(rttMs)) return;
    this.clientRttMs = Math.max(2, Math.min(1200, Math.round(rttMs)));
    const payload = JSON.stringify({ type: 'net_stats', rtt_ms: this.clientRttMs }) + '\n';
    const targets = viewId ? [this.views.get(viewId)].filter(Boolean) : Array.from(this.views.values());
    for (const v of targets) {
      if (v && v.streamerMode === 'xdamage' && v.streamerProc?.stdin?.writable) {
        try {
          v.streamerProc.stdin.write(payload);
        } catch {}
      }
    }
  }

  public reportCongestion(level: 0 | 1 | 2, viewId?: string): void {
    if (this.closed) return;
    const payload = JSON.stringify({ type: 'congestion', level }) + '\n';
    const targets = viewId ? [this.views.get(viewId)].filter(Boolean) : Array.from(this.views.values());
    for (const v of targets) {
      if (v && v.streamerMode === 'xdamage' && v.streamerProc?.stdin?.writable) {
        try {
          v.streamerProc.stdin.write(payload);
        } catch {}
      }
    }
  }

  public updateStreamConfig(cfg: X11StreamConfig): void {
    if (typeof cfg.fps === 'number' && Number.isFinite(cfg.fps)) {
      this.fps = Math.max(8, Math.min(60, Math.round(cfg.fps)));
    }
    if (typeof cfg.maxQuality === 'number' && Number.isFinite(cfg.maxQuality)) {
      this.maxQuality = Math.max(45, Math.min(95, Math.round(cfg.maxQuality)));
    }
    if (typeof cfg.motionQuality === 'number' && Number.isFinite(cfg.motionQuality)) {
      this.motionQuality = Math.max(30, Math.min(this.maxQuality, Math.round(cfg.motionQuality)));
    }
    if (typeof cfg.dynamicDrop === 'boolean') {
      this.dynamicDrop = cfg.dynamicDrop;
    }
    if (typeof cfg.settleMs === 'number' && Number.isFinite(cfg.settleMs)) {
      this.settleMs = Math.max(100, Math.min(1200, Math.round(cfg.settleMs)));
    }
    if (typeof cfg.smoothBuffer === 'boolean') {
      this.smoothBuffer = cfg.smoothBuffer;
    }
    const payload =
      JSON.stringify({
        type: 'stream_config',
        fps: this.fps,
        max_quality: this.maxQuality,
        motion_quality: this.motionQuality,
        dynamic_drop: this.dynamicDrop,
        settle_ms: this.settleMs,
        smooth_buffer: this.smoothBuffer,
        rtt_ms: this.clientRttMs,
      }) + '\n';
    for (const v of this.views.values()) {
      if (v.streamerMode === 'xdamage' && v.streamerProc?.stdin?.writable) {
        try {
          v.streamerProc.stdin.write(payload);
        } catch {}
      }
    }
  }

  public async start(): Promise<void> {
    fs.mkdirSync(this.tempDir, { recursive: true });
    const obRcPath = path.join(this.tempDir, 'rc.xml');
    fs.writeFileSync(obRcPath, buildOpenboxRcXml(), 'utf-8');

    // Run IPv6/IPv4 Google API check + start Xvfb concurrently so first launch pays zero extra latency
    const [, ] = await Promise.all([
      ensureGoogleApiIpv4Preference(),
      (async () => {
        this.xvfbProc = spawn(
          'Xvfb',
          [
            this.displayStr,
            '-screen',
            '0',
            `${this.screenWidth}x${this.screenHeight}x24`,
            '-dpi',
            '96',
            '-nolisten',
            'tcp',
            '-ac',
            '+extension',
            'GLX',
            '+extension',
            'RANDR',
            '+extension',
            'DAMAGE',
            '+extension',
            'XFIXES',
            '+extension',
            'Composite',
            '+render',
            '-noreset',
          ],
          { stdio: 'ignore' }
        );

        const xSocket = `/tmp/.X11-unix/X${this.displayNum}`;
        for (let i = 0; i < 60; i++) {
          if (fs.existsSync(xSocket)) break;
          await new Promise((r) => setTimeout(r, 35));
        }
      })(),
    ]);

    const { binDir, xdgConfigHome, xdgDataHome } = ensureDesktopUrlHandlerShims(
      this.desktopDataRoot,
      this.desktopId,
      this.bridgeInfo
    );
    const sysPath =
      process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
    const hasHardwareGpu = fs.existsSync('/dev/dri/renderD128');

    const baseEnv: NodeJS.ProcessEnv = applyIpv4PreferenceToEnv({
      ...process.env,
      PATH: `${binDir}:${sysPath}`,
      BROWSER: path.join(binDir, 'tamga-open-url'),
      XDG_CONFIG_HOME: xdgConfigHome,
      XDG_DATA_HOME: xdgDataHome,
      XDG_DATA_DIRS: `${xdgDataHome}:/usr/local/share:/usr/share`,
      TAMGA_DESKTOP_ID: this.desktopId,
      TAMGA_SESSION_ID: this.sessionId,
      TAMGA_APP_ID: this.appId,
      ...(this.bridgeInfo
        ? {
            TAMGA_BRIDGE_URL: this.bridgeInfo.url,
            TAMGA_BRIDGE_TOKEN: this.bridgeInfo.token,
          }
        : {}),
      DISPLAY: this.displayStr,
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      XDG_RUNTIME_DIR: this.tempDir,
      GDK_SCALE: '1',
      QT_QPA_PLATFORM: 'xcb',
      QT_AUTO_SCREEN_SCALE_FACTOR: '0',
      QT_X11_NO_MITSHM: '0',
      MOZ_ENABLE_WAYLAND: '0',
      GTK_CSD: '0',
      GTK_OVERLAY_SCROLLING: '0',
      NO_AT_BRIDGE: '1',
      XCURSOR_THEME: 'DMZ-White',
      ...(!hasHardwareGpu
        ? {
            LIBGL_ALWAYS_SOFTWARE: '1',
            GALLIUM_DRIVER: 'llvmpipe',
            MESA_GL_VERSION_OVERRIDE: '4.5',
            MESA_GLSL_VERSION_OVERRIDE: '450',
          }
        : {}),
    });
    delete baseEnv.DBUS_SESSION_BUS_ADDRESS;
    this.baseEnv = baseEnv;

    // 2. Start borderless Openbox window manager (~4MB RAM)
    this.openboxProc = spawn('openbox', ['--config-file', obRcPath], {
      env: baseEnv,
      stdio: 'ignore',
    });

    // 3. Optional PulseAudio sink
    if (this.enableAudio) {
      this.setupPulseAudio(baseEnv);
    }

    // 4. Event-driven X11/XTest + XFixes cursor + XComposite bridge
    this.startX11Bridge(baseEnv);

    // 5. Launch real Linux GUI app (native sizing determined by the program)
    this.launchTargetApp(baseEnv);

    // 6. Start zero-idle XDamage+TurboJPEG capture for 'main' view
    const mainView = this.views.get('main')!;
    this.startViewStreamer(mainView);
  }

  private setupPulseAudio(baseEnv: NodeJS.ProcessEnv): void {
    try {
      if (!mediaBridge.ensurePulseRunning()) return;
      const paEnv = mediaBridge.getPulseEnv();
      if (paEnv.PULSE_SERVER) baseEnv.PULSE_SERVER = paEnv.PULSE_SERVER;
      if (paEnv.PULSE_RUNTIME_PATH) baseEnv.PULSE_RUNTIME_PATH = paEnv.PULSE_RUNTIME_PATH;
      if (paEnv.PULSE_STATE_PATH) baseEnv.PULSE_STATE_PATH = paEnv.PULSE_STATE_PATH;

      const sinkName = `tamga_${this.sessionId.replace(/[^a-z0-9]/gi, '').slice(-10)}`;
      try {
        execSync(
          `pactl load-module module-null-sink sink_name=${sinkName} sink_properties=device.description=${sinkName}`,
          { env: paEnv, stdio: 'ignore', timeout: 1500 }
        );
        this.pulseSinkName = sinkName;
        baseEnv.PULSE_SINK = sinkName;
        this.startAudioCapture(sinkName);
      } catch {}
      try {
        const mic = mediaBridge.ensureVirtualMic(this.desktopId);
        if (mic.ready) {
          baseEnv.PULSE_SOURCE = mic.sourceName;
        }
      } catch {}
    } catch {}
  }

  private startAudioCapture(sinkName: string): void {
    try {
      const parec = spawn(
        'parec',
        ['-d', `${sinkName}.monitor`, '--rate=24000', '--channels=1', '--format=s16le', '--latency-msec=45'],
        { env: mediaBridge.getPulseEnv(), stdio: ['ignore', 'pipe', 'ignore'] }
      );
      this.parecProc = parec;

      const CHUNK_BYTES = 2048;
      let pcmBuf = Buffer.alloc(0);

      parec.stdout?.on('data', (chunk: Buffer) => {
        if (this.closed) return;
        const audioView = this.views.get('main') || this.views.values().next().value;
        if (!audioView || audioView.subscribers.size === 0) return;

        pcmBuf = Buffer.concat([pcmBuf, chunk]);
        while (pcmBuf.length >= CHUNK_BYTES) {
          const slice = pcmBuf.subarray(0, CHUNK_BYTES);
          pcmBuf = pcmBuf.subarray(CHUNK_BYTES);

          let peak = 0;
          for (let i = 0; i < slice.length; i += 2) {
            const v = Math.abs(slice.readInt16LE(i));
            if (v > peak) peak = v;
            if (peak > 45) break;
          }
          if (peak > 45) {
            for (const sub of audioView.subscribers) {
              sub.onAudioChunk(slice);
            }
          }
        }
      });
    } catch {}
  }

  private getEventHostView(): ViewStream | undefined {
    const main = this.views.get('main');
    if (main && main.subscribers.size > 0) return main;
    for (const v of this.views.values()) {
      if (v.subscribers.size > 0) return v;
    }
    return main;
  }

  private startX11Bridge(baseEnv: NodeJS.ProcessEnv): void {
    const scriptPath = resolveHelperPath('x11_bridge.py');
    const proc = spawn(
      'python3',
      ['-u', scriptPath, this.displayStr, String(this.screenWidth), String(this.screenHeight)],
      {
        env: baseEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    this.x11BridgeProc = proc;
    proc.stdin?.on('error', () => {});
    proc.stderr?.on('data', (err: Buffer) => {
      const msg = err.toString('utf-8').trim();
      if (msg) console.error(`[x11_bridge ${this.displayStr}]`, msg);
    });

    let lineBuf = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      lineBuf += chunk.toString('utf-8');
      let idx = lineBuf.indexOf('\n');
      while (idx !== -1) {
        const line = lineBuf.slice(0, idx).trim();
        lineBuf = lineBuf.slice(idx + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            this.handleBridgeEvent(msg);
          } catch {}
        }
        idx = lineBuf.indexOf('\n');
      }
    });
  }

  private handleBridgeEvent(msg: { type: string; [key: string]: unknown }): void {
    if (this.closed) return;

    if (msg.type === 'title' && typeof msg.title === 'string') {
      this.hadWindow = true;
      const vid = typeof msg.view === 'string' ? msg.view : 'main';
      const v = this.views.get(vid);
      if (v) {
        v.title = msg.title;
        for (const sub of v.subscribers) {
          sub.onEvent({ type: 'title', title: msg.title });
        }
      }
      if (vid === 'main') this.title = msg.title;
      return;
    }

    if (msg.type === 'cursor' && typeof msg.cursor === 'string') {
      this.cursor = msg.cursor;
      for (const v of this.views.values()) {
        for (const sub of v.subscribers) {
          sub.onEvent(msg);
        }
      }
      return;
    }

    if (msg.type === 'window_opened' && typeof msg.view === 'string') {
      this.hadWindow = true;
      const dims = clampDim(
        Number(msg.width) || 900,
        Number(msg.height) || 640,
        this.screenWidth,
        this.screenHeight
      );
      const title = typeof msg.title === 'string' && msg.title ? msg.title : this.appName;

      if (!this.views.has(msg.view)) {
        const view: ViewStream = {
          viewId: msg.view,
          title,
          width: dims.width,
          height: dims.height,
          hasGeometry: true,
          targetMode: 'root',
          targetWid: 0,
          offsetX: 0,
          offsetY: 0,
          lastFrame: null,
          streamerProc: null,
          streamerMode: 'xdamage',
          resizeTimer: null,
          clientAckActive: false,
          subscribers: new Set(),
        };
        this.views.set(msg.view, view);
        this.startViewStreamer(view);
      }

      const hostView = this.getEventHostView();
      if (hostView) {
        for (const sub of hostView.subscribers) {
          sub.onEvent({
            type: 'window_opened',
            view: msg.view,
            title,
            width: dims.width,
            height: dims.height,
          });
        }
      }
      return;
    }

    if (msg.type === 'view_geometry' && typeof msg.view === 'string') {
      const v = this.views.get(msg.view);
      if (!v) return;
      const dims = clampDim(
        Number(msg.width) || v.width,
        Number(msg.height) || v.height,
        this.screenWidth,
        this.screenHeight
      );
      v.width = dims.width;
      v.height = dims.height;
      v.hasGeometry = true;
      if (v.viewId === 'main') {
        this.width = dims.width;
        this.height = dims.height;
      }
      this.resizeViewCapture(v, dims.width, dims.height);
      if (v.webrtcProc?.stdin?.writable) {
        try {
          v.webrtcProc.stdin.write(
            JSON.stringify({ type: 'resize', width: dims.width, height: dims.height }) + '\n'
          );
        } catch {}
      }
      for (const sub of v.subscribers) {
        sub.onEvent({
          type: 'view_geometry',
          width: dims.width,
          height: dims.height,
          initial: Boolean(msg.initial),
        });
      }
      return;
    }

    if (msg.type === 'view_targets' && msg.targets && typeof msg.targets === 'object') {
      const targets = msg.targets as Record<
        string,
        { mode?: string; wid?: string | number; off_x?: number; off_y?: number; width?: number; height?: number }
      >;
      for (const [vid, t] of Object.entries(targets)) {
        const v = this.views.get(vid);
        if (!v || !t) continue;
        v.targetMode = t.mode === 'pixmap' ? 'pixmap' : 'root';
        v.targetWid = t.wid ?? 0;
        v.offsetX = Number(t.off_x) || 0;
        v.offsetY = Number(t.off_y) || 0;
        if (v.streamerMode === 'xdamage' && v.streamerProc?.stdin?.writable) {
          v.streamerProc.stdin.write(
            JSON.stringify({
              type: 'target',
              mode: v.targetMode,
              wid: v.targetWid,
              off_x: v.offsetX,
              off_y: v.offsetY,
              width: Number(t.width) || v.width,
              height: Number(t.height) || v.height,
            }) + '\n'
          );
        }
      }
      return;
    }

    if (msg.type === 'view_maximize' && typeof msg.view === 'string') {
      const v = this.views.get(msg.view);
      if (!v) return;
      for (const sub of v.subscribers) {
        sub.onEvent({ type: 'view_maximize' });
      }
      return;
    }

    if (msg.type === 'view_closed' && typeof msg.view === 'string') {
      const v = this.views.get(msg.view);
      if (!v) return;
      for (const sub of v.subscribers) {
        sub.onEvent({ type: 'app_exit', code: 0 });
      }
      this.destroyView(v);
      return;
    }

    if (msg.type === 'all_windows_closed') {
      for (const v of this.views.values()) {
        for (const sub of v.subscribers) {
          sub.onEvent({ type: 'app_exit', code: 0 });
        }
      }
      this.close();
      return;
    }

    if (msg.type === 'clipboard' && typeof msg.text === 'string' && msg.text) {
      this.onClipboardCb?.(msg.text);
    }

    // Clipboard / ready / error -> forward to active host view
    const hostView = this.getEventHostView();
    if (hostView) {
      for (const sub of hostView.subscribers) {
        sub.onEvent(msg);
      }
    }
  }

  private getProfileDir(): string {
    const profileDir = path.join(
      this.desktopDataRoot,
      'app-profiles',
      this.appId.replace(/[^a-z0-9_-]/gi, '_')
    );
    fs.mkdirSync(profileDir, { recursive: true });
    return profileDir;
  }

  private prepareDesktopXdgConfig(): { xdgConfigHome: string; downloadsDir: string; desktopFilesDir: string } {
    const vfsRoot = path.join(this.desktopDataRoot, 'vfs');
    const desktopFilesDir = path.join(vfsRoot, 'Desktop');
    const downloadsDir = path.join(vfsRoot, 'Downloads');
    const documentsDir = path.join(vfsRoot, 'Documents');
    const xdgConfigHome = path.join(this.desktopDataRoot, '.config');
    fs.mkdirSync(desktopFilesDir, { recursive: true });
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.mkdirSync(documentsDir, { recursive: true });
    fs.mkdirSync(path.join(xdgConfigHome, 'gtk-3.0'), { recursive: true });
    fs.mkdirSync(path.join(xdgConfigHome, 'gtk-4.0'), { recursive: true });

    const gtkIni = '[Settings]\ngtk-decoration-layout=:\ngtk-dialogs-use-header=0\ngtk-enable-animations=1\n';
    try {
      fs.writeFileSync(path.join(xdgConfigHome, 'gtk-3.0', 'settings.ini'), gtkIni, 'utf-8');
      fs.writeFileSync(path.join(xdgConfigHome, 'gtk-4.0', 'settings.ini'), gtkIni, 'utf-8');
      fs.writeFileSync(
        path.join(xdgConfigHome, 'user-dirs.dirs'),
        [
          `XDG_DESKTOP_DIR="${desktopFilesDir}"`,
          `XDG_DOWNLOAD_DIR="${downloadsDir}"`,
          `XDG_DOCUMENTS_DIR="${documentsDir}"`,
          `XDG_PICTURES_DIR="${desktopFilesDir}"`,
          `XDG_MUSIC_DIR="${documentsDir}"`,
          `XDG_VIDEOS_DIR="${downloadsDir}"`,
        ].join('\n') + '\n',
        'utf-8'
      );
    } catch {}

    return { xdgConfigHome, downloadsDir, desktopFilesDir };
  }

  private buildLaunchCommand(extraNewWindow = false): { cmd: string; cwd: string; xdgConfigHome: string } {
    const profileDir = this.getProfileDir();
    const { xdgConfigHome, downloadsDir, desktopFilesDir } = this.prepareDesktopXdgConfig();

    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    let finalCmd = this.command;
    const baseBin = path.basename(finalCmd.split(/\s+/)[0] || '');

    if (baseBin === 'firefox' || baseBin === 'firefox-esr') {
      if (!extraNewWindow) {
        // PRELAUNCH_LOCK_GUARD: kill orphan browser holding this profile & remove stale Singleton* locks so Chrome/Firefox never open-and-close!
        if (this.desktopDataRoot) {
          const appProf = path.join(this.desktopDataRoot, "app-profiles", this.appId);
          try {
            spawnSync("pkill", ["-9", "-f", appProf], { stdio: "ignore", timeout: 1500 });
            for (const lf of ["SingletonLock", "SingletonCookie", "SingletonSocket", ".parentlock", "lock"]) {
              const lp = path.join(appProf, lf);
              if (fs.existsSync(lp)) try { fs.unlinkSync(lp); } catch {}
            }
          } catch {}
        }
        // Prevent Firefox from silently exiting with code 0 after an unclean shutdown/reboot
        for (const stale of ['.startup-incomplete', '.parentlock', 'lock']) {
          try {
            fs.rmSync(path.join(profileDir, stale), { force: true });
          } catch {}
        }
      }
      const userJsPath = path.join(profileDir, 'user.js');
      fs.writeFileSync(
        userJsPath,
        [
          'user_pref("browser.shell.checkDefaultBrowser", false);',
          'user_pref("browser.aboutwelcome.enabled", false);',
          'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
          'user_pref("datareporting.policy.firstRunURL", "");',
          'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
          'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
          'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
          'user_pref("toolkit.startup.max_resumed_crashes", -1);',
          'user_pref("browser.sessionstore.resume_from_crash", false);',
          'user_pref("browser.startup.homepage", "https://www.google.com");',
          'user_pref("browser.tabs.inTitlebar", 0);',
          'user_pref("general.smoothScroll", true);',
          'user_pref("general.smoothScroll.mouseWheel.durationMinMS", 140);',
          'user_pref("general.smoothScroll.mouseWheel.durationMaxMS", 220);',
          'user_pref("toolkit.cosmeticAnimations.enabled", true);',
          'user_pref("ui.prefersReducedMotion", 0);',
          'user_pref("dom.ipc.processCount", 2);',
          'user_pref("dom.disable_window_move_resize", false);',
          'user_pref("browser.link.open_newwindow.restriction", 0);',
          'user_pref("browser.sessionstore.interval", 60000);',
          'user_pref("browser.newtabpage.activity-stream.feeds.topsites", false);',
          'user_pref("browser.newtabpage.activity-stream.feeds.section.topstories", false);',
          'user_pref("gfx.webrender.software", true);',
          'user_pref("gfx.x11-egl.force-disabled", true);',
          'user_pref("network.dns.disableIPv6", true);',
          'user_pref("browser.download.dir", ' + JSON.stringify(downloadsDir) + ');',
          'user_pref("browser.download.folderList", 2);',
        ].join('\n') + '\n',
        'utf-8'
      );
      // Omit --no-remote and explicit --width/--height so Firefox picks its own geometry and supports extra windows
      const safeInitUrl = !extraNewWindow && this.initialUrl ? ` '${this.initialUrl.replace(/'/g, "'\\''")}'` : '';
      finalCmd = extraNewWindow
        ? `${finalCmd} -profile "${profileDir}" --new-window about:home`
        : `${finalCmd} -profile "${profileDir}"${safeInitUrl}`;
    } else if (baseBin === 'thunderbird') {
      if (!extraNewWindow) {
        for (const stale of ['.startup-incomplete', '.parentlock', 'lock']) {
          try {
            fs.rmSync(path.join(profileDir, stale), { force: true });
          } catch {}
        }
      }
      try {
        fs.writeFileSync(
          path.join(profileDir, 'user.js'),
          [
            'user_pref("mail.shell.checkDefaultClient", false);',
            'user_pref("general.smoothScroll", true);',
            'user_pref("gfx.webrender.software", true);',
            'user_pref("gfx.x11-egl.force-disabled", true);',
            'user_pref("network.dns.disableIPv6", true);',
            'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
          ].join('\n') + '\n',
          'utf-8'
        );
      } catch {}
      finalCmd = `${finalCmd} -profile "${profileDir}"`;
    } else if (
      this.needsNoSandbox ||
      [
        'code',
        'codium',
        'cursor',
        'antigravity',
        'obsidian',
        'discord',
        'chromium',
        'chromium-browser',
        'google-chrome',
        'google-chrome-stable',
        'brave-browser',
        'microsoft-edge',
        'microsoft-edge-stable',
        'opera',
        'vivaldi',
      ].includes(baseBin)
    ) {
      const isChromiumBrowser = [
        'chromium',
        'chromium-browser',
        'google-chrome',
        'google-chrome-stable',
        'brave-browser',
        'microsoft-edge',
        'microsoft-edge-stable',
        'opera',
        'vivaldi',
      ].includes(baseBin);

      if (!extraNewWindow) {
        const lockDirs = [profileDir];
        if (baseBin === 'antigravity') {
          lockDirs.push(path.join(xdgConfigHome, 'Antigravity'));
        }
        for (const dir of lockDirs) {
          for (const stale of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
            try {
              fs.rmSync(path.join(dir, stale), { force: true });
            } catch {}
          }
        }
      }

      if (isChromiumBrowser) {
        // Ensure Chrome hides duplicate inner min/max/close buttons, routes Downloads straight to VFS/Downloads,
        // and allows OAuth custom scheme handoffs (antigravity://, vscode://, obsidian://, discord://, tg://)
        try {
          const defaultDir = path.join(profileDir, 'Default');
          fs.mkdirSync(defaultDir, { recursive: true });
          const firstRunPath = path.join(profileDir, 'First Run');
          if (!fs.existsSync(firstRunPath)) fs.writeFileSync(firstRunPath, '', 'utf-8');

          const prefsPath = path.join(defaultDir, 'Preferences');
          let prefs: Record<string, any> = {};
          if (fs.existsSync(prefsPath)) {
            try {
              prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf-8'));
            } catch {
              prefs = {};
            }
          }
          prefs.browser = {
            ...(prefs.browser || {}),
            custom_chrome_frame: false,
            has_seen_welcome_page: true,
          };
          prefs.download = {
            ...(prefs.download || {}),
            default_directory: downloadsDir,
            directory_upgrade: true,
            prompt_for_download: false,
          };
          prefs.savefile = {
            ...(prefs.savefile || {}),
            default_directory: downloadsDir,
          };
          prefs.selectfile = {
            ...(prefs.selectfile || {}),
            last_directory: desktopFilesDir,
          };
          prefs.protocol_handler = {
            ...(prefs.protocol_handler || {}),
            excluded_schemes: {
              ...((prefs.protocol_handler && prefs.protocol_handler.excluded_schemes) || {}),
              antigravity: false,
              vscode: false,
              'vscode-insiders': false,
              vscodium: false,
              cursor: false,
              obsidian: false,
              discord: false,
              tg: false,
            },
            allowed_origin_protocol_pairs: {
              ...((prefs.protocol_handler && prefs.protocol_handler.allowed_origin_protocol_pairs) || {}),
              'https://antigravity.google': {
                antigravity: true,
                vscode: true,
                'vscode-insiders': true,
                vscodium: true,
              },
              'https://accounts.google.com': {
                antigravity: true,
                vscode: true,
                'vscode-insiders': true,
                vscodium: true,
              },
              'https://vscode.dev': { vscode: true },
              'https://github.com': { vscode: true },
              'https://obsidian.md': { obsidian: true },
              'https://discord.com': { discord: true },
            },
          };
          fs.writeFileSync(prefsPath, JSON.stringify(prefs, null, 2), 'utf-8');
        } catch {}
      } else if (baseBin === 'code' || baseBin === 'codium' || baseBin === 'antigravity' || baseBin === 'cursor') {
        try {
          const userCfgDir =
            baseBin === 'antigravity'
              ? path.join(xdgConfigHome, 'Antigravity', 'User')
              : baseBin === 'cursor'
              ? path.join(xdgConfigHome, 'Cursor', 'User')
              : path.join(profileDir, 'User');
          fs.mkdirSync(userCfgDir, { recursive: true });
          const settingsPath = path.join(userCfgDir, 'settings.json');
          let settings: Record<string, unknown> = {};
          if (fs.existsSync(settingsPath)) {
            try {
              settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
            } catch {
              settings = {};
            }
          }
          let changed = false;
          for (const key of [
            'editor.smoothScrolling',
            'workbench.list.smoothScrolling',
            'terminal.integrated.smoothScrolling',
          ]) {
            if (settings[key] === undefined) {
              settings[key] = true;
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
          }
        } catch {}
      }

      const extraFlags = buildChromiumRuntimeFlags(isRoot, isChromiumBrowser, (f) =>
        finalCmd.includes(f)
      );
      if (isChromiumBrowser && !extraNewWindow && !finalCmd.includes('--window-size')) {
        extraFlags.push(`--window-size=${this.width},${this.height}`);
      }
      const supportsUserDataDir =
        isChromiumBrowser || baseBin === 'code' || baseBin === 'codium';
      if (supportsUserDataDir && !finalCmd.includes('--user-data-dir')) {
        extraFlags.push(`--user-data-dir="${profileDir}"`);
      }
      if ((baseBin === 'code' || baseBin === 'codium') && !finalCmd.includes('--verbose')) {
        extraFlags.push('--verbose');
      }
      if (extraNewWindow && supportsUserDataDir && !finalCmd.includes('--new-window')) {
        extraFlags.push('--new-window');
      }
      if (
        (baseBin === 'code' || baseBin === 'codium') &&
        !extraNewWindow &&
        !this.initialUrl &&
        this.initialFiles.length === 0
      ) {
        const projectsDir = path.join(this.desktopDataRoot, 'vfs', 'Projects');
        try {
          fs.mkdirSync(projectsDir, { recursive: true });
          if (finalCmd.trim() === baseBin) {
            extraFlags.push(`"${projectsDir}"`);
          }
        } catch {}
      }
      if (!extraNewWindow && isChromiumBrowser && this.initialUrl) {
        extraFlags.push(`'${this.initialUrl.replace(/'/g, "'\\''")}'`);
      } else if (!extraNewWindow && this.initialFiles.length > 0) {
        for (const fp of this.initialFiles) {
          extraFlags.push(`'${fp.replace(/'/g, "'\\''")}'`);
        }
      }
      finalCmd = `${finalCmd} ${extraFlags.join(' ')}`;
    } else if (baseBin === 'gimp') {
      // Ensure clean single-window-mode with full Toolbox & Layers docks (GIMP 2.10 reads this from sessionrc)
      try {
        const gimpCfgDir = path.join(xdgConfigHome, 'GIMP', '2.10');
        fs.mkdirSync(gimpCfgDir, { recursive: true });
        const gimprcPath = path.join(gimpCfgDir, 'gimprc');
        if (fs.existsSync(gimprcPath)) {
          const raw = fs.readFileSync(gimprcPath, 'utf-8');
          if (raw.includes('(show-welcome-dialog no)') && raw.trim().split('\n').length <= 3) {
            fs.rmSync(gimprcPath, { force: true });
          }
        }
        const sessionRcPath = path.join(gimpCfgDir, 'sessionrc');
        if (!fs.existsSync(sessionRcPath) && fs.existsSync('/etc/gimp/2.0/sessionrc')) {
          const baseRc = fs.readFileSync('/etc/gimp/2.0/sessionrc', 'utf-8');
          const fitW = Math.max(800, Math.min(1180, this.screenWidth - 20));
          const fitH = Math.max(540, Math.min(720, this.screenHeight - 20));
          const patched = baseRc
            .replace(/\(size\s+1024\s+768\)/, `(size ${fitW} ${fitH})`)
            .replace(/\(position\s+200\s+100\)/g, '(position 0 0)');
          fs.writeFileSync(sessionRcPath, patched, 'utf-8');
        }
      } catch {}
      const gimpArgs: string[] = [];
      if (!finalCmd.includes('--no-splash') && !finalCmd.includes('-s')) {
        gimpArgs.push('--no-splash');
      }
      if (extraNewWindow) {
        gimpArgs.push('-n');
      }
      if (!extraNewWindow && this.initialFiles.length > 0) {
        for (const fp of this.initialFiles) {
          gimpArgs.push(`'${fp.replace(/'/g, "'\\''")}'`);
        }
      }
      if (gimpArgs.length > 0) {
        finalCmd = `${finalCmd} ${gimpArgs.join(' ')}`;
      }
    } else if (baseBin === 'subl') {
      const sublArgs: string[] = [];
      if (!extraNewWindow && !finalCmd.includes('-w')) {
        sublArgs.push('-w');
      }
      if (!extraNewWindow && this.initialFiles.length > 0) {
        for (const fp of this.initialFiles) {
          sublArgs.push(`'${fp.replace(/'/g, "'\\''")}'`);
        }
      }
      if (sublArgs.length > 0) {
        finalCmd = `${finalCmd} ${sublArgs.join(' ')}`;
      }
    } else if (baseBin === 'libreoffice' || baseBin === 'soffice') {
      const loArgs: string[] = [];
      if (!finalCmd.includes('--nologo')) loArgs.push('--nologo');
      if (!finalCmd.includes('--norestore')) loArgs.push('--norestore');
      if (!finalCmd.includes('UserInstallation')) {
        loArgs.push(`"-env:UserInstallation=${pathToFileURL(profileDir).href}"`);
      }
      if (!extraNewWindow && this.initialFiles.length > 0) {
        for (const fp of this.initialFiles) {
          loArgs.push(`'${fp.replace(/'/g, "'\\''")}'`);
        }
      }
      finalCmd = `${finalCmd} ${loArgs.join(' ')}`;
    } else if (!extraNewWindow && this.initialFiles.length > 0) {
      const quoted = this.initialFiles.map((fp) => `'${fp.replace(/'/g, "'\\''")}'`).join(' ');
      finalCmd = `${finalCmd} ${quoted}`;
    }

    return { cmd: finalCmd, cwd: desktopFilesDir, xdgConfigHome };
  }

  private launchTargetApp(baseEnv: NodeJS.ProcessEnv): void {
    const { cmd, cwd, xdgConfigHome } = this.buildLaunchCommand(false);
    const downloadsDir = path.join(this.desktopDataRoot, 'vfs', 'Downloads');

    let stderrTail = '';
    this.appProc = spawn('/bin/bash', ['-c', `exec ${cmd}`], {
      cwd,
      env: {
        ...baseEnv,
        HOME: baseEnv.HOME || os.homedir(),
        XDG_CONFIG_HOME: xdgConfigHome,
        XDG_DOWNLOAD_DIR: downloadsDir,
        DONT_PROMPT_WSL_INSTALL: '1',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    this.appProc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-2048);
    });

    const hasMappedWindow = (): boolean => {
      try {
        const out = execSync('wmctrl -l', {
          env: { ...process.env, DISPLAY: this.displayStr },
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 1200,
        })
          .toString('utf-8')
          .trim();
        return out.length > 0;
      } catch {
        return false;
      }
    };

    this.appProc.on('exit', (code) => {
      if (this.closed) return;
      // Clean launcher forks (code === 0, e.g. code/cursor/subl/discord/libreoffice/obsidian/telegram)
      // often exit immediately while their child GUI process needs 2-10s to map on cold VPS start.
      const maxChecks = code === 0 ? 24 : 5;
      let attempt = 0;

      const checkWindow = () => {
        if (this.closed) return;
        attempt += 1;
        if (this.hadWindow || hasMappedWindow()) {
          this.hadWindow = true;
          return;
        }
        if (attempt < maxChecks) {
          setTimeout(checkWindow, 500).unref();
          return;
        }
        const errHint = stderrTail
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !/^(Gtk-Message|libEGL warning|MESA:|Fontconfig|Xlib:)/i.test(l))
          .slice(-2)
          .join(' — ');
        for (const v of this.views.values()) {
          for (const sub of v.subscribers) {
            if (!this.hadWindow && (code !== 0 || errHint)) {
              sub.onEvent({
                type: 'error',
                message: errHint
                  ? `${this.appName} başlatılamadı (kod ${code ?? 1}): ${errHint.slice(0, 220)}`
                  : `${this.appName} beklenmedik şekilde kapandı (kod ${code ?? 1}).`,
              });
            }
            sub.onEvent({ type: 'app_exit', code: code ?? 0 });
          }
        }
        this.close();
      };

      setTimeout(checkWindow, 600).unref();
    });
  }

  public spawnExtraWindow(customCommand?: string): void {
    if (this.closed) return;
    const built = this.buildLaunchCommand(true);
    const cmd = customCommand || built.cmd;
    const cwd = built.cwd;

    const child = spawn('/bin/bash', ['-c', cmd], {
      cwd,
      detached: true,
      env: {
        ...this.baseEnv,
        HOME: this.baseEnv.HOME || os.homedir(),
        XDG_CONFIG_HOME: built.xdgConfigHome,
        XDG_DOWNLOAD_DIR: path.join(this.desktopDataRoot, 'vfs', 'Downloads'),
        DONT_PROMPT_WSL_INSTALL: '1',
      },
      stdio: 'ignore',
    });
    child.unref();
  }

  public openUrlInBrowser(url: string): void {
    if (this.closed || !url) return;
    const { xdgConfigHome, desktopFilesDir, downloadsDir } = this.prepareDesktopXdgConfig();
    const safeUrl = `'${url.replace(/'/g, "'\\''")}'`;
    const baseBin = path.basename(this.command.split(/\s+/)[0] || '');
    const profileDir = this.getProfileDir();
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

    let cmd = `${this.command} ${safeUrl}`;
    if (baseBin === 'firefox' || baseBin === 'firefox-esr') {
      cmd = `${this.command} -profile "${profileDir}" --new-tab ${safeUrl}`;
    } else if (
      [
        'google-chrome',
        'google-chrome-stable',
        'chromium',
        'chromium-browser',
        'brave-browser',
        'microsoft-edge',
        'microsoft-edge-stable',
      ].includes(baseBin)
    ) {
      const chromeFlags = buildChromiumRuntimeFlags(isRoot, true, (f) =>
        this.command.includes(f)
      );
      cmd = `${this.command} ${chromeFlags.join(' ')} --user-data-dir="${profileDir}" ${safeUrl}`;
    }

    const child = spawn('/bin/bash', ['-c', cmd], {
      cwd: desktopFilesDir,
      detached: true,
      env: {
        ...this.baseEnv,
        HOME: this.baseEnv.HOME || os.homedir(),
        XDG_CONFIG_HOME: xdgConfigHome,
        XDG_DOWNLOAD_DIR: downloadsDir,
        DONT_PROMPT_WSL_INSTALL: '1',
      },
      stdio: 'ignore',
    });
    child.unref();
    setTimeout(() => this.requestRefresh('main'), 200).unref();
  }

  public deliverUriArgument(uri: string): void {
    if (this.closed || !uri) return;
    const { xdgConfigHome, desktopFilesDir, downloadsDir } = this.prepareDesktopXdgConfig();
    const safeUri = `'${uri.replace(/'/g, "'\\''")}'`;
    const baseBin = path.basename(this.command.split(/\s+/)[0] || '');
    const profileDir = this.getProfileDir();
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const isElectronApp =
      this.needsNoSandbox || ['antigravity', 'code', 'codium', 'obsidian', 'discord'].includes(baseBin);

    const flags: string[] = [];
    if (baseBin === 'code' || baseBin === 'codium') {
      flags.push(`--user-data-dir="${profileDir}"`, '--open-url');
    }
    if (isElectronApp) {
      flags.push(...buildChromiumRuntimeFlags(isRoot, false, () => false));
    }

    const cmd = `${this.command} ${flags.join(' ')} ${safeUri}`.replace(/\s+/g, ' ').trim();
    const child = spawn('/bin/bash', ['-c', cmd], {
      cwd: desktopFilesDir,
      detached: true,
      env: {
        ...this.baseEnv,
        HOME: this.baseEnv.HOME || os.homedir(),
        XDG_CONFIG_HOME: xdgConfigHome,
        XDG_DOWNLOAD_DIR: downloadsDir,
        DONT_PROMPT_WSL_INSTALL: '1',
      },
      stdio: 'ignore',
    });
    child.unref();
    setTimeout(() => this.requestRefresh('main'), 200).unref();
  }

  public openFiles(realPaths: string[]): void {
    if (this.closed || realPaths.length === 0) return;
    const { xdgConfigHome, desktopFilesDir, downloadsDir } = this.prepareDesktopXdgConfig();
    const quotedFiles = realPaths
      .map((p) => `'${p.replace(/'/g, "'\\''")}'`)
      .join(' ');
    const baseBin = path.basename(this.command.split(/\s+/)[0] || '');
    const profileDir = this.getProfileDir();
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

    let cmd = `${this.command} ${quotedFiles}`;
    if (baseBin === 'firefox' || baseBin === 'firefox-esr') {
      const fileUris = realPaths
        .map((p) => `'${pathToFileURL(p).href.replace(/'/g, "'\\''")}'`)
        .join(' ');
      cmd = `${this.command} -profile "${profileDir}" ${fileUris}`;
    } else if (
      ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser'].includes(baseBin)
    ) {
      const chromeFlags = buildChromiumRuntimeFlags(isRoot, true, (f) => this.command.includes(f));
      const fileUris = realPaths
        .map((p) => `'${pathToFileURL(p).href.replace(/'/g, "'\\''")}'`)
        .join(' ');
      cmd = `${this.command} ${chromeFlags.join(' ')} --user-data-dir="${profileDir}" ${fileUris}`;
    } else if (['code', 'codium', 'antigravity', 'cursor'].includes(baseBin)) {
      const electronFlags = buildChromiumRuntimeFlags(isRoot, false, (f) => this.command.includes(f));
      const dataDirFlag =
        baseBin === 'code' || baseBin === 'codium' ? `--user-data-dir="${profileDir}"` : '';
      cmd = `${this.command} ${electronFlags.join(' ')} ${dataDirFlag} ${quotedFiles}`
        .replace(/\s+/g, ' ')
        .trim();
    } else if (baseBin === 'gimp') {
      // GIMP automatically forwards file paths to the already-running instance on the same DISPLAY!
      cmd = `${this.command} ${quotedFiles}`;
    }

    const child = spawn('/bin/bash', ['-c', cmd], {
      cwd: desktopFilesDir,
      detached: true,
      env: {
        ...this.baseEnv,
        HOME: this.baseEnv.HOME || os.homedir(),
        XDG_CONFIG_HOME: xdgConfigHome,
        XDG_DOWNLOAD_DIR: downloadsDir,
        DONT_PROMPT_WSL_INSTALL: '1',
      },
      stdio: 'ignore',
    });
    child.unref();
  }

  private startViewStreamer(view: ViewStream): void {
    if (hasTurboJpegAndXDamage()) {
      this.startViewXDamageStreamer(view);
    } else {
      this.startViewFfmpegCapture(view);
    }
  }

  private startViewXDamageStreamer(view: ViewStream): void {
    view.streamerMode = 'xdamage';
    const scriptPath = resolveHelperPath('x11_streamer.py');
    const jpegQual = this.maxQuality;
    const initTargetWid = view.targetMode === 'pixmap' ? String(view.targetWid || 0) : '0';
    const proc = spawn(
      'python3',
      [
        '-u',
        scriptPath,
        this.displayStr,
        String(view.width),
        String(view.height),
        String(this.fps),
        String(jpegQual),
        String(view.offsetX),
        String(view.offsetY),
        initTargetWid,
      ],
      {
        env: this.baseEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    view.streamerProc = proc;
    proc.stdin?.on('error', () => {});
    if (proc.stdin?.writable) {
      try {
        proc.stdin.write(
          JSON.stringify({
            type: 'stream_config',
            fps: this.fps,
            max_quality: this.maxQuality,
            motion_quality: this.motionQuality,
            dynamic_drop: this.dynamicDrop,
            settle_ms: this.settleMs,
            smooth_buffer: this.smoothBuffer,
            rtt_ms: this.clientRttMs,
          }) + '\n'
        );
      } catch {}
    }
    proc.stderr?.on('data', (err: Buffer) => {
      const msg = err.toString('utf-8').trim();
      if (msg) console.error(`[x11_streamer ${this.displayStr}/${view.viewId}]`, msg);
    });

    let accChunks: Buffer[] = [];
    let accLen = 0;

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (this.closed || !this.views.has(view.viewId)) return;
      if (chunk.length === 0) return;

      let acc = accChunks.length === 0 ? chunk : Buffer.concat([...accChunks, chunk], accLen + chunk.length);
      accChunks = [];
      accLen = 0;

      while (acc.length >= 4) {
        const frameLen = acc.readUInt32BE(0);
        if (frameLen <= 0 || frameLen > 5 * 1024 * 1024) {
          acc = Buffer.alloc(0);
          break;
        }
        if (acc.length < 4 + frameLen) {
          break;
        }
        const frame = acc.subarray(4, 4 + frameLen);
        acc = acc.subarray(4 + frameLen);

        if (!view.hasGeometry) {
          if (proc.stdin?.writable) {
            try { proc.stdin.write('a\n'); } catch {}
          }
          continue;
        }

        // Cache full keyframes (0x01) as a detached copy so joining clients never receive partial rects
        if (frame[0] === 0x01) {
          view.lastFrame = Buffer.from(frame);
        }

        if (view.subscribers.size === 0) {
          if (proc.stdin?.writable) {
            try { proc.stdin.write('a\n'); } catch {}
          }
          continue;
        }

        let ackSent = false;
        const sendAckOnce = () => {
          if (!ackSent) {
            ackSent = true;
            if (!this.closed && !view.clientAckActive && proc.stdin?.writable) {
              try { proc.stdin.write('a\n'); } catch {}
            }
          }
        };

        for (const sub of view.subscribers) {
          sub.onVideoFrame(frame, sendAckOnce);
        }
        if (!view.clientAckActive) {
          setTimeout(sendAckOnce, 120).unref();
        }
      }

      if (acc.length > 0) {
        accChunks = [acc];
        accLen = acc.length;
      }
    });

    proc.on('exit', (code) => {
      if (!this.closed && this.views.has(view.viewId) && code !== 0 && view.streamerProc === proc) {
        this.startViewFfmpegCapture(view);
      }
    });
  }

  private startViewFfmpegCapture(view: ViewStream): void {
    if (this.closed || !this.views.has(view.viewId)) return;
    view.streamerMode = 'ffmpeg';
    if (view.streamerProc) {
      try {
        view.streamerProc.kill('SIGTERM');
      } catch {}
      view.streamerProc = null;
    }

    const args = [
      '-loglevel', 'error',
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-f', 'x11grab',
      '-draw_mouse', '0',
      '-video_size', `${view.width}x${view.height}`,
      '-framerate', String(Math.min(30, this.fps)),
      '-i', `${this.displayStr}.0+${view.offsetX},${view.offsetY}`,
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-pix_fmt', 'yuvj420p',
      '-q:v', String(this.quality + 1),
      '-',
    ];

    const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    view.streamerProc = ff;

    let acc = Buffer.alloc(0);
    const SOI = Buffer.from([0xff, 0xd8]);
    const EOI = Buffer.from([0xff, 0xd9]);

    ff.stdout?.on('data', (chunk: Buffer) => {
      if (this.closed || !this.views.has(view.viewId)) return;
      acc = Buffer.concat([acc, chunk]);
      if (acc.length > 4 * 1024 * 1024) {
        acc = acc.subarray(acc.length - 512 * 1024);
      }
      while (true) {
        const start = acc.indexOf(SOI);
        if (start === -1) {
          acc = Buffer.alloc(0);
          break;
        }
        const end = acc.indexOf(EOI, start + 2);
        if (end === -1) {
          if (start > 0) acc = acc.subarray(start);
          break;
        }
        const jpegSlice = acc.subarray(start, end + 2);
        const frame = Buffer.allocUnsafe(1 + jpegSlice.length);
        frame[0] = 0x01;
        jpegSlice.copy(frame, 1);
        acc = acc.subarray(end + 2);
        if (!view.hasGeometry) continue;
        if (view.lastFrame && view.lastFrame.length === frame.length && view.lastFrame.equals(frame)) {
          continue;
        }
        view.lastFrame = frame;
        for (const sub of view.subscribers) {
          sub.onVideoFrame(frame);
        }
      }
    });
  }

  private resizeViewCapture(view: ViewStream, evenW: number, evenH: number): void {
    if (view.streamerMode === 'xdamage' && view.streamerProc?.stdin?.writable) {
      try {
        view.streamerProc.stdin.write(
          JSON.stringify({ type: 'resize', width: evenW, height: evenH }) + '\n'
        );
      } catch {}
      return;
    }

    if (view.resizeTimer) clearTimeout(view.resizeTimer);
    view.resizeTimer = setTimeout(() => {
      if (!this.closed && this.views.has(view.viewId) && view.streamerMode === 'ffmpeg') {
        view.lastFrame = null;
        this.startViewFfmpegCapture(view);
      }
    }, 160);
  }

  private destroyView(view: ViewStream): void {
    this.views.delete(view.viewId);
    if (view.resizeTimer) clearTimeout(view.resizeTimer);
    this.stopWebRtc(view.viewId);
    if (view.streamerProc) {
      try {
        view.streamerProc.kill('SIGTERM');
      } catch {}
      view.streamerProc = null;
    }
    view.subscribers.clear();
  }

  public pauseViewStreamer(viewId = 'main'): void {
    const view = this.views.get(viewId || 'main');
    if (view && view.streamerMode === 'xdamage' && view.streamerProc?.stdin?.writable) {
      try {
        view.streamerProc.stdin.write(JSON.stringify({ type: 'pause' }) + '\n');
      } catch {}
    }
  }

  public resumeViewStreamer(viewId = 'main'): void {
    const view = this.views.get(viewId || 'main');
    if (view && view.streamerMode === 'xdamage' && view.streamerProc?.stdin?.writable) {
      try {
        view.streamerProc.stdin.write(JSON.stringify({ type: 'resume' }) + '\n');
      } catch {}
    }
  }

  public requestRefresh(viewId = 'main'): void {
    const view = this.views.get(viewId || 'main') || this.views.get('main');
    if (view && view.streamerMode === 'xdamage' && view.streamerProc?.stdin?.writable) {
      try {
        view.streamerProc.stdin.write(JSON.stringify({ type: 'refresh' }) + '\n');
      } catch {}
    }
  }

  public ackVideoFrame(viewId = 'main', count = 1): void {
    if (this.closed) return;
    const view = this.views.get(viewId || 'main') || this.views.get('main');
    if (!view || view.streamerMode !== 'xdamage' || !view.streamerProc?.stdin?.writable) return;
    view.clientAckActive = true;
    const n = Math.max(1, Math.min(32, Math.round(count || 1)));
    try {
      view.streamerProc.stdin.write(n === 1 ? 'k\n' : `k ${n}\n`);
    } catch {}
  }

  public subscribeView(viewId: string, sub: LinuxAppSubscriber): () => void {
    const view = this.views.get(viewId || 'main') || this.views.get('main');
    if (!view) {
      sub.onEvent({ type: 'app_exit', code: 0 });
      return () => {};
    }
    view.subscribers.add(sub);
    sub.onEvent({ type: 'title', title: view.title });
    sub.onEvent({ type: 'cursor', cursor: this.cursor });
    if (view.hasGeometry) {
      sub.onEvent({
        type: 'view_geometry',
        width: view.width,
        height: view.height,
        initial: view.viewId === 'main',
      });
    }
    if (view.lastFrame && view.hasGeometry) {
      sub.onVideoFrame(view.lastFrame);
    }
    // Always request a fresh keyframe so newly attached viewers get exact current pixels before any delta tiles arrive
    this.requestRefresh(view.viewId);
    return () => {
      view.subscribers.delete(sub);
      if (view.subscribers.size === 0) {
        view.clientAckActive = false;
      }
    };
  }

  public sendInput(msg: Record<string, unknown>, viewId = 'main'): void {
    if (this.closed || !this.x11BridgeProc?.stdin?.writable) return;
    try {
      this.x11BridgeProc.stdin.write(JSON.stringify({ ...msg, view: msg.view || viewId }) + '\n');
    } catch {}
  }

  public startWebRtc(
    viewId: string,
    bitrateKbps = 3200,
    mode = 'webrtc-x264',
    includeAudio = false
  ): void {
    const view = this.views.get(viewId);
    if (!view || this.closed) return;
    this.stopWebRtc(viewId);
    if (mode === 'mjpeg-baseline' || mode === 'mjpeg') {
      this.resumeViewStreamer(viewId);
      return;
    }
    const scriptPath = resolveHelperPath('gst_webrtc.py');
    if (!fs.existsSync(scriptPath)) {
      for (const sub of view.subscribers) {
        sub.onEvent({ type: 'webrtc_error', error: 'gst_webrtc.py not found' });
      }
      return;
    }
    const isBinaryMode =
      mode === 'mse-fmp4' || mode === 'webcodecs-h264' || mode === 'webcodecs-h264-444';
    const proc = spawn(
      'python3',
      [
        '-u',
        scriptPath,
        this.displayStr,
        String(view.width),
        String(view.height),
        String(this.fps),
        String(bitrateKbps),
        String(view.offsetX),
        String(view.offsetY),
        mode,
        includeAudio && this.pulseSinkName ? this.pulseSinkName : '',
      ],
      { env: this.baseEnv, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    view.webrtcProc = proc;
    view.webrtcBuf = '';
    proc.stdin?.on('error', () => {});
    proc.stderr?.on('data', (err: Buffer) => {
      const msg = err.toString('utf-8').trim();
      if (msg) console.error(`[gst_webrtc ${this.displayStr}/${view.viewId}]`, msg);
    });

    if (isBinaryMode) {
      this.pauseViewStreamer(viewId);
      let accChunks: Buffer[] = [];
      let accLen = 0;
      proc.stdout?.on('data', (chunk: Buffer) => {
        if (this.closed || !this.views.has(view.viewId) || view.webrtcProc !== proc) return;
        if (chunk.length === 0) return;
        let acc = accChunks.length === 0 ? chunk : Buffer.concat([...accChunks, chunk], accLen + chunk.length);
        accChunks = [];
        accLen = 0;
        while (acc.length >= 4) {
          const frameLen = acc.readUInt32BE(0);
          if (frameLen <= 0 || frameLen > 6 * 1024 * 1024) {
            acc = Buffer.alloc(0);
            break;
          }
          if (acc.length < 4 + frameLen) break;
          const pkt = Buffer.from(acc.subarray(4, 4 + frameLen));
          acc = acc.subarray(4 + frameLen);
          for (const sub of view.subscribers) {
            sub.onVideoFrame(pkt);
          }
        }
        if (acc.length > 0) {
          accChunks = [acc];
          accLen = acc.length;
        }
      });
    } else {
      proc.stdout?.on('data', (chunk: Buffer) => {
        if (view.webrtcProc !== proc) return;
        view.webrtcBuf = (view.webrtcBuf || '') + chunk.toString('utf-8');
        let nl: number;
        while ((nl = view.webrtcBuf.indexOf('\n')) !== -1) {
          const line = view.webrtcBuf.slice(0, nl).trim();
          view.webrtcBuf = view.webrtcBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'dc_input' && ev.payload && typeof ev.payload === 'object') {
              this.sendInput(ev.payload, viewId);
              continue;
            }
            for (const sub of view.subscribers) sub.onEvent(ev);
          } catch {}
        }
      });
    }

    proc.on('exit', () => {
      if (view.webrtcProc === proc) {
        view.webrtcProc = null;
        this.resumeViewStreamer(viewId);
      }
    });
  }

  public stopWebRtc(viewId: string): void {
    const view = this.views.get(viewId);
    if (!view) return;
    if (!view.webrtcProc) {
      this.resumeViewStreamer(viewId);
      return;
    }
    const proc = view.webrtcProc;
    view.webrtcProc = null;
    try {
      if (proc.stdin?.writable) proc.stdin.write(JSON.stringify({ type: 'stop' }) + '\n');
    } catch {}
    try {
      proc.kill('SIGTERM');
    } catch {}
    this.resumeViewStreamer(viewId);
  }

  public handleWebRtcSignal(viewId: string, msg: Record<string, unknown>): void {
    const view = this.views.get(viewId);
    const proc = view?.webrtcProc;
    if (!proc?.stdin?.writable) return;
    try {
      proc.stdin.write(JSON.stringify(msg) + '\n');
    } catch {}
  }

  public resizeView(viewId: string, width: number, height: number): void {
    if (this.closed) return;
    const view = this.views.get(viewId || 'main');
    if (!view) return;
    const dims = clampDim(width, height, this.screenWidth, this.screenHeight);
    if (Math.abs(dims.width - view.width) < 4 && Math.abs(dims.height - view.height) < 4) return;

    view.width = dims.width;
    view.height = dims.height;
    if (view.viewId === 'main') {
      this.width = dims.width;
      this.height = dims.height;
    }
    this.sendInput({ type: 'resize', width: dims.width, height: dims.height }, view.viewId);
    this.resizeViewCapture(view, dims.width, dims.height);
    if (view.webrtcProc?.stdin?.writable) {
      try {
        view.webrtcProc.stdin.write(
          JSON.stringify({ type: 'resize', width: dims.width, height: dims.height }) + '\n'
        );
      } catch {}
    }
  }

  public focusView(viewId: string): void {
    this.sendInput({ type: 'focus_view' }, viewId || 'main');
  }

  public setClipboardText(text: string): void {
    if (this.closed || !text) return;
    this.sendInput({ type: 'clipboard_set', text }, 'main');
  }

  public closeView(viewId: string): void {
    if (this.closed) return;
    if (!viewId || this.views.size <= 1) {
      this.close();
      return;
    }
    this.sendInput({ type: 'close_view' }, viewId);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;

    for (const v of Array.from(this.views.values())) {
      this.destroyView(v);
    }

    const procs = [
      this.parecProc,
      this.x11BridgeProc,
      this.appProc,
      this.openboxProc,
      this.xvfbProc,
    ];
    for (const p of procs) {
      if (p) {
        try {
          p.kill('SIGTERM');
        } catch {}
      }
    }
    setTimeout(() => {
      for (const p of procs) {
        if (p && p.exitCode === null) {
          try {
            p.kill('SIGKILL');
          } catch {}
        }
      }
      try {
        fs.rmSync(this.tempDir, { recursive: true, force: true });
      } catch {}
    }, 1200);

    if (this.pulseSinkName) {
      try {
        execSync(
          `pactl list short modules | grep "${this.pulseSinkName}" | awk '{print $1}' | xargs -r -n1 pactl unload-module`,
          { env: mediaBridge.getPulseEnv(), stdio: 'ignore', timeout: 1500 }
        );
      } catch {}
    }

    this.onCloseCb();
  }
}

export class LinuxDisplayBridge {
  private sessions = new Map<string, LinuxAppSession>();
  private usedDisplays = new Set<number>();
  private bridgeInfo?: BridgeEndpointInfo;
  private desktopClipboards = new Map<string, string>();
  private onClipboardBroadcast?: (desktopId: string, text: string, sourceSessionId?: string) => void;

  public setBridgeEndpoint(url: string, token: string): void {
    this.bridgeInfo = { url, token };
  }

  public getBridgeEndpoint(): BridgeEndpointInfo | undefined {
    return this.bridgeInfo;
  }

  public setClipboardBroadcastCallback(
    cb: (desktopId: string, text: string, sourceSessionId?: string) => void
  ): void {
    this.onClipboardBroadcast = cb;
  }

  public syncDesktopClipboard(desktopId: string, text: string, excludeSessionId?: string): void {
    if (!text) return;
    this.desktopClipboards.set(desktopId, text);
    for (const s of this.sessions.values()) {
      if (s.desktopId === desktopId && s.sessionId !== excludeSessionId) {
        s.setClipboardText(text);
      }
    }
  }

  public getDesktopClipboard(desktopId: string): string {
    return this.desktopClipboards.get(desktopId) || '';
  }

  public findActiveProfileSession(desktopId: string, appId: string, command: string): LinuxAppSession | undefined {
    const baseBin = path.basename(command.split(/\s+/)[0] || '');
    const isLocked = PROFILE_LOCKED_APPS.has(appId) || PROFILE_LOCKED_APPS.has(baseBin);
    if (!isLocked) return undefined;

    for (const s of this.sessions.values()) {
      if (s.desktopId === desktopId && (s.appId === appId || path.basename(s.appId) === baseBin)) {
        return s;
      }
    }
    return undefined;
  }

  public findBrowserSession(desktopId: string, preferredAppId = 'chrome'): LinuxAppSession | undefined {
    const browserIds =
      preferredAppId === 'chrome'
        ? ['chrome', 'google-chrome', 'google-chrome-stable', 'brave', 'firefox']
        : [preferredAppId, 'chrome', 'firefox'];
    for (const candidateId of browserIds) {
      for (const s of this.sessions.values()) {
        if (s.desktopId === desktopId && s.appId === candidateId) {
          return s;
        }
      }
    }
    return undefined;
  }

  public deliverCustomSchemeUri(desktopId: string, uri: string): LinuxAppSession | undefined {
    const schemeMatch = uri.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (!schemeMatch) return undefined;
    const scheme = schemeMatch[1].toLowerCase();
    const schemeMap: Record<string, string[]> = {
      antigravity: ['antigravity'],
      vscode: ['vscode', 'code'],
      'vscode-insiders': ['vscode', 'code'],
      vscodium: ['vscodium', 'codium'],
      cursor: ['cursor'],
      obsidian: ['obsidian'],
      discord: ['discord'],
      tg: ['telegram', 'telegram-desktop'],
    };
    const targetIds = new Set(schemeMap[scheme] || [scheme]);
    const browserSkip = new Set(['chrome', 'google-chrome', 'google-chrome-stable', 'firefox', 'brave']);

    for (const s of this.sessions.values()) {
      if (s.desktopId !== desktopId) continue;
      const appLower = s.appId.toLowerCase();
      if (browserSkip.has(appLower)) continue;
      if (targetIds.has(appLower)) {
        s.deliverUriArgument(uri);
        return s;
      }
    }
    return undefined;
  }

  public async launchApp(
    opts: LinuxAppSessionOptions
  ): Promise<{ session: LinuxAppSession; openedAsExtraWindow: boolean }> {
    const existingById = this.sessions.get(opts.sessionId);
    if (existingById) return { session: existingById, openedAsExtraWindow: false };

    // Avoid profile-lock crash (Firefox/Chrome): open tab if initialUrl provided, else spawn extra window!
    const baseBin = path.basename(opts.command.split(/\s+/)[0] || '');
    const existingProfileSession =
      this.findActiveProfileSession(opts.desktopId, opts.appId, opts.command) ||
      (opts.reuseExisting
        ? Array.from(this.sessions.values()).find(
            (s) => s.desktopId === opts.desktopId && (s.appId === opts.appId || path.basename(s.appId) === baseBin)
          )
        : undefined);
    if (existingProfileSession) {
      if (opts.initialUrl) {
        existingProfileSession.openUrlInBrowser(opts.initialUrl);
      } else if (opts.initialFiles && opts.initialFiles.length > 0) {
        existingProfileSession.openFiles(opts.initialFiles);
      } else {
        existingProfileSession.spawnExtraWindow();
      }
      return {
        session: existingProfileSession,
        openedAsExtraWindow: !opts.initialUrl && !(opts.initialFiles && opts.initialFiles.length > 0),
      };
    }

    const displayNum = findFreeDisplay(this.usedDisplays);
    this.usedDisplays.add(displayNum);

    const session = new LinuxAppSession(
      {
        ...opts,
        bridgeInfo: opts.bridgeInfo || this.bridgeInfo,
      },
      displayNum,
      () => {
        this.sessions.delete(opts.sessionId);
        this.usedDisplays.delete(displayNum);
      },
      (clipText: string) => {
        this.syncDesktopClipboard(opts.desktopId, clipText, opts.sessionId);
        this.onClipboardBroadcast?.(opts.desktopId, clipText, opts.sessionId);
      }
    );
    this.sessions.set(opts.sessionId, session);
    await session.start();
    const initialClip = this.desktopClipboards.get(opts.desktopId);
    if (initialClip) {
      setTimeout(() => session.setClipboardText(initialClip), 450).unref();
    }
    return { session, openedAsExtraWindow: false };
  }

  public getSession(sessionId: string): LinuxAppSession | undefined {
    return this.sessions.get(sessionId);
  }

  public listSessions(desktopId?: string): Array<{
    sessionId: string;
    desktopId: string;
    appId: string;
    appName: string;
    title: string;
    width: number;
    height: number;
  }> {
    return Array.from(this.sessions.values())
      .filter((s) => !desktopId || s.desktopId === desktopId)
      .map((s) => ({
        sessionId: s.sessionId,
        desktopId: s.desktopId,
        appId: s.appId,
        appName: s.appName,
        title: s.title,
        width: s.width,
        height: s.height,
      }));
  }

  public openFiles(sessionId: string, realPaths: string[]): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.openFiles(realPaths);
    return true;
  }

  public closeSession(sessionId: string, viewId?: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (viewId) {
      s.closeView(viewId);
    } else {
      s.close();
    }
  }

  public updateStreamConfig(desktopId: string, cfg: X11StreamConfig): void {
    for (const s of this.sessions.values()) {
      if (s.desktopId === desktopId) {
        s.updateStreamConfig(cfg);
      }
    }
  }

  public destroyDesktopSessions(desktopId: string): void {
    for (const s of Array.from(this.sessions.values())) {
      if (s.desktopId === desktopId) s.close();
    }
  }

  public async hardResetDesktop(desktopId: string, desktopHomeDir?: string): Promise<void> {
    this.destroyDesktopSessions(desktopId);
    if (process.platform === 'linux') {
      const cleanupDirs: string[] = [];
      if (desktopHomeDir && fs.existsSync(desktopHomeDir)) {
        cleanupDirs.push(
          path.join(desktopHomeDir, 'app-profiles'),
          path.join(desktopHomeDir, '.config', 'google-chrome'),
          path.join(desktopHomeDir, '.config', 'chromium'),
          path.join(desktopHomeDir, '.config', 'BraveSoftware'),
          path.join(desktopHomeDir, '.mozilla', 'firefox')
        );
      }
      const lockNames = new Set([
        'SingletonLock',
        'SingletonCookie',
        'SingletonSocket',
        '.parentlock',
        'lock',
      ]);
      const removeLocks = (dir: string, depth = 0) => {
        if (depth > 3 || !fs.existsSync(dir)) return;
        try {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (lockNames.has(entry.name)) {
              try {
                fs.unlinkSync(full);
              } catch {}
            } else if (entry.isDirectory()) {
              removeLocks(full, depth + 1);
            }
          }
        } catch {}
      };
      for (const d of cleanupDirs) removeLocks(d);

      // Kill any orphan browser/streamer processes tied to this desktop's home dir
      if (desktopHomeDir) {
        try {
          spawnSync('pkill', ['-9', '-f', desktopHomeDir], {
            stdio: 'ignore',
            timeout: 2000,
          });
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  public destroyAll(): void {
    for (const s of Array.from(this.sessions.values())) {
      s.close();
    }
  }
}
