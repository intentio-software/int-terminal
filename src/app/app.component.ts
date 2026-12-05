import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  QueryList,
  ViewChildren,
  inject,
  signal
} from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";

import { AboutDialogComponent } from "./components/about-dialog.component";
import {
  ShortcutGroup,
  ShortcutsDialogComponent
} from "./components/shortcuts-dialog.component";
import { HostPickerComponent } from "./components/host-picker.component";
import { ConfirmCloseComponent, Running } from "./components/confirm-close.component";
import { TerminalPaneComponent } from "./components/terminal-pane.component";
import { ShellService } from "./services/shell.service";
import { UpdaterService } from "./services/updater.service";
import { CURSOR_STYLES, SavedSession, SshHost, TAB_COLOURS, TAB_EMOJI, Tab, TerminalSettings } from "./models/tab";
import { quotePaths } from "./models/shell-quote";
import { imageExtension, imageOnPaste, toBase64 } from "./models/clipboard";
import { Extent, indexAt, move } from "./models/reorder";
import { Activity, TabActivity } from "./models/tab";

/** A question about closing something, and what is at stake. */
interface Confirm {
  title: string;
  lead: string;
  action: string;
  running: Running[];
}

/** Size steps, so zoom lands on values that render crisply. */
const SIZES = [10, 11, 12, 13, 14, 16, 18, 20, 24];

@Component({
  selector: "app-root",
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    AboutDialogComponent,
    ShortcutsDialogComponent,
    HostPickerComponent,
    ConfirmCloseComponent,
    TerminalPaneComponent
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./app.component.html",
  styleUrl: "./app.component.css"
})
export class AppComponent implements OnInit {
  private readonly shell = inject(ShellService);
  readonly updater = inject(UpdaterService);

  @ViewChildren(TerminalPaneComponent) panes!: QueryList<TerminalPaneComponent>;

  readonly tabs = signal<Tab[]>([]);
  readonly active = signal<string>("");
  /** The tab whose settings popover is open. */
  readonly editing = signal<string>("");
  readonly renaming = signal<string>("");
  renameDraft = "";

  readonly colours = TAB_COLOURS;
  readonly emoji = TAB_EMOJI;
  readonly cursorStyles = CURSOR_STYLES;

  /** Preferences, and whether their panel is showing. */
  readonly settings = signal<TerminalSettings | null>(null);
  readonly settingsOpen = signal(false);
  readonly shells = signal<string[]>([]);
  readonly hosts = signal<SshHost[]>([]);
  readonly pickerOpen = signal(false);
  readonly aboutOpen = signal(false);
  readonly shortcutsOpen = signal(false);
  /** Where tmux is, or null when it is not installed. */
  readonly tmux = signal<string | null>(null);

  /**
   * A question waiting to be answered, and what to do if the answer is yes.
   *
   * One of these rather than a native dialog: a native one is a separate
   * window the operating system puts wherever it likes, and the thing being
   * asked about is a tab in this one.
   */
  readonly confirming = signal<Confirm | null>(null);
  private confirmed: (() => void) | null = null;
  /** Set once the window is genuinely going, so the guard stands aside. */
  private leaving = false;

  /**
   * What the keyboard does.
   *
   * Everything here is in-app: a terminal has no menu bar of its own to list
   * these in, so without this dialog the only way to find them is to have
   * been told.
   */
  readonly shortcutGroups: ShortcutGroup[] = [
    {
      title: "Tabs",
      shortcuts: [
        { keys: "⌘T", does: "New tab, in the same folder as this one" },
        { keys: "⌘W", does: "Close the current tab" },
        { keys: "⌘1 – ⌘9", does: "Jump to a tab. ⌘9 is always the last" },
        { keys: "⌘⇧[ ⌘⇧]", does: "Previous or next tab, wrapping round" },
        { keys: "Drag a tab", does: "Reorder it" },
        { keys: "Double click", does: "Rename a tab" }
      ]
    },
    {
      title: "This tab",
      shortcuts: [
        { keys: "⌘+ ⌘−", does: "Text size, for this tab alone" },
        { keys: "⌘K", does: "Connect to a host from your ssh config" },
        { keys: "⌘⇧R", does: "Draw it again, if the screen has got confused" },
        { keys: "Drop a file", does: "Type its path at the prompt" },
        { keys: "⌘V", does: "An image on the clipboard is saved and its path typed" }
      ]
    },
    {
      title: "Panels",
      shortcuts: [
        { keys: "Escape", does: "Close whatever is open" },
        { keys: "Click away", does: "The same" }
      ]
    }
  ];
  /** Whether there are tabs past the left or right edge of the strip. */
  /** What each tab is doing, keyed by tab id. */
  readonly activity = signal<Record<string, TabActivity>>({});

