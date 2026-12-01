import React, { createContext, useContext } from 'react';
import {
  DEFAULT_DISPLAY_PREFERENCES,
  type DisplayPreferences,
  type DisplayResolutionId,
} from '../types/os';

export interface ResolutionPresetOption {
  id: DisplayResolutionId;
  label: string;
  width: number;
  height: number;
  tag: string;
}

export const RESOLUTION_PRESETS: ResolutionPresetOption[] = [
  { id: 'auto', label: 'Otomatik (Doğal)', width: 0, height: 0, tag: 'Yerel Piksel' },
  { id: '1920x1080', label: '1920 × 1080', width: 1920, height: 1080, tag: 'Full HD' },
  { id: '1600x900', label: '1600 × 900', width: 1600, height: 900, tag: 'HD+ Dengeli' },
  { id: '1440x900', label: '1440 × 900', width: 1440, height: 900, tag: 'WXGA+' },
  { id: '1366x768', label: '1366 × 768', width: 1366, height: 768, tag: 'HD Akıcı' },
  { id: '1280x800', label: '1280 × 800', width: 1280, height: 800, tag: '16:10 Hızlı' },
  { id: '1280x720', label: '1280 × 720', width: 1280, height: 720, tag: '720p Hızlı' },
  { id: '1024x640', label: '1024 × 640', width: 1024, height: 640, tag: 'Maksimum Hız' },
];

export function parseDisplayResolution(
  res?: DisplayResolutionId | string
): { width: number; height: number } | null {
  if (!res || res === 'auto') return null;
  const match = String(res).match(/^(\d{3,4})x(\d{3,4})$/);
  if (!match) return null;
  const w = Math.max(800, Math.min(3840, Number(match[1])));
  const h = Math.max(500, Math.min(2160, Number(match[2])));
  return { width: w, height: h };
}

export interface DisplayViewportMetrics {
  width: number;
  height: number;
  realWidth: number;
  realHeight: number;
  scale: number;
  offsetX: number;
  offsetY: number;
  displayId: number;
  isSecondary: boolean;
  isScaled: boolean;
}

export function computeDisplayViewport(
  realWidth: number,
  realHeight: number,
  displayPrefs?: Partial<DisplayPreferences>,
  displayId = 1
): DisplayViewportMetrics {
  const safeRealW = Math.max(360, Math.round(realWidth || 1280));
  const safeRealH = Math.max(320, Math.round(realHeight || 800));
  const cfg = { ...DEFAULT_DISPLAY_PREFERENCES, ...(displayPrefs || {}) };
  const isSecondary = displayId > 1;
  const chosenRes = isSecondary ? cfg.secondaryResolution : cfg.resolution;
  const parsed = parseDisplayResolution(chosenRes);

  if (parsed) {
    const rw = parsed.width;
    const rh = parsed.height;
    if (cfg.scalingMode === 'center') {
      const fitDown = rw > safeRealW || rh > safeRealH;
      const scale = fitDown ? Math.min(safeRealW / rw, safeRealH / rh) : 1;
      const offsetX = Math.max(0, Math.round((safeRealW - rw * scale) / 2));
      const offsetY = Math.max(0, Math.round((safeRealH - rh * scale) / 2));
      return {
        width: rw,
        height: rh,
        realWidth: safeRealW,
        realHeight: safeRealH,
        scale,
        offsetX,
        offsetY,
        displayId,
        isSecondary,
        isScaled: scale !== 1 || offsetX !== 0 || offsetY !== 0,
      };
    }

    const scale = Math.min(safeRealW / rw, safeRealH / rh);
    const offsetX = Math.max(0, Math.round((safeRealW - rw * scale) / 2));
    const offsetY = Math.max(0, Math.round((safeRealH - rh * scale) / 2));
    return {
      width: rw,
      height: rh,
      realWidth: safeRealW,
      realHeight: safeRealH,
      scale,
      offsetX,
      offsetY,
      displayId,
      isSecondary,
      isScaled: Math.abs(scale - 1) > 0.002 || offsetX !== 0 || offsetY !== 0,
    };
  }

  const uiScale = Math.max(0.75, Math.min(1.5, Number(cfg.uiScale) || 1));
  if (Math.abs(uiScale - 1) <= 0.01) {
    return {
      width: safeRealW,
      height: safeRealH,
      realWidth: safeRealW,
      realHeight: safeRealH,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      displayId,
      isSecondary,
      isScaled: false,
    };
  }

  const logicalW = Math.max(720, Math.round(safeRealW / uiScale));
  const logicalH = Math.max(480, Math.round(safeRealH / uiScale));
  const scale = safeRealW / logicalW;
  return {
    width: logicalW,
    height: logicalH,
    realWidth: safeRealW,
    realHeight: safeRealH,
    scale,
    offsetX: 0,
    offsetY: 0,
    displayId,
    isSecondary,
    isScaled: true,
  };
}

export interface DisplayContextValue extends DisplayViewportMetrics {
  toLogicalPoint: (clientX: number, clientY: number) => { x: number; y: number };
  toLogicalRect: (rect: DOMRect) => {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}

const DEFAULT_CTX: DisplayContextValue = {
  width: 1280,
  height: 800,
  realWidth: 1280,
  realHeight: 800,
  scale: 1,
  offsetX: 0,
  offsetY: 0,
  displayId: 1,
  isSecondary: false,
  isScaled: false,
  toLogicalPoint: (clientX, clientY) => ({ x: clientX, y: clientY }),
  toLogicalRect: (rect) => ({
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  }),
};

const DisplayContext = createContext<DisplayContextValue>(DEFAULT_CTX);

export const DisplayProvider: React.FC<{
  metrics: DisplayViewportMetrics;
  children: React.ReactNode;
}> = ({ metrics, children }) => {
  const value: DisplayContextValue = {
    ...metrics,
    toLogicalPoint: (clientX, clientY) => ({
      x: (clientX - metrics.offsetX) / (metrics.scale || 1),
      y: (clientY - metrics.offsetY) / (metrics.scale || 1),
    }),
    toLogicalRect: (rect) => {
      const s = metrics.scale || 1;
      const left = (rect.left - metrics.offsetX) / s;
      const top = (rect.top - metrics.offsetY) / s;
      const width = rect.width / s;
      const height = rect.height / s;
      return {
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
      };
    },
  };

  return <DisplayContext.Provider value={value}>{children}</DisplayContext.Provider>;
};

export function useDisplayViewport(): DisplayContextValue {
  return useContext(DisplayContext);
}
