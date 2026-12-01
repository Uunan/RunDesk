import type { OSWindow } from '../types/os';

export interface DetectedPhysicalScreen {
  id: string;
  label: string;
  width: number;
  height: number;
  availLeft: number;
  availTop: number;
  availWidth: number;
  availHeight: number;
  isPrimary: boolean;
  devicePixelRatio: number;
}

export interface ScreenDetectionResult {
  supported: boolean;
  secureContext: boolean;
  isExtendedHint: boolean;
  permissionState: 'granted' | 'prompt' | 'denied' | 'unavailable';
  screens: DetectedPhysicalScreen[];
  note: string;
}

interface ScreenDetailsLike {
  screens: Array<{
    label?: string;
    width: number;
    height: number;
    availLeft: number;
    availTop: number;
    availWidth: number;
    availHeight: number;
    isPrimary?: boolean;
    devicePixelRatio?: number;
  }>;
}

export async function detectPhysicalDisplays(interactive = false): Promise<ScreenDetectionResult> {
  if (typeof window === 'undefined') {
    return {
      supported: false,
      secureContext: false,
      isExtendedHint: false,
      permissionState: 'unavailable',
      screens: [],
      note: 'Tarayıcı ortamı yok.',
    };
  }

  const fallbackPrimary: DetectedPhysicalScreen = {
    id: 'screen-1',
    label: 'Ana Monitör',
    width: window.screen?.width || window.innerWidth,
    height: window.screen?.height || window.innerHeight,
    availLeft: 0,
    availTop: 0,
    availWidth: window.screen?.availWidth || window.innerWidth,
    availHeight: window.screen?.availHeight || window.innerHeight,
    isPrimary: true,
    devicePixelRatio: window.devicePixelRatio || 1,
  };

  const winWithScreens = window as Window & {
    getScreenDetails?: () => Promise<ScreenDetailsLike>;
  };
  const screenObj = window.screen as Screen & { isExtended?: boolean };
  const isExtendedHint = Boolean(screenObj?.isExtended);
  const secureContext = Boolean(window.isSecureContext);
  const hasApi = typeof winWithScreens.getScreenDetails === 'function';

  if (!hasApi || !secureContext) {
    return {
      supported: hasApi,
      secureContext,
      isExtendedHint,
      permissionState: 'unavailable',
      screens: [fallbackPrimary],
      note: !secureContext
        ? 'Otomatik fiziksel monitör algılama HTTPS veya localhost bağlantılarında çalışır; HTTP ortamında "İkinci Ekran Penceresi"ni açıp diğer monitörünüze taşıyabilirsiniz.'
        : 'Tarayıcınız çoklu ekran algılama API’sini desteklemiyor; manuel ikinci ekran penceresini kullanabilirsiniz.',
    };
  }

  let permState: ScreenDetectionResult['permissionState'] = 'prompt';
  try {
    const perms = navigator.permissions as Permissions | undefined;
    if (perms?.query) {
      const q = await perms.query({ name: 'window-management' as PermissionName });
      if (q.state === 'granted' || q.state === 'denied' || q.state === 'prompt') {
        permState = q.state;
      }
    }
  } catch {
    // ignore permission query failure
  }

  if (!interactive && permState !== 'granted') {
    return {
      supported: true,
      secureContext,
      isExtendedHint,
      permissionState: permState,
      screens: [fallbackPrimary],
      note: isExtendedHint
        ? 'Tarayıcı ek monitör algıladı. Tam monitör bilgisi için "Ekranları Algıla" düğmesine tıklayın.'
        : 'Çoklu monitör düzeni için "Ekranları Algıla" veya "İkinci Ekranı Aç" kullanabilirsiniz.',
    };
  }

  try {
    const details = await winWithScreens.getScreenDetails!();
    const mapped: DetectedPhysicalScreen[] = (details.screens || []).map((s, idx) => ({
      id: `screen-${idx + 1}`,
      label: s.label || (s.isPrimary ? 'Birincil Ekran' : `Harici Ekran ${idx + 1}`),
      width: s.width,
      height: s.height,
      availLeft: s.availLeft,
      availTop: s.availTop,
      availWidth: s.availWidth,
      availHeight: s.availHeight,
      isPrimary: Boolean(s.isPrimary ?? idx === 0),
      devicePixelRatio: s.devicePixelRatio || 1,
    }));
    const normalized = mapped.length > 0 ? mapped : [fallbackPrimary];
    return {
      supported: true,
      secureContext: true,
      isExtendedHint: isExtendedHint || normalized.length > 1,
      permissionState: 'granted',
      screens: normalized,
      note:
        normalized.length > 1
          ? `${normalized.length} fiziksel ekran algılandı.`
          : '1 fiziksel ekran algılandı; yine de harici bir ikinci ekran penceresi açabilirsiniz.',
    };
  } catch {
    return {
      supported: true,
      secureContext,
      isExtendedHint,
      permissionState: 'denied',
      screens: [fallbackPrimary],
      note: 'Tarayıcı çoklu ekran izni verilmedi. "İkinci Ekranı Aç" penceresiyle manuel kullanabilirsiniz.',
    };
  }
}

