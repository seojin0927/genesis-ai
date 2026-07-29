import React, { useEffect, useState } from "react";
import { TerminalService, type TerminalLog } from "../../services/terminal/terminal";

export const TerminalOutputView: React.FC = () => {
  const [logs, setLogs] = useState<TerminalLog[]>([]);

  useEffect(() => {
    return TerminalService.addChangeListener((l) => setLogs([...l]));
  }, []);

  if (logs.length === 0) {
    return (
      <div className="flex items-center justify-center h-full text-zinc-600 text-[11px] italic">
        에이전트 및 빌드 출력이 여기에 표시됩니다.
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto p-3 font-mono text-[11px] space-y-3">
      {logs.map((log, i) => (
        <div key={i} className="border-b border-zinc-900 pb-2">
          <div className="flex items-center gap-2 text-zinc-500 text-[10px] mb-1">
            <span className={log.executor === "ai" ? "text-purple-400" : "text-blue-400"}>
              {log.executor === "ai" ? "AI" : "User"}
            </span>
            <span className="truncate">{log.cwd}</span>
            <span className="ml-auto">{new Date(log.timestamp).toLocaleTimeString()}</span>
          </div>
          <div className="text-emerald-400 font-semibold">$ {log.command}</div>
          {log.output && (
            <pre className="mt-1 text-zinc-300 whitespace-pre-wrap">{log.output}</pre>
          )}
          {log.error && (
            <pre className="mt-1 text-red-400 whitespace-pre-wrap">{log.error}</pre>
          )}
        </div>
      ))}
    </div>
  );
};
