import { invoke } from "@tauri-apps/api/core";
import { patchConfig } from "./config.ts";

/** Which OS notifications the user wants, beyond the ones that are always sent. */
export const notify = { agentDone: true };

export async function loadNotifySettings() {
  try {
    const config = await invoke<{ notifyAgentDone?: boolean }>("store_get", { kind: "config" });
    notify.agentDone = config.notifyAgentDone ?? true;
  } catch {
    // Keep the default.
  }
}

export async function saveNotifySettings(agentDone: boolean) {
  notify.agentDone = agentDone;
  await patchConfig({ notifyAgentDone: agentDone });
}
