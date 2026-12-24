import { invoke } from "@tauri-apps/api/core";
import {
  emptyCommand,
  normalizeCommand,
  suggestVpnDisconnect,
  vpnStartCommand,
  validateCommand,
  type FieldErrors,
  type StoredCommand,
  type Transport,
} from "./command-validation";
import { showToast } from "./toast";
import { checkReachable } from "./reachability";
import { t, onLocaleChange } from "../i18n";
import type { SettingsPage, SettingsWindow } from "./settings-window";
import { el } from "./dom";

/** One entry of `vpn_status`. */
interface VpnService {
  name: string;
  kind: string;
  connected: boolean;
}

interface CommandsFile {
  version: number;
  commands: StoredCommand[];
}

function initials(c: StoredCommand): string {
  const source = (c.name || c.sshHost || "?").replace(/^[^@]*@/, "");
  const words = source.split(/[\s.\-_]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : source.slice(0, 2);
  return letters.toUpperCase();
}

interface FieldSpec {
  key: keyof StoredCommand;
  label: string;
  multiline?: boolean;
  placeholder?: string;
  hint?: string;
  mono?: boolean;
}

/** Built fresh on every render (instead of a static constant) so it always
 * reflects the current locale — see onLocaleChange in CommandManager. */
function buildFields(): FieldSpec[] {
  return [
    {
      key: "name",
      label: t("commandManager.fields.name.label"),
      placeholder: t("commandManager.fields.name.placeholder"),
    },
    {
      key: "sshHost",
      label: t("commandManager.fields.sshHost.label"),
      placeholder: t("commandManager.fields.sshHost.placeholder"),
      mono: true,
    },
    {
      key: "sshUser",
      label: t("commandManager.fields.sshUser.label"),
      placeholder: t("commandManager.fields.sshUser.placeholder"),
      mono: true,
    },
    {
      key: "sshPort",
      label: t("commandManager.fields.sshPort.label"),
      placeholder: t("commandManager.fields.sshPort.placeholder"),
      mono: true,
    },
    {
      key: "tmuxSession",
      label: t("commandManager.fields.tmuxSession.label"),
      placeholder: t("commandManager.fields.tmuxSession.placeholder"),
      mono: true,
    },
    {
      key: "vpnPreConnect",
      label: t("commandManager.fields.vpnPreConnect.label"),
      placeholder: t("commandManager.fields.vpnPreConnect.placeholder"),
      mono: true,
    },
    {
      key: "vpnPostDisconnect",
      label: t("commandManager.fields.vpnPostDisconnect.label"),
      placeholder: t("commandManager.fields.vpnPostDisconnect.placeholder"),
      hint: t("commandManager.fields.vpnPostDisconnect.hint"),
      mono: true,
    },
    {
      key: "description",
      label: t("commandManager.fields.description.label"),
      multiline: true,
    },
  ];
}

/** Settings → Connections: registering, editing and deleting SSH profiles.
 * (Plain shell commands are the panel's saved commands.) */
export class CommandManager implements SettingsPage {
  /**
   * Replaces `connect` until the next `open()`. Lets a caller — the startup
   * connection list's "새 연결" flow — see that a connection was actually
   * started, without every other caller needing to know about that.
   */
  private connectOverride?: (profile: StoredCommand) => void;
  /** What `open()` asked to edit, applied once the list is loaded. */
  private pending?: string | Partial<StoredCommand>;
  /** A form is up: coming back from another page keeps it, typing and all. */
  private editing = false;
  private advancedOpen = false;

  readonly element = el("div", "manager");
  private readonly list = el("div", "mgmt-rows");
  private readonly count = el("span", "mgmt-count");
  private readonly form = el("form", "mgmt-form");
  private readonly listTitleText = el("span");
  private readonly addButton = el("button", "btn");
  private commands: StoredCommand[] = [];
  private draft: StoredCommand = emptyCommand("ssh-profile");
  private vpns: VpnService[] = [];
  private errors: FieldErrors = {};
  private deleteArmed = false;

  constructor(
    private readonly connect: (profile: StoredCommand) => void,
    private readonly window: SettingsWindow,
  ) {
    const listPane = el("div", "mgmt-list");
    const head = el("div", "mgmt-list-head");
    const title = el("h3");
    title.append(this.listTitleText, this.count);
    this.addButton.type = "button";
    this.addButton.addEventListener("click", () => this.edit(emptyCommand("ssh-profile")));
    head.append(title, this.addButton);
    listPane.append(head, this.list);
    this.element.append(listPane, this.form);
    this.form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.save();
    });

    // Lives for the app's lifetime (a top-level singleton, see main.ts), so
    // this subscription is never unsubscribed — same as the other app-lifetime
    // managers.
    onLocaleChange(() => this.retranslate());
    this.retranslate();
  }

  private retranslate() {
    this.listTitleText.textContent = t("commandManager.listTitle");
    this.addButton.textContent = t("commandManager.addNew");
    this.renderList();
    this.renderForm();
  }

  /** Opens Settings here, editing `target` (an existing id, or a prefilled new entry). */
  open(
    target?: string | Partial<StoredCommand>,
    onClose?: () => void,
    connectOverride?: (profile: StoredCommand) => void,
  ) {
    this.pending = target;
    this.connectOverride = connectOverride;
    this.window.open("connections", onClose);
  }

  private close() {
    this.window.close();
  }

  private profiles(): StoredCommand[] {
    return this.commands.filter((c) => c.type === "ssh-profile");
  }

  private first(): StoredCommand {
    return this.profiles()[0] ?? emptyCommand("ssh-profile");
  }

  async show() {
    await this.load();
    void this.loadVpns();
    const target = this.pending;
    this.pending = undefined;
    if (typeof target === "string") {
      this.edit(this.commands.find((c) => c.id === target) ?? this.first());
    } else if (target) {
      this.edit({ ...emptyCommand("ssh-profile"), ...target, id: "" });
    } else if (this.editing) {
      this.renderList();
      this.renderForm();
    } else {
      this.edit(this.first());
    }
  }

  hide(closing: boolean) {
    if (closing) this.editing = false;
  }

  private async load() {
    const file = await invoke<CommandsFile>("store_get", { kind: "commands" });
    this.commands = file.commands;
  }

  /** Not awaited by open(): asking scutil and Tailscale can take a moment. */
  private async loadVpns() {
    const all = await invoke<VpnService[]>("vpn_status").catch(() => []);
    // A bare utun tunnel has no name a command could start it by.
    this.vpns = all.filter((v) => v.kind !== "utun");
    const picks = this.form.querySelector<HTMLElement>(".vpn-picks");
    if (picks) this.fillVpnPicks(picks);
  }

  private fillVpnPicks(picks: HTMLElement) {
    picks.replaceChildren();
    picks.hidden = this.vpns.length === 0;
    for (const vpn of this.vpns) {
      const command = vpnStartCommand(vpn);
      const pick = el("button", "vpn-pick", vpn.name);
      pick.type = "button";
      pick.title = command;
      pick.classList.toggle("on", vpn.connected);
      pick.classList.toggle("selected", this.draft.vpnPreConnect === command);
      pick.addEventListener("click", () => this.pickVpn(command));
      picks.append(pick);
    }
  }

  private pickVpn(command: string) {
    // A disconnect command that was derived from the old choice follows the new one.
    const old = suggestVpnDisconnect(this.draft.vpnPreConnect ?? "");
    if (old && this.draft.vpnPostDisconnect === old) {
      this.draft.vpnPostDisconnect = suggestVpnDisconnect(command);
    }
    this.draft.vpnPreConnect = command;
    for (const key of ["vpnPreConnect", "vpnPostDisconnect"] as const) {
      const input = this.form.querySelector<HTMLInputElement>(`#mgmt-${key}`);
      if (input) input.value = this.draft[key] ?? "";
    }
    const picks = this.form.querySelector<HTMLElement>(".vpn-picks");
    if (picks) this.fillVpnPicks(picks);
  }

  private async persist() {
    await invoke("store_put", {
      kind: "commands",
      value: { version: 1, commands: this.commands },
    });
  }

  private edit(command: StoredCommand) {
    this.draft = { ...command };
    this.errors = {};
    this.deleteArmed = false;
    this.editing = true;
    this.advancedOpen = false;
    this.renderList();
    this.renderForm();
    this.form.querySelector<HTMLInputElement>("input, textarea")?.focus();
  }

  private renderList() {
    const profiles = this.profiles();
    this.count.textContent = ` · ${profiles.length}`;
    this.list.replaceChildren();
    if (profiles.length === 0) {
      this.list.append(el("div", "mgmt-empty", t("commandManager.emptyList")));
    }
    for (const c of profiles) {
      const row = el("button", "cmd-row host-card");
      row.type = "button";
      if (c.id === this.draft.id) row.classList.add("sel");

      const main = el("div", "cr-main");
      const name = el("div", "cr-name", c.name || (c.sshHost ?? ""));
      if (c.tmuxSession)
        name.append(el("span", "cr-tag", t("commandManager.tmuxTag", { session: c.tmuxSession })));
      main.append(name, el("div", "cr-sub", c.sshHost ?? ""));

      const avatar = el("div", "host-avatar", initials(c));
      const dot = el("span", "h-status unknown");
      dot.title = t("commandManager.checking");
      avatar.append(dot);
      void checkReachable(c.id).then((r) => {
        dot.className = `h-status ${r.state}`;
        dot.title =
          r.state === "online"
            ? t("commandManager.online")
            : r.state === "offline"
              ? t("commandManager.offline", { reason: r.reason })
              : t("commandManager.proxyUnknown");
      });
      const connect = el("span", "cr-connect", t("commandManager.connect"));
      connect.title = t("commandManager.connectTitle", { host: c.sshHost ?? "" });
      connect.addEventListener("click", (e) => {
        e.stopPropagation();
        // connect() first: callers that check "did a connection start?" from
        // the onClose callback (the launcher's new-profile flow) need this
        // to have already happened by the time close() fires onClose.
        (this.connectOverride ?? this.connect)(c);
        this.close();
      });
      row.append(avatar, main, connect);
      row.addEventListener("click", () => this.edit(c));
      this.list.append(row);
    }
  }

  private renderForm() {
    const d = this.draft;
    const isNew = !d.id;
    this.form.replaceChildren();
    this.form.append(
      el(
        "h3",
        undefined,
        isNew ? t("commandManager.newTitle") : d.name || d.sshHost || t("commandManager.untitled"),
      ),
    );

    // The VPN settings, folded away: most connections have none.
    const advanced = el("details", "mgmt-advanced");
    const summary = el("summary", undefined, t("commandManager.advanced"));
    if (d.vpnPreConnect || d.vpnPostDisconnect || d.homeNetworks?.length)
      summary.append(el("span", "mgmt-advanced-set", t("commandManager.advancedSet")));
    advanced.append(summary);
    advanced.open =
      this.advancedOpen || !!(this.errors.vpnPreConnect || this.errors.vpnPostDisconnect);
    advanced.addEventListener("toggle", () => (this.advancedOpen = advanced.open));

    for (const spec of buildFields()) {
      const vpn = spec.key === "vpnPreConnect" || spec.key === "vpnPostDisconnect";
      const into: HTMLElement = vpn ? advanced : this.form;
      const field = el("div", "field");
      const id = `mgmt-${spec.key}`;
      const label = el("label", undefined, spec.label);
      label.htmlFor = id;
      const input = spec.multiline ? el("textarea", "input") : el("input", "input");
      input.id = id;
      if (spec.mono) input.classList.add("mono");
      input.placeholder = spec.placeholder ?? "";
      input.spellcheck = false;
      input.value = String(d[spec.key] ?? "");
      input.addEventListener("input", () => {
        (this.draft as unknown as Record<string, string>)[spec.key] = input.value;
      });
      field.append(label, input);
      if (spec.key === "vpnPreConnect") {
        const picks = el("div", "vpn-picks");
        this.fillVpnPicks(picks);
        input.addEventListener("input", () => this.fillVpnPicks(picks));
        field.append(picks);
      }
      const errorKey = this.errors[spec.key];
      if (errorKey)
        field.append(el("div", "field-error", t(`commandManager.validation.${errorKey}`)));
      else if (spec.hint) field.append(el("div", "field-hint", spec.hint));
      // The description comes after the folded part, as it always came last.
      if (spec.key === "description") this.form.append(advanced);
      into.append(field);

      if (spec.key === "sshHost") this.form.append(this.transportField());
      if (spec.key === "sshPort") this.form.append(this.passwordField());
      if (spec.key === "vpnPreConnect") advanced.append(this.homeNetworksField());
      if (spec.key === "vpnPostDisconnect") {
        const suggest = el("button", "btn ghost vpn-suggest", t("commandManager.vpnAutofill"));
        suggest.type = "button";
        suggest.addEventListener("click", () => {
          const guess = suggestVpnDisconnect(this.draft.vpnPreConnect ?? "");
          if (guess) {
            this.draft.vpnPostDisconnect = guess;
            this.renderForm();
          } else {
            showToast(t("commandManager.vpnAutofillFailed"));
          }
        });
        field.append(suggest);
      }
    }

    const actions = el("div", "form-actions");
    const save = el(
      "button",
      "btn",
      isNew ? t("commandManager.register") : t("commandManager.save"),
    );
    save.type = "submit";
    actions.append(save);
    if (!isNew) {
      const del = el(
        "button",
        "btn danger",
        this.deleteArmed ? t("commandManager.deleteConfirm") : t("commandManager.delete"),
      );
      del.type = "button";
      del.addEventListener("click", () => void this.remove());
      actions.append(del);
    }
    this.form.append(actions);
  }

  /** Whether a login password is saved in the Keychain for this profile, and a way to delete it. */
  /** Only there once a password is saved, to let the user delete it. */
  private passwordField(): HTMLElement {
    const field = el("div", "field");
    field.hidden = true;
    const profileId = this.draft.id;
    if (profileId) {
      void invoke<boolean>("ssh_password_saved", { profileId }).then((saved) => {
        if (!saved) return;
        const clear = el("button", "btn ghost", t("commandManager.password.clear"));
        clear.type = "button";
        clear.addEventListener("click", async () => {
          await invoke("ssh_password_clear", { profileId }).catch(() => {});
          showToast(t("commandManager.password.cleared"));
          this.renderForm();
        });
        field.append(
          el("label", undefined, t("commandManager.password.label")),
          el("div", "field-hint", t("commandManager.password.saved")),
          clear,
        );
        field.hidden = false;
      });
    }
    return field;
  }

  /** Networks where the VPN step is skipped; others always run it first. */
  private homeNetworksField(): HTMLElement {
    const field = el("div", "field");
    field.append(el("label", undefined, t("commandManager.homeNetworks.label")));
    const list = el("div", "home-nets");
    const nets = this.draft.homeNetworks ?? [];
    for (const net of nets) {
      const chip = el("span", "home-net", net.name);
      chip.title = t("commandManager.homeNetworks.gateway", { mac: net.gatewayMac });
      const remove = el("button", "home-net-x", "×");
      remove.type = "button";
      remove.title = t("commandManager.homeNetworks.remove");
      remove.addEventListener("click", () => {
        this.draft.homeNetworks = nets.filter((n) => n.gatewayMac !== net.gatewayMac);
        this.renderForm();
      });
      chip.append(remove);
      list.append(chip);
    }
    const add = el("button", "btn ghost", t("commandManager.homeNetworks.add"));
    add.type = "button";
    add.addEventListener("click", async () => {
      const fp = await invoke<{ gateway: string; gatewayMac: string } | null>(
        "network_fingerprint",
      );
      if (!fp) return showToast(t("commandManager.homeNetworks.unknownNetwork"));
      if (nets.some((n) => n.gatewayMac === fp.gatewayMac))
        return showToast(t("commandManager.homeNetworks.alreadyAdded"));
      this.draft.homeNetworks = [
        ...nets,
        {
          gatewayMac: fp.gatewayMac,
          name: t("commandManager.homeNetworks.homeName", { gateway: fp.gateway }),
        },
      ];
      this.renderForm();
    });
    list.append(add);
    field.append(list, el("div", "field-hint", t("commandManager.homeNetworks.hint")));
    return field;
  }

  private transportField(): HTMLElement {
    const field = el("div", "field");
    const label = el("label", undefined, t("commandManager.transport.label"));
    label.htmlFor = "mgmt-transport";
    const select = el("select", "input");
    select.id = "mgmt-transport";
    for (const [value, text] of [
      ["auto", t("commandManager.transport.auto")],
      ["ssh", t("commandManager.transport.ssh")],
      ["mosh", t("commandManager.transport.mosh")],
    ] as [Transport, string][]) {
      const option = el("option", undefined, text);
      option.value = value;
      option.selected = this.draft.transport === value;
      select.append(option);
    }
    select.addEventListener("change", () => {
      this.draft.transport = select.value as Transport;
    });
    field.append(label, select);
    return field;
  }

  private async save() {
    const normalized = normalizeCommand(this.draft);
    this.errors = validateCommand(normalized);
    if (Object.keys(this.errors).length > 0) {
      this.renderForm();
      return;
    }
    if (!normalized.id) {
      normalized.id = crypto.randomUUID();
      this.commands.push(normalized);
    } else {
      this.commands = this.commands.map((c) => (c.id === normalized.id ? normalized : c));
    }
    try {
      await this.persist();
    } catch (err) {
      showToast(t("commandManager.saveFailed", { error: String(err) }));
      await this.load();
      return;
    }
    this.edit(normalized);
    showToast(t("commandManager.saved", { name: normalized.name || normalized.command }), 2500);
  }

  private async remove() {
    if (!this.deleteArmed) {
      this.deleteArmed = true;
      this.renderForm();
      setTimeout(() => {
        if (this.deleteArmed) {
          this.deleteArmed = false;
          this.renderForm();
        }
      }, 3000);
      return;
    }
    const removed = this.draft;
    this.commands = this.commands.filter((c) => c.id !== removed.id);
    await this.persist();
    this.edit(this.first());
    showToast(t("commandManager.deleted", { name: removed.name || removed.command }), 2500);
  }
}
