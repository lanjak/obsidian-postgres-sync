import { App, PluginSettingTab, type SettingDefinitionItem } from "obsidian";
import type QdrantSyncPlugin from "./main";

export interface QdrantSyncSettings {
  postgrestUrl: string;
  apiToken: string;
  embedUrl: string;
  embedApiKey: string;
  pullIntervalSeconds: number;
  clientCertPath: string;
  clientKeyPath: string;
}

export const DEFAULT_SETTINGS: QdrantSyncSettings = {
  postgrestUrl: "",
  apiToken: "",
  embedUrl: "",
  embedApiKey: "",
  pullIntervalSeconds: 30,
  clientCertPath: "",
  clientKeyPath: "",
};

export class QdrantSyncSettingTab extends PluginSettingTab {
  plugin: QdrantSyncPlugin;

  constructor(app: App, plugin: QdrantSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override getControlValue(key: string): unknown {
    // The device name lives in this device's local storage, not in data.json.
    if (key === "deviceName") return this.plugin.deviceName();
    return super.getControlValue(key);
  }

  override setControlValue(key: string, value: unknown): void | Promise<void> {
    if (key === "deviceName") {
      this.plugin.setDeviceName(typeof value === "string" ? value : "");
      return;
    }
    if ((key === "postgrestUrl" || key === "embedUrl") && typeof value === "string") {
      value = value.replace(/\/+$/, "");
    }
    return super.setControlValue(key, value);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: "PostgREST URL",
        desc: "Your PostgREST instance in front of Postgres, e.g. https://postgrest.example.com",
        control: { type: "text", key: "postgrestUrl" },
      },
      {
        name: "API key",
        desc: "Sent as an X-Api-Key header, checked by your PostgREST pre-request auth function - see the project repo's sql/schema.sql for the setup",
        control: { type: "text", key: "apiToken" },
      },
      {
        name: "Embedding server URL",
        desc: "Optional. A llama.cpp server with --embedding enabled, e.g. https://embed.example.com. Leave empty to sync without embeddings: the notes then have no embedding for semantic search.",
        control: { type: "text", key: "embedUrl" },
      },
      {
        name: "Embed API key",
        desc: "Optional - only needed if the embedding server requires auth. Sent as an Authorization: Bearer header.",
        control: { type: "text", key: "embedApiKey" },
      },
      {
        name: "Client certificate (desktop)",
        desc: "Optional - path to a PEM certificate to present when the server asks for one, e.g. ~/.config/raictx/device.pem",
        control: { type: "text", key: "clientCertPath" },
      },
      {
        name: "Client certificate key (desktop)",
        desc: "Optional - path to the PEM private key for the client certificate",
        control: { type: "text", key: "clientKeyPath" },
      },
      {
        name: "Pull interval (seconds)",
        desc: "How often to poll Postgres for remote changes",
        control: { type: "number", key: "pullIntervalSeconds", min: 5 },
      },
      {
        name: "Device name",
        desc: "Shown in the note history and in the names of conflict copies. Stored on this device only.",
        control: { type: "text", key: "deviceName" },
      },
      {
        name: "Reset sync state",
        desc: "Forget what this device last synced and compare every note with the server again. Notes that differ and have no common version get a conflict copy. Use only if sync on this device is stuck.",
        render: (setting) => {
          setting.addButton((btn) =>
            btn.setButtonText("Reset").onClick(async () => {
              await this.plugin.sync.resetSyncState();
            }),
          );
        },
      },
    ];
  }
}
