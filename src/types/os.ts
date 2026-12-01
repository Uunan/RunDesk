export interface VFSNode {
  name: string;
  path: string;
  parentPath: string;
  isDir: boolean;
  extension: string;
  size: number;
  childCount: number;
  createdAt: string;
  modifiedAt: string;
  originalPath?: string;
}

export interface StreamPreferences {
  preset: 'performance' | 'balanced' | 'ultra' | 'custom';
  dynamicQualityDrop: boolean;
  motionQuality: number;
  motionScale: number;
  maxDpr: number;
  settlePng: boolean;
  settleDelayMs: number;
  x11Fps: number;
  x11MaxQuality: number;
  x11MotionQuality: number;
  audioEnabled: boolean;
  scrollSensitivity?: number;
  smoothBuffer?: boolean;
  streamEngine?:
    | 'webrtc-hybrid-gate'
    | 'webrtc-hybrid'
    | 'mjpeg-baseline'
    | 'webcodecs-h264-444';
}

export interface BrowserPreferences {
  defaultUrl: string;
  closeTabsOnExit: boolean;
}

export interface TerminalPreferences {
  fontSize: number;
  cursorBlink: boolean;
}

export interface UiPreferences {
  showFullscreenNotice: boolean;
}

export type DisplayResolutionId =
  | 'auto'
  | '1920x1080'
  | '1600x900'
  | '1440x900'
  | '1366x768'
  | '1280x800'
  | '1280x720'
  | '1024x640';

export interface DisplayPreferences {
  resolution: DisplayResolutionId;
  scalingMode: 'fit' | 'center';
  uiScale: number;
  refreshRate: 30 | 45 | 60;
  nightLight: boolean;
  nightLightStrength: number;
  multiMonitorLayout: 'extend-right' | 'extend-left';
  secondaryResolution: DisplayResolutionId;
}

export interface MediaPreferences {
  speakerDeviceId: string;
  micEnabled: boolean;
  micDeviceId: string;
  micGain: number;
  cameraEnabled: boolean;
  cameraDeviceId: string;
  cameraResolution: '480p' | '720p';
  cameraMirror: boolean;
}

export interface ScreensaverPreferences {
  enabled: boolean;
  idleMinutes: number;
  scene: string;
  customVideoUrl?: string;
  requirePassword: boolean;
  passwordDelayMinutes: number;
}

export interface LockScreenPreferences {
  style: 'wallpaper' | 'blur' | 'minimal' | 'clock';
  requirePassword: boolean;
  showClock: boolean;
}

export interface DockPreferences {
  position: 'bottom' | 'top' | 'left' | 'right';
  style: 'floating' | 'macos' | 'full' | 'minimal';
  size: 'sm' | 'md' | 'lg';
  barScale: number;
  iconScale: number;
  color: 'auto' | 'dark' | 'light' | 'obsidian' | 'midnight' | 'emerald' | 'amethyst' | 'custom';
  customColor?: string;
  opacity: number;
  blur: number;
  showLabels: boolean;
  magnification: boolean;
  magnificationScale: number;
}

export interface DesktopMeta {
  positions: Record<string, { x: number; y: number }>;
  trashOrigins: Record<string, string>;
  preferences: {
    wallpaper: string;
    customWallpaper?: string;
    theme: 'dark' | 'light';
    iconSize: 'sm' | 'md' | 'lg';
    autoArrange: boolean;
    sortBy: 'name' | 'extension' | 'size' | 'modifiedAt';
    stream: StreamPreferences;
    browser: BrowserPreferences;
    terminal: TerminalPreferences;
    ui: UiPreferences;
    dock: DockPreferences;
    display?: DisplayPreferences;
    media?: MediaPreferences;
    screensaver?: ScreensaverPreferences;
    lockScreen?: LockScreenPreferences;
    defaultApps?: Record<string, string>;
  };
}

export const DEFAULT_STREAM_PREFERENCES: StreamPreferences = {
  preset: 'balanced',
  dynamicQualityDrop: true,
  motionQuality: 65,
  motionScale: 0.75,
  maxDpr: 2,
  settlePng: true,
  settleDelayMs: 200,
  x11Fps: 60,
  x11MaxQuality: 86,
  x11MotionQuality: 58,
  audioEnabled: true,
  scrollSensitivity: 1.0,
  smoothBuffer: false,
  streamEngine: 'webrtc-hybrid',
};

export const DEFAULT_BROWSER_PREFERENCES: BrowserPreferences = {
  defaultUrl: 'https://www.google.com',
  closeTabsOnExit: true,
};

