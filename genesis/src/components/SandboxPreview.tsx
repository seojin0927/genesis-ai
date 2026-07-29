import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  RotateCw,
  ExternalLink,
  Globe,
  Loader2,
  Play,
  Square,
  AlertCircle,
} from "lucide-react";
import { FileSystemService } from "../services/filesystem/fileSystemService";
import { PathResolver } from "../services/filesystem/pathResolver";

interface SandboxPreviewProps {
  projectRoot: string;
  theme: "dark" | "light";
  /** Bump after agent file writes to force iframe reload */
  refreshToken?: number;
  /** When true, start scanning immediately (panel already open) */
  autoActivate?: boolean;
}

const COMMON_PORTS = [5173, 3000, 4173, 8080, 5174, 4200, 8000];

async function probePort(port: number, timeoutMs = 1200): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetch(`http://127.0.0.1:${port}/`, {
      mode: "no-cors",
      signal: controller.signal,
      cache: "no-store",
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function parsePortFromDevScript(script: string): number | null {
  const m = script.match(/(?:--port|-p)\s+(\d{2,5})/);
  if (m) return parseInt(m[1], 10);
  const url = script.match(/localhost:(\d{2,5})/);
  if (url) return parseInt(url[1], 10);
  return null;
}

export const SandboxPreview: React.FC<SandboxPreviewProps> = ({
  projectRoot,
  theme,
  refreshToken = 0,
  autoActivate = false,
}) => {
  const [port, setPort] = useState<number>(5173);
  const [isActive, setIsActive] = useState<boolean>(autoActivate);
  const [isServerRunning, setIsServerRunning] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [url, setUrl] = useState<string>("http://localhost:5173");
  const [devHint, setDevHint] = useState<string>("npm run dev");
  const [statusMsg, setStatusMsg] = useState<string>("");
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const portRef = useRef(port);
  portRef.current = port;

  // Reset + detect port when project changes
  useEffect(() => {
    if (!projectRoot) return;
    setIsServerRunning(false);
    setStatusMsg("");
    setPort(5173);
    setUrl("http://localhost:5173");
    if (autoActivate) setIsActive(true);

    (async () => {
      try {
        const pkgPath = PathResolver.resolvePath("package.json", projectRoot);
        const raw = await FileSystemService.readFile(pkgPath);
        const pkg = JSON.parse(raw);
        const scripts = pkg.scripts || {};
        const devScript = scripts.dev || scripts.start || scripts.preview || "";
        if (scripts.dev) setDevHint("npm run dev");
        else if (scripts.start) setDevHint("npm start");
        else if (scripts.preview) setDevHint("npm run preview");
        const detected = parsePortFromDevScript(devScript);
        if (detected) {
          setPort(detected);
          setUrl(`http://localhost:${detected}`);
        }
      } catch {
        /* no package.json */
      }
    })();
  }, [projectRoot, autoActivate]);

  const checkLocalServer = useCallback(async (preferredPort?: number) => {
    setIsLoading(true);
    setStatusMsg("포트 스캔 중…");
    const preferred = preferredPort || portRef.current;
    try {
      const order = [
        preferred,
        ...COMMON_PORTS.filter((p) => p !== preferred),
      ];
      for (const p of order) {
        const ok = await probePort(p);
        if (ok) {
          setPort(p);
          setUrl(`http://localhost:${p}`);
          setIsServerRunning(true);
          setStatusMsg(`포트 ${p} 연결됨`);
          return;
        }
      }
      setIsServerRunning(false);
      setStatusMsg("개발 서버를 찾지 못했습니다");
    } catch {
      setIsServerRunning(false);
      setStatusMsg("연결 실패");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    void checkLocalServer(port);
    const interval = setInterval(() => void checkLocalServer(portRef.current), 8000);
    return () => clearInterval(interval);
  }, [isActive, projectRoot, checkLocalServer]);

  const handleReload = useCallback(() => {
    if (iframeRef.current && isServerRunning) {
      setIsLoading(true);
      const base = url.split("?")[0];
      iframeRef.current.src = `${base}?_=${Date.now()}`;
    }
  }, [url, isServerRunning]);

  // Agent file-write → soft reload (disk already updated)
  useEffect(() => {
    if (!refreshToken || !isActive || !isServerRunning) return;
    handleReload();
  }, [refreshToken, isActive, isServerRunning, handleReload]);

  const handleIframeLoad = () => {
    setIsLoading(false);
  };

  const handleOpenExternal = () => {
    window.open(url, "_blank");
  };

  const handleToggleActive = () => {
    setIsActive(!isActive);
  };

  const projectName =
    projectRoot.replace(/\\/g, "/").split("/").pop() || "project";

  return (
    <div
      data-theme={theme}
      className="flex flex-col h-full w-full bg-zinc-50/20 dark:bg-zinc-950/10 overflow-hidden relative"
    >
      <div className="h-[35px] border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900/50 flex items-center px-3 gap-2 select-none shrink-0">
        <Globe size={12} className="text-zinc-400 dark:text-zinc-500" />
        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
          UI Sandbox
        </span>

        {isActive && (
          <div className="flex items-center gap-1 bg-zinc-100 dark:bg-zinc-900 px-2 py-0.5 rounded border border-zinc-200 dark:border-zinc-800 ml-2">
            <span className="text-[9.5px] font-mono text-zinc-500 dark:text-zinc-400">
              Port:
            </span>
            <input
              type="number"
              value={port}
              onChange={(e) => setPort(parseInt(e.target.value, 10) || 5173)}
              onBlur={() => isActive && void checkLocalServer(port)}
              className="bg-transparent font-mono text-[9.5px] w-10 text-zinc-700 dark:text-zinc-300 outline-none border-none p-0 focus:ring-0"
            />
            {statusMsg && (
              <span className="text-[9px] text-zinc-400 dark:text-zinc-500 max-w-[100px] truncate ml-1">
                {statusMsg}
              </span>
            )}
          </div>
        )}

        <div className="ml-auto flex items-center gap-1">
          {isActive && (
            <>
              <button
                onClick={() => void checkLocalServer(port)}
                disabled={isLoading}
                title="서버 다시 검색"
                className="p-1 rounded hover:bg-zinc-200/60 dark:hover:bg-zinc-800/60 text-zinc-500 dark:text-zinc-400 transition-colors"
              >
                {isLoading ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <RotateCw size={12} />
                )}
              </button>
              <button
                onClick={handleReload}
                disabled={isLoading || !isServerRunning}
                title="새로고침"
                className="p-1 rounded hover:bg-zinc-200/60 dark:hover:bg-zinc-800/60 text-zinc-500 dark:text-zinc-400 transition-colors"
              >
                <RotateCw size={12} />
              </button>
              <button
                onClick={handleOpenExternal}
                title="브라우저에서 열기"
                className="p-1 rounded hover:bg-zinc-200/60 dark:hover:bg-zinc-800/60 text-zinc-500 dark:text-zinc-400 transition-colors"
              >
                <ExternalLink size={12} />
              </button>
            </>
          )}
          <button
            onClick={handleToggleActive}
            style={{
              padding: "2px 8px",
              borderRadius: "4px",
              fontSize: "9.5px",
              fontWeight: 600,
              background: isActive
                ? "rgba(239, 68, 68, 0.08)"
                : theme === "dark"
                ? "rgba(255, 255, 255, 0.05)"
                : "#f4f4f5",
              color: isActive
                ? "#ef4444"
                : theme === "dark"
                ? "#d4d4d4"
                : "#27272a",
              border: isActive
                ? "1px solid rgba(239, 68, 68, 0.15)"
                : theme === "dark"
                ? "1px solid rgba(255, 255, 255, 0.1)"
                : "1px solid #e4e4e7",
            }}
            className="flex items-center gap-1 active:scale-[0.98] transition-all"
          >
            {isActive ? (
              <>
                <Square size={9} fill="currentColor" className="stroke-none" />
                <span>중지</span>
              </>
            ) : (
              <>
                <Play size={9} fill="currentColor" className="stroke-none" />
                <span>미리보기 활성화</span>
              </>
            )}
          </button>
        </div>
      </div>

      <div className="flex-1 relative flex flex-col bg-white dark:bg-zinc-950">
        {isActive ? (
          isServerRunning ? (
            <div className="flex-1 w-full h-full relative">
              <iframe
                ref={iframeRef}
                src={url}
                onLoad={handleIframeLoad}
                className="w-full h-full border-none bg-white"
                title={`${projectName} — Dev Server Sandbox`}
                sandbox="allow-same-origin allow-scripts allow-popups allow-forms"
              />
              {isLoading && (
                <div className="absolute inset-0 bg-white/60 dark:bg-zinc-950/60 flex items-center justify-center backdrop-blur-[1px]">
                  <Loader2
                    className="animate-spin text-zinc-500 dark:text-zinc-400"
                    size={24}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center p-6 text-center select-none text-zinc-400">
              <AlertCircle size={28} className="mb-2 text-zinc-500" />
              <h3 className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                서버 오프라인
              </h3>
              <p className="text-[10px] mt-1 max-w-[240px] leading-relaxed">
                포트 {port}에서 응답이 없습니다. 터미널에서{" "}
                <code className="bg-zinc-100 dark:bg-zinc-900 px-1 rounded text-zinc-600 dark:text-zinc-300 font-mono">
                  {devHint}
                </code>
                를 실행한 뒤 다시 검색하세요.
              </p>
              <button
                type="button"
                onClick={() => void checkLocalServer(port)}
                className="mt-3 text-[10px] px-2.5 py-1 rounded border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                다시 검색
              </button>
            </div>
          )
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center select-none text-zinc-300 dark:text-zinc-800">
            <Globe
              size={40}
              className="stroke-[1] mb-2 text-zinc-300 dark:text-zinc-700"
            />
            <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-600">
              UI Preview Sandbox
            </h3>
            <p className="text-[10px] text-zinc-400 dark:text-zinc-700 mt-1 max-w-[200px] leading-relaxed">
              미리보기를 활성화하면 package.json의 dev 포트를 감지하고 로컬
              서버를 스캔합니다.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
