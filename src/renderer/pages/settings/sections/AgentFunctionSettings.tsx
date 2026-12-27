import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import RuntimeSelector from "@/components/RuntimeSelector";
import {
  normalizeChatQueueResponseMode,
  type AppConfig,
} from "@/config/types";
import type { RuntimeDetections } from "../../../../shared/types/runtime";
import {
  AGENT_RUNTIME_DISTRIBUTION_POLICY,
  defaultIntegratedRuntimeType,
} from "../../../../shared/integrated-runtimes/distribution-policy";

interface AgentFunctionSettingsProps {
  config: Pick<AppConfig, "defaultIntegratedRuntime" | "chatQueueResponseMode">;
  updateConfig: (patch: Partial<AppConfig>) => Promise<void>;
}

export default function AgentFunctionSettings({
  config,
  updateConfig,
}: AgentFunctionSettingsProps) {
  const { t: tSettings } = useTranslation("settings");
  const [detections, setDetections] = useState<RuntimeDetections>({
    builtin: { installed: true },
    dsh: { installed: false },
    antigravity: { installed: false },
    "claude-code": { installed: false },
    codex: { installed: false },
  });
  useEffect(() => {
    let active = true;
    void invoke<RuntimeDetections>("cmd_detect_runtimes")
      .then((result) => {
        if (active) setDetections(result);
      })
      .catch((error) =>
        console.error("[runtime] Default environment detection failed:", error),
      );
    return () => {
      active = false;
    };
  }, []);
  const responseMode = normalizeChatQueueResponseMode(config.chatQueueResponseMode);

  return (
    <section className="settings-group">
      <h3 className="settings-group-title">{tSettings("general.agentFeaturesTitle")}</h3>
      <div className="settings-surface">
        <div className="settings-row">
          <div className="settings-copy">
            <p className="settings-label">{tSettings("general.defaultRuntimeTitle")}</p>
            <p className="settings-hint">{tSettings("general.defaultRuntimeDescription")}</p>
          </div>
          <div className="settings-control w-72">
            <RuntimeSelector
              value={defaultIntegratedRuntimeType(
                AGENT_RUNTIME_DISTRIBUTION_POLICY,
                config.defaultIntegratedRuntime,
              )}
              detections={detections}
              variant="panel"
              integratedOnly
              onChange={(runtime) =>
                void updateConfig({
                  defaultIntegratedRuntime:
                    runtime === "dsh" ? "dsh" : "claude-agent-sdk",
                })
              }
            />
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-copy">
            <p className="settings-label">{tSettings("general.queueModeTitle")}</p>
            <p className="settings-hint">
              {responseMode === "turn"
                ? tSettings("general.queueTurnDescription")
                : tSettings("general.queueRealtimeDescription")}
            </p>
          </div>
          <div className="settings-segment" role="group" aria-label={tSettings("general.queueModeTitle")}>
            {(["realtime", "turn"] as const).map((mode) => (
              <button
                type="button"
                key={mode}
                aria-pressed={responseMode === mode}
                onClick={() => void updateConfig({ chatQueueResponseMode: mode })}
              >
                {mode === "turn" ? tSettings("general.queueTurn") : tSettings("general.queueRealtime")}
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
