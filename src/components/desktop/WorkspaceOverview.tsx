import React, { useEffect, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import type { OSWindow, VirtualDesktopInfo } from '../../types/os';
import { useDisplayViewport } from '../../contexts/DisplayContext';
import { WallpaperThumb } from './WallpaperLayer';

interface WorkspaceOverviewProps {
  open: boolean;
  desktops: VirtualDesktopInfo[];
  currentDesktop: VirtualDesktopInfo;
  windows: OSWindow[];
  wallpaperId: string;
  theme: 'dark' | 'light';
  onClose: () => void;
  onSwitchDesktop: (id: string) => void;
  onCreateDesktop: (name?: string) => void;
  onRenameDesktop: (id: string, name: string) => Promise<void> | void;
  onDeleteDesktop: (id: string) => void;
  onCopyDesktopLink: (id: string) => void;
}

export const WorkspaceOverview: React.FC<WorkspaceOverviewProps> = ({
  open,
  desktops,
  currentDesktop,
  windows,
  wallpaperId,
  theme,
  onClose,
  onSwitchDesktop,
  onCreateDesktop,
  onRenameDesktop,
  onDeleteDesktop,
}) => {
  const vp = useDisplayViewport();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');

  useEffect(() => {
    if (!open) {
      setEditingId(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (editingId) setEditingId(null);
        else onClose();
        return;
      }
      if (
        !editingId &&
        /^[1-9]$/.test(e.key) &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const idx = Number(e.key) - 1;
        if (desktops[idx]) {
          e.preventDefault();
          onSwitchDesktop(desktops[idx].id);
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, editingId, desktops, onClose, onSwitchDesktop]);

  if (!open) return null;

  const submitRename = async (id: string) => {
    const trimmed = draftName.trim();
    setEditingId(null);
    if (!trimmed) return;
    await onRenameDesktop(id, trimmed);
  };

  const visibleWindows = windows.filter((w) => !w.minimized);

  return (
    <div
      data-testid="workspace-overview"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[9968] bg-black/45 backdrop-blur-xl flex items-center justify-center p-8 select-none text-white overview-backdrop"
    >
      {/* Ultra-Simple Centered Strip: Desktop Previews + Right "+" Button */}
      <div className="flex flex-wrap items-center justify-center gap-5 max-w-6xl overview-strip">
        {desktops.map((d) => {
          const isCurrent = d.id === currentDesktop.id;
          const isEditing = editingId === d.id;

          return (
            <div
              key={d.id}
              data-testid={`workspace-card-${d.id}`}
              onClick={() => {
                if (!isEditing) {
                  onSwitchDesktop(d.id);
                  onClose();
                }
              }}
              title={d.name}
              className={`group relative w-64 aspect-video rounded-2xl overflow-hidden cursor-pointer transition-all duration-200 ${
                isCurrent
                  ? 'ring-2 ring-white shadow-[0_20px_50px_rgba(0,0,0,0.65)] scale-[1.03]'
                  : 'ring-1 ring-white/20 hover:ring-white/60 hover:scale-[1.02] opacity-85 hover:opacity-100'
              }`}
            >
              <WallpaperThumb wallpaperId={wallpaperId} theme={theme} className="absolute inset-0 w-full h-full !rounded-none" />
              <div className="absolute inset-0 bg-gradient-to-t from-black/55 via-transparent to-black/15" />

              {/* Miniature Window Silhouettes */}
              {isCurrent &&
                visibleWindows.slice(0, 5).map((win) => {
                  const leftPct = Math.max(4, Math.min(82, (win.x / Math.max(1, vp.width)) * 100));
                  const topPct = Math.max(6, Math.min(76, (win.y / Math.max(1, vp.height)) * 100));
                  const wPct = Math.max(12, Math.min(60, (win.width / Math.max(1, vp.width)) * 100));
                  const hPct = Math.max(14, Math.min(62, (win.height / Math.max(1, vp.height)) * 100));
                  return (
                    <div
                      key={win.id}
                      style={{
                        left: `${leftPct}%`,
                        top: `${topPct}%`,
                        width: `${wPct}%`,
                        height: `${hPct}%`,
                      }}
                      className="absolute rounded bg-white/20 border border-white/35 backdrop-blur-sm"
                    />
                  );
                })}

              {/* Hover-Only Minimal Actions (Rename / Delete) */}
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute top-2.5 right-2.5 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity"
              >
                <button
                  type="button"
                  title="Yeniden Adlandır"
                  onClick={() => {
                    setEditingId(d.id);
                    setDraftName(d.name);
                  }}
                  className="p-1.5 rounded-lg bg-black/50 hover:bg-black/75 border border-white/15 text-white/90"
                >
                  <Pencil className="w-3 h-3" />
                </button>
                {d.id !== 'main' && (
                  <button
                    type="button"
                    data-testid={`workspace-delete-${d.id}`}
                    title="Çalışma Alanını Sil"
                    onClick={() => onDeleteDesktop(d.id)}
                    className="p-1.5 rounded-lg bg-black/50 hover:bg-red-500/80 border border-white/15 text-white/90"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>

              {/* Inline Rename Input (only when editing) */}
              {isEditing && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="absolute inset-x-3 bottom-3"
                >
                  <input
                    type="text"
                    autoFocus
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    onBlur={() => submitRename(d.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') submitRename(d.id);
                      if (e.key === 'Escape') setEditingId(null);
                    }}
                    className="w-full px-2.5 py-1 rounded-lg bg-black/75 border border-white/40 text-xs text-white outline-none"
                  />
                </div>
              )}
            </div>
          );
        })}

        {/* Right-Side "+" tile: same size as a desktop card, black & white */}
        <button
          type="button"
          data-testid="workspace-create-btn"
          onClick={() => {
            onCreateDesktop();
            onClose();
          }}
          title="Yeni Masaüstü"
          className="group w-64 aspect-video rounded-2xl bg-black/70 hover:bg-black/85 ring-1 ring-white/30 hover:ring-white/80 flex items-center justify-center transition-colors"
        >
          <Plus className="w-14 h-14 text-white" strokeWidth={2.5} />
        </button>
      </div>
    </div>
  );
};
