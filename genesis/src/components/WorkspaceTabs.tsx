import React from "react";
import { Workspace } from "../services/project/workspace";
import { useWorkspaceStore } from "../store/workspaceStore";
import { X, FileCode, FileJson, File } from "lucide-react";

interface WorkspaceTabsProps {
  onTabSelect: (path: string) => void;
}

function getFileIcon(name: string) {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (['ts', 'tsx'].includes(ext)) return <FileCode size={12} className="text-blue-400 shrink-0" />;
  if (['js', 'jsx'].includes(ext)) return <FileCode size={12} className="text-yellow-400 shrink-0" />;
  if (ext === 'json') return <FileJson size={12} className="text-amber-400 shrink-0" />;
  if (['css', 'scss'].includes(ext)) return <File size={12} className="text-purple-400 shrink-0" />;
  return <FileCode size={12} className="text-zinc-400 shrink-0" />;
}

export const WorkspaceTabs: React.FC<WorkspaceTabsProps> = ({ onTabSelect }) => {
  const tabs = useWorkspaceStore(state => state.tabs);
  const activePath = useWorkspaceStore(state => state.activeTabPath);

  if (tabs.length === 0) return null;

  const handleTabClose = async (path: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const tab = tabs.find(t => t.path === path);
    if (tab && tab.isDirty) {
      const { DialogService } = await import("../services/dialogService");
      const confirm = await DialogService.confirm(
        "저장되지 않은 변경 사항이 있습니다. 저장하지 않고 닫으시겠습니까?",
        "확인"
      );
      if (!confirm) return;
    }
    Workspace.closeTab(path);
  };

  return (
    <div
      className="flex items-center gap-0.5 overflow-x-auto shrink-0 select-none"
      style={{
        height: 36,
        paddingLeft: 4,
        paddingRight: 4,
        background: 'var(--tab-bg, #f4f4f5)',
        borderBottom: '1px solid var(--tab-border, #e4e4e7)',
      }}
    >
      {tabs.map((tab) => {
        const isActive = tab.path.replace(/\\/g, '/').toLowerCase() === activePath?.replace(/\\/g, '/').toLowerCase();
        return (
          <div
            key={tab.path}
            onClick={() => onTabSelect(tab.path)}
            onMouseDown={(e) => {
              // Middle-click to close, like a browser tab
              if (e.button === 1) {
                e.preventDefault();
                handleTabClose(tab.path, e);
              }
            }}
            title={tab.path}
            className={`group ${isActive ? '' : 'hover:bg-black/5 dark:hover:bg-white/5'}`}
            style={{
              height: 28,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              paddingLeft: 10,
              paddingRight: 6,
              borderRadius: 6,
              cursor: 'default',
              fontSize: 12,
              fontWeight: isActive ? 500 : 400,
              whiteSpace: 'nowrap',
              maxWidth: 160,
              background: isActive
                ? 'var(--tab-active-bg, #ffffff)'
                : 'transparent',
              border: isActive
                ? '1px solid var(--tab-active-border, #e4e4e7)'
                : '1px solid transparent',
              color: isActive
                ? 'var(--tab-active-color, #09090b)'
                : 'var(--tab-inactive-color, #71717a)',
              boxShadow: isActive ? '0 1px 3px rgba(0,0,0,0.06)' : 'none',
              transition: 'color 0.1s, background 0.1s',
            }}
          >
            {getFileIcon(tab.name.split(/[/\\]/).pop() || tab.name)}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 1 }}>
              {tab.name.split(/[/\\]/).pop() || tab.name}
            </span>

            {/* Dirty indicator, replaced by close (X) on hover so unsaved tabs stay closable */}
            <div
              title={tab.isDirty ? "저장되지 않음 · 클릭하여 닫기 (Ctrl+S로 저장)" : "닫기 (가운데 클릭)"}
              style={{
                width: 16,
                height: 16,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: 4,
                flexShrink: 0,
              }}
              onClick={(e) => handleTabClose(tab.path, e)}
            >
              {tab.isDirty && (
                <span
                  className="group-hover:hidden"
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: '#f59e0b',
                    display: 'block',
                  }}
                />
              )}
              <X
                size={11}
                style={{ color: 'inherit', opacity: 0.55 }}
                className={`hover:opacity-100 hover:bg-black/5 dark:hover:bg-white/10 rounded-sm ${
                  tab.isDirty ? 'hidden group-hover:block' : 'block'
                }`}
              />
            </div>
          </div>
        );
      })}

      {/* CSS variables injected via dark mode className */}
      <style>{`
        .dark [class*="flex items-center gap-0.5"] {
          --tab-bg: #111113;
          --tab-border: #27272a;
          --tab-active-bg: #0d0d0e;
          --tab-active-border: #3f3f46;
          --tab-active-color: #f4f4f5;
          --tab-inactive-color: #71717a;
        }
      `}</style>
    </div>
  );
};

