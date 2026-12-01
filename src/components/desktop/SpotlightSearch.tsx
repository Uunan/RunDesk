import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  CornerDownLeft,
  FileText,
  Folder,
  Globe,
  Layers,
  Monitor,
  Moon,
  Power,
  Search,
  Settings,
  Store,
  Terminal,
} from 'lucide-react';
import type { LinuxAppInfo, VFSNode } from '../../types/os';

export interface SpotlightItem {
  id: string;
  label: string;
  subtitle: string;
  category: 'Uygulamalar' | 'Dosyalar' | 'Hızlı Eylemler';
  icon: React.ReactNode;
  onSelect: () => void;
}

interface SpotlightSearchProps {
  open: boolean;
  onClose: () => void;
  nodes: VFSNode[];
  linuxApps: LinuxAppInfo[];
  onOpenNode: (node: VFSNode) => void;
  onOpenBrowser: () => void;
  onOpenTerminal: () => void;
  onOpenSettings: (tab?: 'display' | 'appearance' | 'stream') => void;
  onOpenAppStore: () => void;
  onLaunchLinuxApp: (app: LinuxAppInfo) => void;
  onToggleTheme: () => void;
  onToggleNightLight: () => void;
  onOpenWorkspaces: () => void;
  onHardReset: () => void;
}

