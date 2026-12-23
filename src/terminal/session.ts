import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { installImeHandler } from "./ime";
import { installInputEventLog } from "./devlog";
import { HOOK_OSC, parseHookEvent, type HookEvent } from "./hook-events";
import { BlockTracker } from "./blocks";
import { joinWrapped, type Row } from "./wrapped";
import { copyText } from "../ui/clipboard";
import { current as textSettings, fontSizePx, lineHeightFor } from "../ui/text-settings";
import { current as themeSettings } from "../ui/theme-settings";
import { terminalThemeFor } from "./themes";

interface PtyExit {
  id: number;
  code: number | null;
}

/** Read once at session creation; live changes go through setTextSize(). */
const FONT_SIZE = () => fontSizePx(textSettings.fontLevel);
const LINE_HEIGHT = () => lineHeightFor(textSettings.lineLevel);

/**
 * Where copied text will be cleaned of secrets (T17, on hold). Kept as the one
 * path every copy goes through so masking only has to be added here.
 */
function scrub(text: string): string {
  return text;
}

// xterm measures the cell size once at open(), so the primary font must be ready
// before that. Hangul glyphs come from unicode-range chunks that load lazily.
async function loadTerminalFonts(fontFamily: string, fontSize: number) {
  await Promise.all([
    document.fonts.load(`${fontSize}px ${fontFamily}`, "W"),
    document.fonts.load(`bold ${fontSize}px ${fontFamily}`, "W"),
    document.fonts.load(`${fontSize}px ${fontFamily}`, "한글"),
  ]);
}

export interface TerminalSession {
  term: Terminal;
  context(): SessionContext;
  /** True between a command starting and the next prompt. */
  isRunning(): boolean;
  /**
   * Runs `command` as if typed. At an idle prompt the line is cleared first;
   * while a program is running the text is only typed, never executed blind.
   */
  run(command: string): void;
  /** Starts the process again in the same terminal, e.g. after a dropped connection. */
  restart(): Promise<void>;
  /** The bottom `lines` rows of the live screen as plain text (no colors). */
  screenText(lines: number): string;
  /** The bottom `lines` rows including scrollback, as plain text with wrapped
   * rows joined again (for sending context out). */
  contextText(lines: number): string;
  /** Copies the selection; false (and nothing copied) when there is none. */
  copySelection(): Promise<boolean>;
  /** Pastes as the terminal would, honoring bracketed paste mode. */
  paste(text: string): void;
  /** Writes raw input to the process, as if typed. */
  send(data: string): void;
  /**
   * A hook event that came another way than the terminal stream (the Mosh
   * side channel). Ignored once real OSC events show up, so nothing counts twice.
   */
  hookEvent(data: string): void;
  /** Applies a new font size (px) and line-height (multiplier) live. */
  setTextSize(fontSize: number, lineHeight: number): void;
  /** Applies a new color profile's ANSI palette live. */
  setTheme(themeId: string): void;
  /** Prints a dim status line into the terminal (not sent to the process). */
  notice(text: string): void;
  focus(): void;
  dispose(): void;
}

export interface SessionContext {
  /** Key used for this session in stats.json: "local" for local shells. */
  host: string;
  cwd: string;
  /** Git branch of cwd, "" outside a repository. */
  branch: string;
}

export interface SessionHandlers {
  onExit(code: number | null): void;
  /** Keys typed while no process is running (after an exit the tab kept open). */
  onInputWhileStopped?(data: string): void;
  onContext?(context: SessionContext): void;
  onHookEvent?(event: HookEvent): void;
  /**
   * Clipboard text the user pasted, before it reaches the terminal; the handler
   * decides whether to `paste()` it. Without a handler it is pasted as is.
   */
  onPaste?(text: string): void;
  /** The clipboard held an image and no text (e.g. a screenshot). */
  onPasteImage?(): void;
  /** Output was drawn; fires per write, so debounce before doing real work. */
  onScreenChange?(): void;
}

export interface SessionOptions {
  /** Starts the process behind the terminal; defaults to a local login shell. */
  spawn?(cols: number, rows: number, output: Channel<ArrayBuffer>): Promise<number>;
  /** An SSH session: every hook event comes from the remote host. */
  remote?: boolean;
}