export const DEFAULT_TERMINAL_PREFERENCES: TerminalPreferences = {
  fontSize: 13,
  cursorBlink: true,
};

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  showFullscreenNotice: false,
};

export const DEFAULT_DISPLAY_PREFERENCES: DisplayPreferences = {
  resolution: 'auto',
  scalingMode: 'fit',
  uiScale: 1,
  refreshRate: 60,
  nightLight: false,
  nightLightStrength: 35,
  multiMonitorLayout: 'extend-right',
  secondaryResolution: 'auto',
};

export const DEFAULT_MEDIA_PREFERENCES: MediaPreferences = {
  speakerDeviceId: 'default',
  micEnabled: false,
  micDeviceId: 'default',
  micGain: 100,
  cameraEnabled: false,
  cameraDeviceId: 'default',
  cameraResolution: '720p',
  cameraMirror: true,
};

export const DEFAULT_SCREENSAVER_PREFERENCES: ScreensaverPreferences = {
  enabled: false,
  idleMinutes: 5,
  scene: 'wheat-field',
  customVideoUrl: '',
  requirePassword: true,
  passwordDelayMinutes: 0,
};

export const DEFAULT_LOCK_SCREEN_PREFERENCES: LockScreenPreferences = {
  style: 'wallpaper',
  requirePassword: true,
  showClock: true,
};

export const DEFAULT_DOCK_PREFERENCES: DockPreferences = {
  position: 'bottom',
  style: 'floating',
  size: 'md',
  barScale: 1.4,
  iconScale: 1.4,
  color: 'auto',
  customColor: '#18181b',
  opacity: 86,
  blur: 18,
  showLabels: true,
  magnification: true,
  magnificationScale: 1.45,
};

export interface VirtualDesktopInfo {
  id: string;
  name: string;
  createdAt: string;
}

export interface AuthStatus {
  enabled: boolean;
  authenticated: boolean;
  username?: string;
  serverName?: string;
  version?: string;
  hostname?: string;
}

export interface LinuxRuntimeStatus {
  platform: string;
  isLinux: boolean;
  guiReady: boolean;
  missingDeps: string[];
  hasAudio: boolean;
  isRoot: boolean;
  distro: string;
}

export interface SystemInfoResponse {
  name: string;
  version: string;
  hostname: string;
  port: number;
  dataDir: string;
  filesystemMode: string;
  authEnabled: boolean;
  runtime: LinuxRuntimeStatus;
  disk?: {
    totalGB: number;
    usedGB: number;
    availGB: number;
    percent: number;
  };
}

export interface LinuxAppInfo {
  id: string;
  name: string;
  description: string;
  command: string;
  category: 'browser' | 'development' | 'media' | 'office' | 'communication' | 'system' | 'other';
  publisher?: string;
  accent?: string;
  featured?: boolean;
  iconName?: string;
  installed: boolean;
  installable?: boolean;
  uninstallable?: boolean;
  packageName?: string;
  desktopFile?: string;
  needsNoSandbox?: boolean;
  launchMode?: 'gui' | 'terminal' | 'web';
}

export interface AptSearchResult {
  packageName: string;
  summary: string;
  installed: boolean;
}

export interface RunningLinuxSession {
  sessionId: string;
  desktopId: string;
  appId: string;
  appName: string;
  title: string;
  width: number;
  height: number;
  openedAsExtraWindow?: boolean;
}

export interface TelemetryData {
  desktopId: string;
  cpuCores: number;
  cpuPercent: number;
  ramTotalGB: number;
  ramUsedGB: number;
  ramPercent: number;
  uptimeSeconds: number;
  desktopsCount: number;
  hostname?: string;
  distro?: string;
  linuxGuiReady?: boolean;
  engine: {
    ready: boolean;
    executable: string;
    activeTabs: number;
    webPagesCount: number;
    fps: number;
  };
}

export interface TabSummary {
  id: string;
  url: string;
  title: string;
  favicon: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isSecure: boolean;
  isPlayingAudio: boolean;
  mode: 'newtab' | 'file' | 'web';
  filePath?: string;
}

export interface MediaHardwareStatus {
  pulseRunning: boolean;
  sinks: Array<{ id: string; name: string; state: string }>;
  sources: Array<{ id: string; name: string; state: string }>;
  virtualMicName: string;
  virtualMicReady: boolean;
  virtualMicActiveClients: number;
  videoDevices: string[];
  v4l2LoopbackReady: boolean;
  cameraNote: string;
}

export type SettingsTabId =
  | 'display'
  | 'stream'
  | 'dock'
  | 'appearance'
  | 'media'
  | 'terminal'
  | 'system';