  /** The tab being dragged, and how far it has moved. */
  readonly dragging = signal<string>("");
  private dragFrom = 0;
  private dragStartX = 0;
  private dragStartY = 0;
  private moved = false;

  async ngOnInit(): Promise<void> {
    try {
      this.settings.set(await this.shell.settings());
      this.shells.set(await this.shell.shells());
      this.hosts.set(await this.shell.sshHosts());
      this.tmux.set(await this.shell.tmuxPath());
    } catch {
      // Outside Tauri there are no preferences to read, and the app should
      // still come up.
    }
    // A few seconds in, so opening the app is not held up by the network and
    // the first thing you see is a prompt.
    setTimeout(() => void this.updater.checkQuietly(), 4000);

    const saved = await this.restore();
    if (!saved) {
      await this.newTab();
    }
    window.addEventListener("keydown", (event) => this.onKey(event));
    void this.acceptDroppedFiles();
    this.acceptPastedImages();
    void this.guardTheWindow();
    queueMicrotask(() => this.watchStrip());

    // A machine that has been asleep comes back with a pane that has not been
    // drawn for hours and, usually, a GPU context that was taken away while
    // it slept. Neither of those announces itself. The window becoming active
    // again is the only cue there is.
    window.addEventListener("focus", () => this.resyncActive());
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        this.resyncActive();
      }
    });

    // Asked for rather than pushed. A tab changes state when a process starts
    // or stops, which the app cannot be told about without watching every
    // process on the machine - so it looks, often enough to be useful and
    // rarely enough to cost nothing. Two seconds is below the ten a tab must
    // be quiet before it counts as waiting, so no change is ever missed.
    setInterval(() => void this.refreshActivity(), 2000);
    void this.refreshActivity();

    // Dismiss on a click anywhere else.
    //
    // On the document rather than the strip, because most of the window is
    // the terminal, and a panel you can only close by finding the small
    // button that opened it is a panel in the way. Capture phase so it still
    // fires when the click lands inside xterm, which stops propagation of its
    // own.
    document.addEventListener("pointerdown", (event) => this.dismissPopovers(event), true);
    // Tabs and their directories are saved as the window closes, so a crash
    // costs at most the current layout rather than the whole session.
    window.addEventListener("beforeunload", () => void this.persist());
    // And periodically, because "as the window closes" is not a promise an
    // operating system always keeps.
    setInterval(() => void this.persist(), 20_000);
  }

  private async restore(): Promise<boolean> {
    let saved: SavedSession;
    try {
      saved = await this.shell.savedSession();
    } catch {
      return false;
    }
    if (!saved?.tabs?.length) {
      return false;
    }
    this.tabs.set(saved.tabs.map((tab) => ({ ...tab, fontSize: tab.fontSize || 13 })));
    this.active.set(
      saved.tabs.some((tab) => tab.id === saved.active) ? saved.active : saved.tabs[0].id
    );
    return true;
  }

  private async persist(): Promise<void> {
    // Ask each shell where it actually is now rather than trusting what it was
    // opened with: the whole point of restoring a tab is landing back in the
    // directory you were working in, not the one you started in an hour ago.
    const tabs = await Promise.all(
      this.tabs().map(async (tab) => ({ ...tab, cwd: (await this.shell.cwd(tab.id)) ?? tab.cwd }))
    );
    this.tabs.set(tabs);
    await this.shell.saveSession(tabs, this.active());
  }

  async newTab(cwd = ""): Promise<void> {
    const id = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const source = this.tabs().find((tab) => tab.id === this.active());
    this.tabs.update((tabs) => [
      ...tabs,
      {
        id,
        name: "",
        // A new tab opens where the current one is, which is what you want
        // nine times in ten: another shell in the project you are already in.
        cwd: cwd || source?.cwd || "",
        colour: "",
        emoji: "",
        fontSize: source?.fontSize ?? 13
      }
    ]);
    this.active.set(id);
    // A new tab goes on the end, which is off-screen once the strip is full.
  }

  /**
   * Watch the strip so the panels below it know how tall it turned out to be.
   *
   * The strip wraps rather than shrinking: a tab narrow enough to fit twelve
   * of them is a tab whose name you cannot read, and twelve tabs you cannot
   * tell apart are worse than two rows of tabs you can. It never scrolls, so
   * its height is simply however many rows it needed.
   */
  private watchStrip(): void {
    const strip = document.querySelector<HTMLElement>(".strip");
    if (!strip) {
      return;
    }
    this.measureStrip(strip);
    const observer = new ResizeObserver(() => this.measureStrip(strip));
    observer.observe(strip);
    // Children changing is what happens when a tab is opened or closed.
    new MutationObserver(() => this.measureStrip(strip)).observe(strip, { childList: true });
  }

  private measureStrip(strip: HTMLElement | null): void {
    // The panels that hang below the bar need to know how tall it turned out
    // to be, which with wrapping is a different answer on every row.
    const bar = strip?.closest<HTMLElement>(".tabbar");
    if (bar) {
      bar.ownerDocument.documentElement.style.setProperty(
        "--tabbar-height",
        `${Math.round(bar.getBoundingClientRect().height)}px`
      );
    }
  }


  select(id: string): void {
    this.active.set(id);
    // A pane that was hidden measured as zero, so it has to re-measure before
    // it is usable.
    queueMicrotask(() => {
      const pane = this.panes?.find((p) => p.tab.id === id);
      pane?.refit();
      pane?.focus();
    });
  }

  /**
   * Close a tab, asking first when that would end something.
   *
   * Only when there is something to end. A terminal that asks whether you
   * meant it every time you close a shell at a prompt teaches you to dismiss
   * the question without reading it, which is the same as never asking - so
   * the question is tied to the kernel saying a program owns the tab's input,
   * not to a tab being closed.
   */
  async closeTab(id: string, event?: Event): Promise<void> {
    event?.stopPropagation();
    const command = await this.shell.foregroundCommand(id);
    if (command) {
      const tab = this.tabs().find((one) => one.id === id);
      this.ask(
        {
          title: `${command} is still running`,
          lead: "Closing this tab ends it. Whatever it has not finished or written down goes with it.",
          action: "Close the tab",
          running: [{ command, caption: tab ? this.caption(tab) : "this tab" }]
        },
        () => void this.endTab(id)
      );
      return;
    }
    await this.endTab(id);
  }

  private async endTab(id: string): Promise<void> {
    await this.shell.close(id);
    const remaining = this.tabs().filter((tab) => tab.id !== id);
    this.tabs.set(remaining);
    if (!remaining.length) {
      await this.newTab();
      return;
    }
    if (this.active() === id) {
      this.select(remaining[remaining.length - 1].id);
    }
    void this.persist();
  }

  /** Put a question in front of somebody, and remember the answer's job. */
  private ask(question: Confirm, then: () => void): void {
    this.confirmed = then;
    this.confirming.set(question);
  }

  answerConfirm(yes: boolean): void {
    const then = this.confirmed;
    this.confirmed = null;
    this.confirming.set(null);
    if (yes) {
      then?.();
    }
  }

  /** Every tab with a program on it, for the question asked when quitting. */
  private async runningTabs(): Promise<Running[]> {
    const found = await Promise.all(
      this.tabs().map(async (tab) => {
        const command = await this.shell.foregroundCommand(tab.id);
        return command ? { command, caption: this.caption(tab) } : null;
      })
    );
    return found.filter((one): one is Running => one !== null);
  }

  /**
   * Quitting with work in progress asks the same question the tabs do.
   *
   * Closing the window ends every shell at once, which is the expensive
   * version of the mistake a single tab can make. The close is held off
   * rather than allowed and undone: there is no undoing it.
   *
   * It also means the layout is written out before the window goes, rather
   * than in a beforeunload handler racing a process that is already ending.
   */
  private async guardTheWindow(): Promise<void> {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const window = getCurrentWindow();
      await window.onCloseRequested(async (event) => {
        if (this.leaving) {
          return;
        }
        // Before anything is awaited. By the time an answer comes back the
        // window has already gone, and a prevented close cannot be unprevented.
        event.preventDefault();
        const running = await this.runningTabs();
        if (!running.length) {
          await this.leave();
          return;
        }
        const what = running.length === 1 ? "A tab is" : `${running.length} tabs are`;
        this.ask(
          {
            title: `${what} still running something`,
            lead: "Quitting ends every shell. Whatever these have not finished goes with them.",
            action: "Quit anyway",
            running
          },
          () => void this.leave()
        );
      });
    } catch {
      // Outside Tauri there is no window to guard.
    }
  }

  private async leave(): Promise<void> {
    this.leaving = true;
    try {
      await this.persist();
    } catch {
      // A layout that could not be written is not a reason to refuse to quit.
    }
    // close(), not destroy(): this goes back through the same request, and
    // the flag above lets it past. Everything else that wants to know the
    // window is going - the one that remembers where it was - gets to hear
    // about it the ordinary way.
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  }

  /**
   * Pasting an image types the path it was saved to.
   *
   * A terminal carries bytes and has no idea what a picture is, so this is
   * what pasting one into a shell can mean - and it is exactly what a program
   * running in the tab wants: an agent reads an image by being given
   * somewhere to find it, the same as it does for a file dropped on the
   * window.
   *
   * On the document in the capture phase, because the focused thing is
   * xterm's own textarea and it would otherwise have handled the paste first.
   * Only images, and only when the clipboard holds no text: a copy from a
   * page leaves both, and somebody pasting into a shell means the text.
   */
  private acceptPastedImages(): void {
    document.addEventListener("paste", (event) => void this.onPaste(event), true);
  }

  private async onPaste(event: ClipboardEvent): Promise<void> {
    // The app's own fields keep their paste. xterm's hidden textarea is the
    // one this is for, and it is the only one that wants a path typed into a
    // shell rather than text put in a box.
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea") && !target.closest(".xterm")) {
      return;
    }
    const image = imageOnPaste(event.clipboardData);
    if (!image) {
      return;
    }
    event.preventDefault();
    const id = this.active();
    try {
      const bytes = new Uint8Array(await image.arrayBuffer());
      const path = await this.shell.saveClipboardImage(
        toBase64(bytes),
        imageExtension(image.type)
      );
      // Typed, not run, exactly as a dropped file is: pasting a picture is a
      // statement about what you are about to do.
      await this.shell.write(id, `${quotePaths([path])} `);
    } catch {
      // Nothing useful to say at a prompt, and a shell is not the place to
      // say it. The paste simply does nothing, as it did before.
    }
    this.panes?.find((pane) => pane.tab.id === id)?.focus();
  }

  /** Repaint the pane in front, after a sleep or on demand. */
  private resyncActive(): void {
    this.panes?.find((pane) => pane.tab.id === this.active())?.resync();
  }

  /** The shell ended by itself, so the tab goes with it. */
  onExited(id: string): void {
    // Straight to the close, with no question: whatever was running in this
    // tab is what ended, and asking whether to end it is a question about
    // something that has already happened.
    void this.endTab(id);
  }

  /**
   * Dropping a file types its path at the prompt.
   *
   * What every terminal has always done, and what a tool running inside one
   * relies on: dragging an image into a Claude Code session is how the image
   * gets there, and without this the drop simply vanished.
   *
   * The paths come from Tauri rather than the browser. A webview drop gives a
   * File object with no path at all - by design, and no use to a shell, which
   * needs somewhere on disk to look.
   *
   * Typed, not run. The path lands at the cursor with a trailing space and
   * waits, exactly as it would in Terminal: dropping something is a statement
   * about what you are about to do, not an instruction to do it.
   */
  private async acceptDroppedFiles(): Promise<void> {
    try {
      const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      await getCurrentWebviewWindow().onDragDropEvent(async (event) => {
        if (event.payload.type !== "drop") {
          return;
        }
        const paths = event.payload.paths ?? [];
        if (!paths.length) {
          return;
        }
        const id = this.active();
        await this.shell.write(id, `${quotePaths(paths)} `);
        this.panes?.find((pane) => pane.tab.id === id)?.focus();
      });
    } catch {
      // Outside Tauri there is nothing to drop onto.
    }
  }

  /** Close any open panel unless the click was inside one. */
  private dismissPopovers(event: Event): void {
    if (!this.editing() && !this.settingsOpen() && !this.renaming()) {
      return;
    }
    const target = event.target as HTMLElement | null;
    // The button that opened it counts as inside, or the click that closes it
    // would be followed by the toggle reopening it. So does the rename field:
    // clicking into the box you are typing in is not a click away from it,
    // and treating it as one closed the field the moment it was reached.
    if (target?.closest(".settings, .cog, .preferences-button, .rename")) {
      return;
    }
    this.editing.set("");
    this.settingsOpen.set(false);
    if (this.renaming()) {
      this.commitRename(this.renaming());
    }
  }

  /** Split into a heading and a line under it, as the suite's toast does. */
  noticeSummary(notice: { state: string; version: string }): string {
    switch (notice.state) {
      case "found":
        return `Update available — v${notice.version}`;
      case "downloading":
        return "Downloading…";
      case "ready":
        return "Installed";
      case "failed":
        return "Update failed";
      default:
        return "Up to date";
    }
  }

  noticeDetail(notice: { state: string; message: string }): string {
    return notice.state === "found"
      ? 'Click "Update Now" to download and restart.'
      : notice.message;
  }

  // ------------------------------------------------------------------ ssh

  /**
   * Open a machine in a new tab.
   *
   * The command is typed into a shell rather than run in place of one, so
   * disconnecting leaves you at a prompt instead of closing the tab. A
   * connection that drops at the wrong moment should not also take away the
   * scrollback showing why.
   */
  async connect(host: SshHost): Promise<void> {
    this.pickerOpen.set(false);
    await this.newTab();
    const id = this.active();
    this.update(id, (tab) => ({
      ...tab,
      name: host.alias,
      // Production is marked, not blocked. Knowing which window is the live
      // one is the thing that prevents the mistake.
      colour: host.looksLive ? "#c0483c" : tab.colour,
      emoji: host.looksLive ? "🔥" : tab.emoji
    }));

    // Wait for the shell to exist before typing at it.
    await new Promise((resolve) => setTimeout(resolve, 260));
    await this.shell.write(id, `ssh ${host.alias}\n`);
    void this.persist();
  }

  // ----------------------------------------------------------- preferences

  togglePreferences(event: Event): void {
    event.stopPropagation();
    this.settingsOpen.set(!this.settingsOpen());
    this.editing.set("");
  }

  /**
   * Change a preference and apply it at once.
   *
   * The cursor is the thing you are looking at while you change it, so a
   * setting that took effect in the next tab would be hard to judge.
   */
  async changeSettings(change: Partial<TerminalSettings>): Promise<void> {
    const next = { ...(this.settings() as TerminalSettings), ...change };
    this.settings.set(next);
    await this.shell.saveSettings(next);
  }

  private async refreshActivity(): Promise<void> {
    try {
      const all = await this.shell.activity();
      const byId: Record<string, TabActivity> = {};
      for (const one of all) {
        byId[one.id] = one;
      }
      this.activity.set(byId);
    } catch {
      // Nothing to report is better than a wrong report.
    }
  }

  /** What a tab is doing, for its dot. */
  activityOf(tab: Tab): Activity {
    // The tab you are looking at needs no dot: you can see what it is doing.
    if (tab.id === this.active()) {
      return "idle";
    }
    return this.activity()[tab.id]?.activity ?? "idle";
  }

  activityTitle(tab: Tab): string {
    const state = this.activity()[tab.id];
    if (!state || tab.id === this.active()) {
      return tab.cwd;
    }
    if (state.activity === "waiting") {
      const minutes = Math.floor(state.quietFor / 60);
      const quiet = minutes ? `${minutes}m` : `${state.quietFor}s`;
      return `Waiting - nothing for ${quiet}`;
    }
    return state.activity === "working" ? "Working" : tab.cwd;
  }

  // ------------------------------------------------------------ reordering

  /**
   * Drag a tab along the strip.
   *
   * Pointer events rather than HTML5 drag-and-drop: the strip is also the
   * window's drag region, and a native drag inside it would have the operating
   * system trying to move the window at the same time. Pointer capture keeps
   * every move coming here until the button is released, even when the cursor
   * leaves the strip.
   *
   * Order changes as you pass each neighbour rather than on drop, so the strip
   * shows what will happen instead of asking you to imagine it.
   */
  onTabPointerDown(tab: Tab, event: PointerEvent): void {
    // Only the primary button, and never from the buttons on the tab.
    if (event.button !== 0 || (event.target as HTMLElement).closest("button, input")) {
      return;
    }
    // Stop the browser treating this as the start of a text selection, which
    // is what left captions highlighted after every tab switch. Not while
    // renaming: preventing the default there stops the caret being placed.
    if (!(event.target as HTMLElement).closest(".rename")) {
      event.preventDefault();
    }
    this.dragFrom = this.tabs().findIndex((t) => t.id === tab.id);
    this.dragStartX = event.clientX;
    this.dragStartY = event.clientY;
    this.moved = false;
    this.dragging.set(tab.id);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  onTabPointerMove(event: PointerEvent): void {
    const id = this.dragging();
    if (!id) {
      return;
    }
    // A few pixels of slop, so a click with a shaky hand is still a click.
    // Either direction counts: with the strip wrapped, dragging a tab to the
    // row below is a drag that barely moves sideways at all.
    if (
      !this.moved &&
      Math.abs(event.clientX - this.dragStartX) < 5 &&
      Math.abs(event.clientY - this.dragStartY) < 5
    ) {
      return;
    }
    this.moved = true;

    const strip = (event.currentTarget as HTMLElement).parentElement;
    if (!strip) {
      return;
    }
    // Through reorder.ts rather than worked out here. The same rule used to
    // be written out in both places, which meant ten tests covering a copy of
    // the logic that never ran.
    const extents: Extent[] = Array.from(strip.querySelectorAll<HTMLElement>(".tab")).map(
      (element) => {
        const box = element.getBoundingClientRect();
        return { left: box.left, width: box.width, top: box.top, height: box.height };
      }
    );
    const to = indexAt(extents, event.clientX, event.clientY);
    const from = this.tabs().findIndex((tab) => tab.id === id);
    if (to === from || to < 0) {
      return;
    }
    this.tabs.update((tabs) => move(tabs, from, to));
  }

  onTabPointerUp(tab: Tab, event: PointerEvent): void {
    const wasDragging = this.dragging();
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
    this.dragging.set("");
    if (!wasDragging) {
      return;
    }
    if (this.moved) {
      // It was a drag, not a click, so do not also switch tabs.
      void this.persist();
      return;
    }
    this.select(tab.id);
  }

  // ---------------------------------------------------------------- captions

  caption(tab: Tab): string {
    if (tab.name) {
      return tab.name;
    }
    if (!tab.cwd) {
      return "Shell";
    }
    const name = tab.cwd.split("/").filter(Boolean).pop() ?? "Shell";
    const home = tab.cwd.match(/^\/Users\/[^/]+$/);
    if (home) {
      return "~";
    }
    // Same rule as the Rust side: a three-character prefix on a client
    // repository is the designator worth showing.
    const [prefix, ...rest] = name.split("-");
    if (prefix.length === 3 && /^[a-z][a-z0-9]{2}$/i.test(prefix) && rest.length) {
      return prefix.toUpperCase();
    }
    return name;
  }

  startRename(tab: Tab, event: Event): void {
    event.stopPropagation();
    this.renameDraft = tab.name || this.caption(tab);
    this.renaming.set(tab.id);
    this.editing.set("");
    // autofocus only applies to markup present when the page loads, so an
    // input that appears on a double-click has to be told.
    queueMicrotask(() => {
      const field = document.querySelector<HTMLInputElement>(".rename");
      field?.focus();
      field?.select();
    });
  }

  commitRename(id: string): void {
    const name = this.renameDraft.trim();
    this.update(id, (tab) => ({ ...tab, name }));
    this.renaming.set("");
    void this.persist();
  }

  // ------------------------------------------------------------- appearance

  toggleSettings(id: string, event: Event): void {
    event.stopPropagation();
    this.editing.set(this.editing() === id ? "" : id);
    this.renaming.set("");
  }

  setColour(id: string, colour: string): void {
    this.update(id, (tab) => ({ ...tab, colour }));
    void this.persist();
  }

  setEmoji(id: string, emoji: string): void {
    this.update(id, (tab) => ({ ...tab, emoji }));
    void this.persist();
  }

  /** Change one tab's text size. Per tab, not per window: a log tail wants
   *  small and pairing wants large, often at the same time. */
  zoom(id: string, direction: 1 | -1): void {
    const tab = this.tabs().find((t) => t.id === id);
    if (!tab) {
      return;
    }
    const at = SIZES.indexOf(tab.fontSize);
    const next = SIZES[Math.min(SIZES.length - 1, Math.max(0, (at < 0 ? 3 : at) + direction))];
    this.update(id, (t) => ({ ...t, fontSize: next }));
    this.panes?.find((p) => p.tab.id === id)?.setFontSize(next);
    void this.persist();
  }

  private update(id: string, change: (tab: Tab) => Tab): void {
    this.tabs.update((tabs) => tabs.map((tab) => (tab.id === id ? change(tab) : tab)));
  }

  // ------------------------------------------------------------------- keys

  private onKey(event: KeyboardEvent): void {
    // A question is a question: nothing else happens until it is answered,
    // and Escape is the same as saying no.
    if (this.confirming()) {
      if (event.key === "Escape") {
        event.preventDefault();
        this.answerConfirm(false);
      }
      return;
    }
    // Escape closes whatever is open, before any of the shortcuts.
    if (
      event.key === "Escape" &&
      (this.editing() || this.settingsOpen() || this.pickerOpen() || this.shortcutsOpen())
    ) {
      event.preventDefault();
      this.editing.set("");
      this.settingsOpen.set(false);
      this.pickerOpen.set(false);
      this.shortcutsOpen.set(false);
      this.panes?.find((pane) => pane.tab.id === this.active())?.focus();
      return;
    }
    if (!event.metaKey) {
      return;
    }
    const tabs = this.tabs();
    if (event.key === "t") {
      event.preventDefault();
      void this.newTab();
    } else if (event.key === "w") {
      event.preventDefault();
      void this.closeTab(this.active());
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      this.zoom(this.active(), 1);
    } else if (event.key === "-") {
      event.preventDefault();
      this.zoom(this.active(), -1);
    } else if (event.key === "]" && event.shiftKey) {
      event.preventDefault();
      this.step(1);
    } else if (event.key === "[" && event.shiftKey) {
      event.preventDefault();
      this.step(-1);
    } else if (event.key === "/") {
      event.preventDefault();
      this.shortcutsOpen.set(true);
    } else if (event.key === "k") {
      event.preventDefault();
      this.pickerOpen.set(true);
    } else if (event.key.toLowerCase() === "r" && event.shiftKey) {
      // The escape hatch for a screen that has got into a state nothing else
      // recovers from. Shift, because plain Cmd+R in a webview means reload
      // and reloading a terminal throws away every shell in it.
      event.preventDefault();
      void this.panes?.find((pane) => pane.tab.id === this.active())?.redraw();
    } else if (/^[1-9]$/.test(event.key)) {
      // Cmd+9 is the last tab, as it is everywhere else on macOS.
      event.preventDefault();
      const index = event.key === "9" ? tabs.length - 1 : Number(event.key) - 1;
      if (tabs[index]) {
        this.select(tabs[index].id);
      }
    }
  }

  private step(by: 1 | -1): void {
    const tabs = this.tabs();
    const at = tabs.findIndex((tab) => tab.id === this.active());
    if (at < 0 || tabs.length < 2) {
      return;
    }
    // Wraps, because a tab strip is a ring and stopping at the end is a small
    // irritation repeated hundreds of times a day.
    const next = (at + by + tabs.length) % tabs.length;
    this.select(tabs[next].id);
  }
}