export const SpotlightSearch: React.FC<SpotlightSearchProps> = ({
  open,
  onClose,
  nodes,
  linuxApps,
  onOpenNode,
  onOpenBrowser,
  onOpenTerminal,
  onOpenSettings,
  onOpenAppStore,
  onLaunchLinuxApp,
  onToggleTheme,
  onToggleNightLight,
  onOpenWorkspaces,
  onHardReset,
}) => {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const allItems = useMemo<SpotlightItem[]>(() => {
    const items: SpotlightItem[] = [
      {
        id: 'sys-browser',
        label: 'Tarayıcı',
        subtitle: 'Web Tarayıcısı',
        category: 'Uygulamalar',
        icon: <Globe className="w-4 h-4 text-blue-400" />,
        onSelect: onOpenBrowser,
      },
      {
        id: 'sys-terminal',
        label: 'Terminal',
        subtitle: 'Linux Komut Satırı',
        category: 'Uygulamalar',
        icon: <Terminal className="w-4 h-4 text-emerald-400" />,
        onSelect: onOpenTerminal,
      },
      {
        id: 'sys-settings',
        label: 'Ayarlar',
        subtitle: 'Sistem ve Ekran Tercihleri',
        category: 'Uygulamalar',
        icon: <Settings className="w-4 h-4 text-zinc-400" />,
        onSelect: () => onOpenSettings('display'),
      },
      {
        id: 'sys-store',
        label: 'Uygulama Mağazası',
        subtitle: 'Linux Uygulamaları Kur',
        category: 'Uygulamalar',
        icon: <Store className="w-4 h-4 text-violet-400" />,
        onSelect: onOpenAppStore,
      },
    ];

    for (const app of linuxApps) {
      if (!app.installed) continue;
      items.push({
        id: `linux-${app.id}`,
        label: app.name,
        subtitle: app.description || 'Linux Uygulaması',
        category: 'Uygulamalar',
        icon: <AppWindow className="w-4 h-4 text-sky-400" />,
        onSelect: () => onLaunchLinuxApp(app),
      });
    }

    for (const node of nodes) {
      if (!node.name || node.path.startsWith('/.trash')) continue;
      items.push({
        id: `node-${node.path}`,
        label: node.name,
        subtitle: node.path,
        category: 'Dosyalar',
        icon:
          node.isDir ? (
            <Folder className="w-4 h-4 text-amber-400" />
          ) : (
            <FileText className="w-4 h-4 text-zinc-400" />
          ),
        onSelect: () => onOpenNode(node),
      });
    }

    items.push(
      {
        id: 'act-display',
        label: 'Ekran & Çözünürlük Ayarları',
        subtitle: 'Çözünürlük, ölçek ve çoklu monitör',
        category: 'Hızlı Eylemler',
        icon: <Monitor className="w-4 h-4 text-blue-400" />,
        onSelect: () => onOpenSettings('display'),
      },
      {
        id: 'act-theme',
        label: 'Tema Değiştir (Açık / Koyu)',
        subtitle: 'Masaüstü temasını anında değiştir',
        category: 'Hızlı Eylemler',
        icon: <Moon className="w-4 h-4 text-indigo-400" />,
        onSelect: onToggleTheme,
      },
      {
        id: 'act-nightlight',
        label: 'Gece Işığı Aç / Kapat',
        subtitle: 'Sıcak renk filtresi',
        category: 'Hızlı Eylemler',
        icon: <Moon className="w-4 h-4 text-amber-400" />,
        onSelect: onToggleNightLight,
      },
      {
        id: 'act-workspaces',
        label: 'Çalışma Alanları',
        subtitle: 'Masaüstü genel görünümünü aç',
        category: 'Hızlı Eylemler',
        icon: <Layers className="w-4 h-4 text-emerald-400" />,
        onSelect: onOpenWorkspaces,
      },
      {
        id: 'act-hard-reset',
        label: 'Yeniden Başlat (Hard Reset)',
        subtitle: 'Takılan uygulamaları temizle ve masaüstünü yenile',
        category: 'Hızlı Eylemler',
        icon: <Power className="w-4 h-4 text-red-400" />,
        onSelect: onHardReset,
      }
    );

    return items;
  }, [
    linuxApps,
    nodes,
    onHardReset,
    onLaunchLinuxApp,
    onOpenAppStore,
    onOpenBrowser,
    onOpenNode,
    onOpenSettings,
    onOpenTerminal,
    onOpenWorkspaces,
    onToggleNightLight,
    onToggleTheme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('tr');
    if (!q) return allItems.slice(0, 8);
    return allItems
      .filter(
        (it) =>
          it.label.toLocaleLowerCase('tr').includes(q) ||
          it.subtitle.toLocaleLowerCase('tr').includes(q)
      )
      .slice(0, 10);
  }, [allItems, query]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  if (!open) return null;

  const runSelected = (item?: SpotlightItem) => {
    const target = item || filtered[selectedIdx];
    if (!target) return;
    onClose();
    target.onSelect();
  };

  return (
    <div
      data-testid="spotlight-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[9975] bg-black/35 backdrop-blur-sm flex items-start justify-center pt-[15vh] px-4 select-none overview-backdrop"
    >
      <div
        data-testid="spotlight-box"
        className="w-full max-w-[560px] rounded-2xl bg-[var(--os-surface)]/92 backdrop-blur-2xl border border-[var(--os-border-strong)] shadow-[0_30px_80px_rgba(0,0,0,0.55)] overflow-hidden text-[var(--os-text)] overview-strip"
      >
        {/* macOS Spotlight Input Bar */}
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-[var(--os-border)]">
          <Search className="w-5 h-5 text-[var(--os-text-muted)] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            data-testid="spotlight-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(filtered.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                runSelected();
              }
            }}
            placeholder="Spotlight Arama — Uygulama, dosya veya ayar..."
            className="flex-1 bg-transparent text-[15px] outline-none placeholder:text-[var(--os-text-muted)]"
          />
          <kbd className="px-1.5 py-0.5 rounded-md bg-[var(--os-surface-2)] border border-[var(--os-border)] text-[10px] font-mono text-[var(--os-text-muted)]">
            ESC
          </kbd>
        </div>

        {/* Results */}
        <div className="max-h-[360px] overflow-y-auto p-2 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--os-text-muted)]">
              Sonuç bulunamadı
            </div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === selectedIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`spotlight-item-${item.id}`}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => runSelected(item)}
                  className={`w-full px-3 py-2 rounded-xl flex items-center gap-3 text-left transition-colors ${
                    active
                      ? 'bg-blue-500 text-white'
                      : 'hover:bg-[var(--os-hover)] text-[var(--os-text)]'
                  }`}
                >
                  <div
                    className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                      active ? 'bg-white/20' : 'bg-[var(--os-surface-2)] border border-[var(--os-border)]'
                    }`}
                  >
                    {item.icon}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium truncate">{item.label}</div>
                    <div
                      className={`text-[11px] truncate ${
                        active ? 'text-white/80' : 'text-[var(--os-text-muted)]'
                      }`}
                    >
                      {item.subtitle}
                    </div>
                  </div>
                  <span
                    className={`text-[10px] shrink-0 ${
                      active ? 'text-white/85' : 'text-[var(--os-text-muted)]'
                    }`}
                  >
                    {active ? <CornerDownLeft className="w-3.5 h-3.5" /> : item.category}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