export async function openTerminalSession(
  container: HTMLElement,
  handlers: SessionHandlers,
  options: SessionOptions = {},
): Promise<TerminalSession> {
  const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim();
  const fontSize = FONT_SIZE();
  await loadTerminalFonts(fontFamily, fontSize);

  const term = new Terminal({
    fontFamily,
    fontSize,
    lineHeight: LINE_HEIGHT(),
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: true,
    theme: terminalThemeFor(themeSettings.theme),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.open(container);

  const context: SessionContext = { host: options.remote ? "" : "local", cwd: "", branch: "" };
  // A local tab's first event comes from this machine; later events from another
  // host mean the user ssh'd somewhere that has Burrow's hooks.
  let thisMachine: string | undefined;
  let running = false;
  let write: (data: string) => void = () => {};
  const blocks = new BlockTracker(term, {
    rerun: (cmd) => session.run(cmd),
  });
  // Consumed before rendering, so hook events never show up on screen.
  /** Set once a real OSC event arrives; side-channel copies are then redundant. */
  let oscSeen = false;
  const handleHookData = (data: string) => {
    const event = parseHookEvent(data);
    if (import.meta.env.DEV) {
      invoke("dev_log", {
        line: `hook ${event ? JSON.stringify(event) : `unparsed ${data.slice(0, 40)}`}`,
      });
    }
    if (!event) return true;
    if (event.type === "guardrail") {
      handlers.onHookEvent?.(event);
      return true;
    }
    const branch = event.type === "prompt" ? event.branch : context.branch;
    if (!options.remote) thisMachine ??= event.host;
    const host = options.remote || event.host !== thisMachine ? event.host : "local";
    if (event.cwd !== context.cwd || branch !== context.branch || host !== context.host) {
      context.cwd = event.cwd;
      context.branch = branch;
      context.host = host;
      handlers.onContext?.({ ...context });
    }
    if (event.type === "exec") {
      running = true;
      blocks.onExec(event.cmd, context.host, event.cwd);
      invoke("stats_record", { host: context.host, cwd: event.cwd, cmd: event.cmd });
    } else {
      running = false;
      blocks.onPrompt(event.exit);
    }
    handlers.onHookEvent?.(event);
    return true;
  };
  const hookOsc = term.parser.registerOscHandler(HOOK_OSC, (data) => {
    oscSeen = true;
    return handleHookData(data);
  });
  // OSC 52: a program (tmux with mouse on, vim, …) asks the terminal to set
  // the clipboard. Without this, selecting text inside tmux copied nowhere —
  // tmux owns that selection, xterm never sees it. "?" (a read request) is
  // ignored on purpose: no program may read the user's clipboard.
  // Claude Code in tmux sends the same copy three ways at once (tmux's own
  // buffer, a raw OSC 52 and a passthrough-wrapped one), so repeats of the same
  // text within a moment are one copy.
  let lastOsc52 = { payload: "", at: 0 };
  const clipboardOsc = term.parser.registerOscHandler(52, (data) => {
    const payload = data.slice(data.indexOf(";") + 1);
    if (!payload || payload === "?") return true;
    const now = Date.now();
    if (payload === lastOsc52.payload && now - lastOsc52.at < 800) return true;
    lastOsc52 = { payload, at: now };
    try {
      // base64 → bytes → UTF-8 (atob alone yields Latin-1 characters).
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      void copyText(scrub(new TextDecoder("utf-8").decode(bytes)));
    } catch {
      // Malformed base64: nothing sensible to copy.
    }
    return true;
  });
  const ime = installImeHandler(term, container);

  // Option-drag selects a column. When an app has the mouse (vim, htop, tmux
  // with mouse on), Option instead forces a normal selection past it — xterm
  // can do only one of the two, so pick per click, before xterm sees it.
  const onMouseDown = (e: MouseEvent) => {
    term.options.macOptionClickForcesSelection =
      e.altKey && term.modes.mouseTrackingMode !== "none";
  };
  container.addEventListener("mousedown", onMouseDown, true);
  // The native paste (Edit › Paste, ⌘V) lands on xterm's textarea; take it first.
  const onPasteEvent = (e: ClipboardEvent) => {
    const data = e.clipboardData;
    const text = data?.getData("text/plain");
    e.preventDefault();
    e.stopImmediatePropagation();
    // A screenshot comes with no text. (A file copied in Finder has both an
    // icon image and its name as text; that stays a text paste.)
    const image = !!data && [...data.items].some((i) => i.type.startsWith("image/"));
    if (!text && image && handlers.onPasteImage) return handlers.onPasteImage();
    if (!text) return;
    if (handlers.onPaste) handlers.onPaste(text);
    else term.paste(text);
  };
  container.addEventListener("paste", onPasteEvent, true);
  const removeDevLog = import.meta.env.DEV ? installInputEventLog(term) : () => {};

  // A newly loaded glyph chunk would otherwise keep its fallback-font rendering
  // cached in the WebGL texture atlas.
  const onFontsLoaded = () => term.clearTextureAtlas();
  document.fonts.addEventListener("loadingdone", onFontsLoaded);

  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {
    // WebGL unavailable: xterm falls back to its DOM renderer.
  }

  // A freshly created tab's container can still be mid-layout the instant
  // it's unhidden (tab-bar reflow, a CSS transition, window not yet settled
  // at launch) — fitting once right after open() can measure a narrower
  // width than the real one, and that's what gets sent to the remote tmux
  // client and baked into whatever it draws there (a box-drawing prompt
  // wraps its border onto extra lines). A fixed number of frames guesses at
  // how long that takes; instead, wait until the container's own measured
  // size stops changing between frames (capped, so a container that's
  // legitimately always mid-animation can't hang this forever).
  let last = { w: -1, h: -1 };
  for (let i = 0; i < 15; i++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const rect = container.getBoundingClientRect();
    if (rect.width === last.w && rect.height === last.h) break;
    last = { w: rect.width, h: rect.height };
  }
  fit.fit();

  const spawnProcess = () => {
    const output = new Channel<ArrayBuffer>();
    output.onmessage = (chunk) => term.write(new Uint8Array(chunk));
    return options.spawn
      ? options.spawn(term.cols, term.rows, output)
      : invoke<number>("pty_spawn", { cols: term.cols, rows: term.rows, onOutput: output });
  };
  let id = await spawnProcess();
  let alive = true;
  let disposed = false;

  const unlistenExit = await listen<PtyExit>("pty-exit", (event) => {
    if (event.payload.id !== id || !alive) return;
    alive = false;
    running = false;
    handlers.onExit(event.payload.code);
  });

  const dataSub = term.onData((data) => {
    if (alive) invoke("pty_write", { id, data });
    else handlers.onInputWhileStopped?.(data);
  });
  const writeSub = term.onWriteParsed(() => handlers.onScreenChange?.());
  const resizeSub = term.onResize(({ cols, rows }) => {
    if (alive) invoke("pty_resize", { id, cols, rows });
  });

  let fitFrame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(() => fit.fit());
  });
  observer.observe(container);

  term.focus();

  write = (data: string) => {
    if (alive) invoke("pty_write", { id, data });
  };

  const session: TerminalSession = {
    term,
    context: () => ({ ...context }),
    isRunning: () => running,
    run(command) {
      ime.reset();
      if (running) {
        write(command);
      } else {
        // Ctrl-U clears whatever is half-typed so the command runs on its own.
        write(`\x15${command}\r`);
      }
      term.scrollToBottom();
    },
    async restart() {
      if (disposed) return;
      if (alive) {
        alive = false;
        await invoke("pty_kill", { id }).catch(() => {});
      }
      running = false;
      ime.reset();
      id = await spawnProcess();
      // The tab closed while this was starting: don't leave the process behind.
      if (disposed) return void invoke("pty_kill", { id }).catch(() => {});
      alive = true;
    },
    screenText(lines) {
      const buffer = term.buffer.active;
      const rows: string[] = [];
      // baseY is the top of the live screen, wherever the user has scrolled to.
      for (let y = buffer.baseY; y < buffer.baseY + term.rows; y++) {
        rows.push(buffer.getLine(y)?.translateToString(true) ?? "");
      }
      while (rows.length && !rows[rows.length - 1].trim()) rows.pop();
      return rows.slice(-lines).join("\n");
    },
    contextText(lines) {
      const buffer = term.buffer.active;
      const last = buffer.baseY + term.rows - 1;
      let first = Math.max(0, last - lines + 1);
      // Don't start in the middle of a wrapped line: its head may be what
      // shows that the rest is a secret.
      while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
      const rows: Row[] = [];
      for (let y = first; y <= last; y++) {
        const line = buffer.getLine(y);
        rows.push({
          text: line?.translateToString(false) ?? "",
          wrapped: line?.isWrapped ?? false,
          full: !!line
            ?.getCell(term.cols - 1)
            ?.getChars()
            .trim(),
        });
      }
      return joinWrapped(rows);
    },
    send: (data) => write(data),
    setTextSize(fontSize, lineHeight) {
      term.options.fontSize = fontSize;
      term.options.lineHeight = lineHeight;
      // A changed cell size leaves the old glyphs cached at the wrong size.
      term.clearTextureAtlas();
      fit.fit();
    },
    setTheme(themeId) {
      term.options.theme = terminalThemeFor(themeId);
    },
    hookEvent(data) {
      if (!oscSeen) handleHookData(data);
    },
    async copySelection() {
      if (!term.hasSelection()) return false;
      await copyText(scrub(term.getSelection()));
      return true;
    },
    paste(text) {
      ime.reset();
      term.paste(text);
      term.scrollToBottom();
    },
    notice(text) {
      // Start on a fresh line; the remote side may have left the cursor anywhere.
      term.write(`\x1b[0m\r\n\x1b[2m${text}\x1b[0m\r\n`);
    },
    focus: () => term.focus(),
    dispose() {
      disposed = true;
      observer.disconnect();
      container.removeEventListener("mousedown", onMouseDown, true);
      container.removeEventListener("paste", onPasteEvent, true);
      hookOsc.dispose();
      clipboardOsc.dispose();
      blocks.dispose();
      ime.dispose();
      removeDevLog();
      document.fonts.removeEventListener("loadingdone", onFontsLoaded);
      dataSub.dispose();
      writeSub.dispose();
      resizeSub.dispose();
      unlistenExit();
      if (alive) invoke("pty_kill", { id });
      term.dispose();
    },
  };
  return session;
}
