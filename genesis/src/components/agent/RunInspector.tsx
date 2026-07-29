import React from "react";
import type { AgentRunTelemetryReport } from "../../services/agent/observability/types";

interface RunInspectorProps {
  telemetry: AgentRunTelemetryReport | null;
}

export const RunInspector: React.FC<RunInspectorProps> = ({ telemetry }) => {
  if (!telemetry) return null;

  const { status, durationMs, model, counters, modelCalls, fallbackReasons } = telemetry;
  const lastCall = modelCalls.length > 0 ? modelCalls[modelCalls.length - 1] : null;

  return (
    <div className="run-inspector" style={{ padding: "16px", border: "1px solid #ccc", borderRadius: "8px", margin: "16px 0", backgroundColor: "#f9f9f9", color: "#333", fontSize: "14px" }}>
      <h3 style={{ marginTop: 0, borderBottom: "1px solid #ddd", paddingBottom: "8px" }}>Telemetry Inspector</h3>
      
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginBottom: "16px" }}>
        <div><strong>Status:</strong> {status}</div>
        <div><strong>Duration:</strong> {durationMs} ms</div>
        <div><strong>Model:</strong> {model}</div>
        <div><strong>Total Tokens:</strong> {counters.promptTokens + counters.completionTokens}</div>
        <div><strong>Model Calls:</strong> {counters.modelCalls}</div>
        <div><strong>Tool Calls:</strong> {counters.toolCalls}</div>
      </div>
      
      <div style={{ marginBottom: "16px" }}>
        <strong>Model Performance (Last Call)</strong>
        {lastCall ? (
          <ul style={{ margin: "4px 0", paddingLeft: "24px" }}>
            <li>TTFT (Time To First Token): {lastCall.ttftClientMs !== undefined ? `${lastCall.ttftClientMs} ms` : "N/A"}</li>
            <li>TPS (Tokens Per Second): {lastCall.tps !== undefined ? lastCall.tps.toFixed(2) : "N/A"}</li>
            <li>Input Tokens: {lastCall.promptTokens} | Output Tokens: {lastCall.completionTokens}</li>
          </ul>
        ) : (
          <p style={{ margin: "4px 0", fontStyle: "italic", color: "#666" }}>No model calls recorded.</p>
        )}
      </div>

      <div>
        <strong>Failures & Fallbacks</strong>
        <ul style={{ margin: "4px 0", paddingLeft: "24px" }}>
          <li>Tool Failures: {counters.toolFailures}</li>
          <li>Model Failures: {counters.modelFailures}</li>
          <li>Diagnostics Retries: {counters.diagnosticsRetries}</li>
          <li>Fallbacks: {fallbackReasons.length}</li>
        </ul>
      </div>
    </div>
  );
};
