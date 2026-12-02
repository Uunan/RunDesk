import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export interface RunDeskConfig {
  name: string;
  host: string;
  port: number;
  dataDir: string;
  trustProxy: boolean;
  auth: {
    enabled: boolean;
    username: string;
    passwordHash: string;
    sessionSecret: string;
  };
  desktop: {
    defaultTheme: 'dark' | 'light';
    defaultWallpaper: string;
    allowMultiDesktop: boolean;
    filesystemMode: 'isolated' | 'host';
    hostRootPath: string;
  };
  linuxApps: {
    enabled: boolean;
    fps: number;
    quality: number;
    audio: boolean;
    allowInstall: boolean;
  };
}

export type TamgaConfig = RunDeskConfig;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, originalHex] = parts;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const original = Buffer.from(originalHex, 'hex');
    if (derived.length !== original.length) return false;
    return crypto.timingSafeEqual(derived, original);
  } catch {
    return false;
  }
}

export function getDefaultConfigPath(): string {
  const envPath = process.env.RUNDESK_CONFIG || process.env.TAMGA_CONFIG;
  if (envPath) {
    return path.resolve(envPath);
  }
  const cwdConfig = path.resolve(process.cwd(), 'rundesk.config.json');
  if (fs.existsSync(cwdConfig)) {
    return cwdConfig;
  }
  const legacyCwdConfig = path.resolve(process.cwd(), 'tamga.config.json');
  if (fs.existsSync(legacyCwdConfig)) {
    return legacyCwdConfig;
  }
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
    const primary = '/etc/rundesk/config.json';
    const legacy = '/etc/tamga-vdesktop/config.json';
    if (!fs.existsSync(primary) && fs.existsSync(legacy)) return legacy;
    return primary;
  }
  const userPrimary = path.join(os.homedir(), '.config', 'rundesk', 'config.json');
  const userLegacy = path.join(os.homedir(), '.config', 'tamga-vdesktop', 'config.json');
  if (!fs.existsSync(userPrimary) && fs.existsSync(userLegacy)) return userLegacy;
  return userPrimary;
}

export function getDefaultDataDir(): string {
  const envDir = process.env.RUNDESK_DATA_DIR || process.env.TAMGA_DATA_DIR;
  if (envDir) {
    return path.resolve(envDir);
  }
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
    const primary = '/var/lib/rundesk';
    const legacy = '/var/lib/tamga-vdesktop';
    if (!fs.existsSync(primary) && fs.existsSync(legacy)) return legacy;
    return primary;
  }
  const localStorage = path.resolve(process.cwd(), 'storage');
  if (fs.existsSync(localStorage)) {
    return localStorage;
  }
  const userPrimary = path.join(os.homedir(), '.local', 'share', 'rundesk');
  const userLegacy = path.join(os.homedir(), '.local', 'share', 'tamga-vdesktop');
  if (!fs.existsSync(userPrimary) && fs.existsSync(userLegacy)) return userLegacy;
  return userPrimary;
}

export function createDefaultConfig(overrides?: Partial<{
  host: string;
  port: number;
  dataDir: string;
  username: string;
  password: string;
  authEnabled: boolean;
}>): RunDeskConfig {
  const defaultPass = overrides?.password || 'rundesk2026';
  return {
    name: 'RunDesk',
    host: overrides?.host || '0.0.0.0',
    port: overrides?.port || 4800,
    dataDir: overrides?.dataDir || getDefaultDataDir(),
    trustProxy: true,
    auth: {
      enabled: overrides?.authEnabled ?? false,
      username: overrides?.username || 'admin',
      passwordHash: hashPassword(defaultPass),
      sessionSecret: crypto.randomBytes(32).toString('hex'),
    },
    desktop: {
      defaultTheme: 'dark',
      defaultWallpaper: 'mono-peaks',
      allowMultiDesktop: true,
      filesystemMode: 'isolated',
      hostRootPath: os.homedir(),
    },
    linuxApps: {
      enabled: process.platform === 'linux',
      fps: 45,
      quality: 4,
      audio: true,
      allowInstall: true,
    },
  };
}

export function saveConfig(configPath: string, config: RunDeskConfig): void {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
}

export function loadConfig(explicitPath?: string): { config: RunDeskConfig; configPath: string } {
  const configPath = explicitPath ? path.resolve(explicitPath) : getDefaultConfigPath();
  const base = createDefaultConfig();

  let fileCfg: Partial<RunDeskConfig> = {};
  if (fs.existsSync(configPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    } catch {
      fileCfg = {};
    }
  }

  const merged: RunDeskConfig = {
    ...base,
    ...fileCfg,
    auth: {
      ...base.auth,
      ...(fileCfg.auth || {}),
    },
    desktop: {
      ...base.desktop,
      ...(fileCfg.desktop || {}),
    },
    linuxApps: {
      ...base.linuxApps,
      ...(fileCfg.linuxApps || {}),
    },
  };

  // Environment variable overrides (RUNDESK_* primary, TAMGA_* legacy fallback)
  const envHost = process.env.RUNDESK_HOST || process.env.TAMGA_HOST;
  if (envHost) merged.host = envHost;
  const envPort = process.env.RUNDESK_PORT || process.env.TAMGA_PORT || process.env.PORT;
  if (envPort) {
    const parsedPort = Number(envPort);
    if (!Number.isNaN(parsedPort) && parsedPort > 0) merged.port = parsedPort;
  }
  const envDataDir = process.env.RUNDESK_DATA_DIR || process.env.TAMGA_DATA_DIR;
  if (envDataDir) merged.dataDir = path.resolve(envDataDir);
  const envAuthEnabled = process.env.RUNDESK_AUTH_ENABLED ?? process.env.TAMGA_AUTH_ENABLED;
  if (envAuthEnabled !== undefined) {
    merged.auth.enabled = envAuthEnabled === 'true' || envAuthEnabled === '1';
  }
  const envUser = process.env.RUNDESK_USER || process.env.TAMGA_USER;
  if (envUser) merged.auth.username = envUser;
  const envPass = process.env.RUNDESK_PASSWORD || process.env.TAMGA_PASSWORD;
  if (envPass) {
    merged.auth.passwordHash = hashPassword(envPass);
    merged.auth.enabled = true;
  }

  return { config: merged, configPath };
}
