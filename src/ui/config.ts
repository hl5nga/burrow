import { invoke } from "@tauri-apps/api/core";

/**
 * Saves only the settings given. The Rust side merges them into config.json
 * under a lock, so two features saving at once can't undo each other.
 */
export function patchConfig(patch: Record<string, unknown>): Promise<void> {
  return invoke("config_patch", { patch });
}