export type WindowKind =
  | 'browser'
  | 'web-app'
  | 'folder'
  | 'preview'
  | 'properties'
  | 'terminal'
  | 'linux-app'
  | 'app-store'
  | 'vscode'
  | 'settings';

export interface OSWindow {
  id: string;
  kind: WindowKind;
  title: string;
  displayId?: number;
  folderPath?: string;
  previewNodePath?: string;
  vscodeUrl?: string;
  webAppUrl?: string;
  targetNodePath?: string;
  appSessionId?: string;
  appViewId?: string;
  appId?: string;
  appIconName?: string;
  launching?: boolean;
  terminalSessionId?: string;
  terminalCwd?: string;
  terminalInitialCommand?: string;
  settingsTab?: SettingsTabId;
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  maximized: boolean;
  snap?: 'left' | 'right' | null;
  zIndex: number;
}

export interface ClipboardState {
  mode: 'copy' | 'cut';
  paths: string[];
}

export interface ToastItem {
  id: string;
  title: string;
  message: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  createdAt: number;
  actionLabel?: string;
  onAction?: () => void;
}

export interface WallpaperPreset {
  id: string;
  name: string;
  animated?: boolean;
  dynamicTime?: boolean;
  category?: 'studio' | 'nature' | 'cosmic';
}

export const WALLPAPERS: WallpaperPreset[] = [
  /* ─── TAMGA STUDIO FLAGSHIP & ARCHITECTURAL ─── */
  { id: 'mono-peaks', name: 'Geometrik Dağ', animated: false, category: 'studio' },
  { id: 'geo-aurora', name: 'Kuzey Işıkları', animated: true, category: 'cosmic' },
  { id: 'silk-flow', name: 'İpek Akışı', animated: true, category: 'studio' },
  { id: 'geo-dunes', name: 'Çöl Kumulları', animated: false, category: 'studio' },
  { id: 'geo-prism', name: 'Kristal Prizma', animated: false, category: 'studio' },
  { id: 'geo-waves', name: 'Topo Dalgalar', animated: false, category: 'studio' },
  { id: 'geo-horizon', name: 'Minimal Ufuk', animated: false, category: 'studio' },
  { id: 'glass-orbs', name: 'Cam Küreler', animated: false, category: 'studio' },
  { id: 'golden-waves', name: 'Altın Dalgalar', animated: false, category: 'studio' },
  { id: 'dark-fractal', name: 'Karanlık Fraktal', animated: false, category: 'studio' },
  { id: 'prism-spectrum', name: 'Prizma Işığı', animated: false, category: 'studio' },
  { id: 'cyber-grid', name: 'Siber Izgara', animated: false, category: 'studio' },

  /* ─── LIVING NATURE & ATMOSPHERIC ─── */
  { id: 'wheat-field', name: 'Buğday Tarlası', animated: true, dynamicTime: true, category: 'nature' },
  { id: 'ocean-horizon', name: 'Okyanus Ufku', animated: true, dynamicTime: true, category: 'nature' },
  { id: 'moonlit-lake', name: 'Ay Işığı Gölü', animated: true, dynamicTime: true, category: 'nature' },
  { id: 'rainy-forest', name: 'Yağmurlu Orman', animated: true, category: 'nature' },
  { id: 'cherry-blossom', name: 'Kiraz Çiçeği', animated: true, category: 'nature' },
  { id: 'snowy-pines', name: 'Karlı Çamlık', animated: true, category: 'nature' },
  { id: 'bamboo-breeze', name: 'Bambu Korusu', animated: false, category: 'nature' },
  { id: 'lavender-valley', name: 'Lavanta Vadisi', animated: false, dynamicTime: true, category: 'nature' },
  { id: 'red-canyon', name: 'Kızıl Kanyon', animated: false, dynamicTime: true, category: 'nature' },
  { id: 'glacial-mirror', name: 'Buzul Yansıması', animated: false, category: 'nature' },
  { id: 'nordic-sea', name: 'Kuzey Denizi', animated: false, category: 'nature' },

  /* ─── COSMIC & ELEMENTAL ─── */
  { id: 'starry-nebula', name: 'Yıldızlı Nebula', animated: true, category: 'cosmic' },
  { id: 'volcanic-glow', name: 'Volkanik Parıltı', animated: true, category: 'cosmic' },
  { id: 'solar-eclipse', name: 'Güneş Tutulması', animated: false, category: 'cosmic' },
];

export function isWallpaperAnimated(wallpaperId: string): boolean {
  return Boolean(WALLPAPERS.find((w) => w.id === wallpaperId)?.animated);
}