export function openSecondaryDisplayWindow(
  desktopId: string,
  physicalScreens?: DetectedPhysicalScreen[],
  _layout: 'extend-right' | 'extend-left' = 'extend-right'
): Window | null {
  if (typeof window === 'undefined') return null;
  const u = new URL(window.location.href);
  u.searchParams.set('desktop', desktopId || 'main');
  u.searchParams.set('display', '2');

  const secondary = physicalScreens?.find((s) => !s.isPrimary) || physicalScreens?.[1];
  const features = secondary
    ? `popup=yes,left=${Math.round(secondary.availLeft)},top=${Math.round(
        secondary.availTop
      )},width=${Math.round(secondary.availWidth)},height=${Math.round(secondary.availHeight)}`
    : `popup=yes,width=${Math.min(1280, window.screen?.availWidth || 1280)},height=${Math.min(
        800,
        window.screen?.availHeight || 800
      )}`;

  const winName = `tamga_display_2_${desktopId || 'main'}`;
  const opened = window.open(u.toString(), winName, features);
  if (opened) {
    try {
      opened.focus();
    } catch {}
  }
  return opened;
}

export type MultiDisplaySyncMessage =
  | {
      kind: 'hello';
      displayId: number;
      width: number;
      height: number;
      realWidth: number;
      realHeight: number;
      msgId?: string;
    }
  | { kind: 'bye'; displayId: number; msgId?: string }
  | { kind: 'request_sync'; displayId: number; msgId?: string }
  | { kind: 'windows_sync'; windows: OSWindow[]; focusedWindowId: string | null; msgId?: string }
  | { kind: 'window_upsert'; win: OSWindow; msgId?: string }
  | {
      kind: 'window_cmd';
      action: 'focus' | 'close' | 'minimize' | 'toggleMaximize' | 'updateBounds' | 'moveDisplay';
      winId: string;
      bounds?: Partial<OSWindow>;
      targetDisplayId?: number;
      msgId?: string;
    };

export function createMultiDisplayChannel(
  desktopId: string,
  sendWs: (msg: Record<string, unknown>) => void,
  onMessage: (msg: MultiDisplaySyncMessage) => void
) {
  let bc: BroadcastChannel | null = null;
  const seenMsgIds = new Map<string, number>();

  const dispatchOnce = (raw: MultiDisplaySyncMessage) => {
    if (!raw || typeof raw !== 'object') return;
    if (raw.msgId) {
      if (seenMsgIds.has(raw.msgId)) return;
      seenMsgIds.set(raw.msgId, Date.now());
      if (seenMsgIds.size > 200) {
        const oldestKey = seenMsgIds.keys().next().value;
        if (oldestKey) seenMsgIds.delete(oldestKey);
      }
    }
    onMessage(raw);
  };

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel(`tamga_display_sync_${desktopId}`);
      bc.onmessage = (ev) => {
        if (ev.data && typeof ev.data === 'object') {
          dispatchOnce(ev.data as MultiDisplaySyncMessage);
        }
      };
    }
  } catch {
    bc = null;
  }

  const post = (payload: MultiDisplaySyncMessage) => {
    const withId: MultiDisplaySyncMessage = {
      ...payload,
      msgId:
        payload.msgId ||
        `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    };
    seenMsgIds.set(withId.msgId!, Date.now());
    try {
      bc?.postMessage(withId);
    } catch {}
    sendWs({ type: 'display_sync', payload: withId });
  };

  return {
    post,
    handleWsPayload: (payload: unknown) => {
      if (payload && typeof payload === 'object') {
        dispatchOnce(payload as MultiDisplaySyncMessage);
      }
    },
    close: () => {
      try {
        bc?.close();
      } catch {}
    },
  };
}
