import { test } from "node:test";
import assert from "node:assert/strict";
import "../test/harness.mjs";

const { connectProfile } = await import("./connect.ts");

/** Connects `profile` against a fake backend; returns the tabs opened and commands run. */
async function connect(profile: object, backend: Record<string, unknown>) {
  const commands: string[] = [];
  const opened: unknown[][] = [];
  globalThis.__invoke = async (command: string) => {
    commands.push(command);
    const answer = backend[command];
    if (answer instanceof Error) throw answer.message;
    return answer;
  };
  const tabs = { newSshTab: async (...args: unknown[]) => void opened.push(args) };
  const vpn = { refresh: async () => [{ connected: true }] };
  await connectProfile(tabs as never, { id: "p", name: "home", ...profile } as never, vpn as never);
  return { commands, opened };
}

const online = { state: "online" };
const probe = {
  hooks: { state: "current" },
  moshServer: true,
  moshServerPath: "/opt/mosh-server",
  tmux: true,
  localMosh: true,
};

test("a reachable host opens a tab, over Mosh when both ends have it", async () => {
  const { opened } = await connect(
    { transport: "auto" },
    { remote_reachable: online, remote_probe: probe },
  );
  assert.deepEqual(opened, [["p", "home", true, "mosh", "/opt/mosh-server", null]]);
  const plain = await connect(
    { transport: "auto" },
    { remote_reachable: online, remote_probe: { ...probe, moshServer: false } },
  );
  assert.equal(plain.opened[0][3], "ssh");
});

test("an unreachable host or a failed check opens no tab", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => 0); // toasts
  const offline = await connect({}, { remote_reachable: { state: "offline", reason: "timeout" } });
  assert.deepEqual(offline.opened, []);
  assert.deepEqual(offline.commands, ["remote_reachable"]);
  const failed = await connect({}, { remote_reachable: online, remote_probe: new Error("nope") });
  assert.deepEqual(failed.opened, []);
});

test("the VPN command is not run on a home network", async () => {
  const profile = { vpnPreConnect: "vpn up", homeNetworks: [{ gatewayMac: "aa", name: "home" }] };
  const { commands } = await connect(profile, {
    remote_reachable: online,
    network_fingerprint: { gatewayMac: "aa" },
    remote_probe: probe,
  });
  assert.ok(!commands.includes("vpn_pre_connect"));
});
