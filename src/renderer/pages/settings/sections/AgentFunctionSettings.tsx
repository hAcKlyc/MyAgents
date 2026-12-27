import { useRuntimeDetections } from "@/hooks/useRuntimeDetections";
import { useTranslation } from "react-i18next";
import RuntimeSelector from "@/components/RuntimeSelector";
import {
  normalizeChatQueueResponseMode,
  type AppConfig,
} from "@/config/types";
import {
  AGENT_RUNTIME_DISTRIBUTION_POLICY,
  defaultIntegratedRuntimeType,
} from "../../../../shared/integrated-runtimes/distribution-policy";

interface AgentFunctionSettingsProps {
  config: Pick<AppConfig, "chatQueueResponseMode">;
  updateConfig: (patch: Partial<AppConfig>) => Promise<void>;
}

export default function AgentFunctionSettings({
  config,
  updateConfig,
}: AgentFunctionSettingsProps) {
  const { t: tSettings } = useTranslation("settings");
  const responseMode = normalizeChatQueueResponseMode(config.chatQueueResponseMode);

  return (
    <section className="settings-group">
      <h3 className="settings-group-title">{tSettings("general.agentFeaturesTitle")}</h3>
      <div className="settings-surface">
        <div className="settings-row">
          <div className="settings-copy">
            <p className="settings-label">{tSettings("general.queueModeTitle")}</p>
            <p className="settings-hint">{tSettings("general.queueModeDescription")}</p>
          </div>
          <div className="settings-segment" role="group" aria-label={tSettings("general.queueModeTitle")}>
            {(["realtime", "turn"] as const).map((mode) => (
              <button
                type="button"
                key={mode}
                aria-pressed={responseMode === mode}
                onClick={() => void updateConfig({ chatQueueResponseMode: mode })}
              >
                {mode === "turn" ? tSettings("general.queueSendTurn") : tSettings("general.queueSendRealtime")}
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export function NewAgentRuntimeSetting({ config, updateConfig }: {
  config: Pick<AppConfig, "newAgentIntegratedRuntime">;
  updateConfig: AgentFunctionSettingsProps["updateConfig"];
}) {
  const { t: tSettings } = useTranslation("settings");
  const { detections, detecting, detectionFailed } = useRuntimeDetections();
  return (
    <div className="settings-row">
      <div className="settings-copy">
        <p className="settings-label">{tSettings("general.defaultRuntimeTitle")}</p>
        <p className="settings-hint">{tSettings("general.defaultRuntimeDescription")}</p>
      </div>
      <div className="settings-control w-72">
        <RuntimeSelector
          value={defaultIntegratedRuntimeType(
            AGENT_RUNTIME_DISTRIBUTION_POLICY,
            config.newAgentIntegratedRuntime,
          )}
          detections={detections}
          detecting={detecting}
          detectionFailed={detectionFailed}
          variant="panel"
          restoreTriggerFocus
          integratedOnly
          onChange={(runtime) =>
            void updateConfig({
              newAgentIntegratedRuntime:
                runtime === "dsh" ? "dsh" : "claude-agent-sdk",
            })
          }
        />
      </div>
    </div>
  );
}
