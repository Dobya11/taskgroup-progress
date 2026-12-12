import {
  App,
  Component,
  MarkdownRenderChild,
  MarkdownRenderer,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  editorLivePreviewField,
  type MarkdownPostProcessorContext,
  type MarkdownSectionInformation,
} from "obsidian";
import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, ViewPlugin, WidgetType } from "@codemirror/view";
import type { DecorationSet, EditorView, ViewUpdate } from "@codemirror/view";

type CountFormat = "fraction" | "percent";
type CountPosition = "before-title" | "after-title" | "before-bar" | "after-bar";
type CardStyle = "cards" | "plain";
type RowOrder = "title-first" | "bar-first";

interface TaskGroupSettings {
  countFormat: CountFormat;
  countPosition: CountPosition;
  cardStyle: CardStyle;
  barHeight: number;
  rowOrder: RowOrder;
}

const DEFAULT_SETTINGS: TaskGroupSettings = {
  countFormat: "fraction",
  countPosition: "before-bar",
  cardStyle: "cards",
  barHeight: 8,
  rowOrder: "title-first",
};

interface Task {
  idx: number;
  done: boolean;
  text: string;
  indent: number;
  children: Task[];
}

interface TaskGroup {
  id: string;
  title: string;
  roots: Task[];
  flat: Task[];
}

interface TaskBlock {
  start: number;
  end: number;
  body: string[];
}

interface IndexedGroup {
  id: string;
  title: string;
  path: string;
  done: number;
  total: number;
}

interface ProgressBar {
  el: HTMLElement;
  fill: HTMLElement;
}

const OPEN_RE = /^\s*(`{3,}|~{3,})\s*taskgroup\s*$/i;
const CLOSE_RE = /^\s*(`{3,}|~{3,})\s*$/;
const TASK_RE = /^(\s*)[-*+]\s\[(.)\]\s?(.*)$/;
const META_RE = /^\s*(id|title)\s*:\s*(.*?)\s*$/i;

function findBlocks(text: string): TaskBlock[] {
  const lines = text.split("\n");
  const blocks: TaskBlock[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;

    const open = OPEN_RE.exec(line);
    if (!open?.[1]) continue;

    let end = -1;

    for (let j = i + 1; j < lines.length; j++) {
      const currentLine = lines[j];
      if (currentLine === undefined) continue;

      const close = CLOSE_RE.exec(currentLine);
      if (
        close?.[1] &&
        close[1][0] === open[1][0] &&
        close[1].length >= open[1].length
      ) {
        end = j;
        break;
      }
    }

    if (end === -1) break;

    blocks.push({
      start: i,
      end,
      body: lines.slice(i + 1, end).map((l) => l.replace(/\r$/, "")),
    });

    i = end;
  }

  return blocks;
}

function parseGroup(body: string[]): TaskGroup {
  const group: TaskGroup = { id: "", title: "", roots: [], flat: [] };
  const stack: Task[] = [];

  for (let idx = 0; idx < body.length; idx++) {
    const line = (body[idx] ?? "").replace(/\r$/, "");
    const taskMatch = TASK_RE.exec(line);

    if (taskMatch) {
      const indent = (taskMatch[1] ?? "").replace(/\t/g, "    ").length;
      const task: Task = {
        idx,
        done: (taskMatch[2] ?? " ").toLowerCase() === "x",
        text: taskMatch[3] ?? "",
        indent,
        children: [],
      };

      group.flat.push(task);

      while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? 0) >= indent) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(task);
      else group.roots.push(task);
      stack.push(task);
      continue;
    }

    if (group.flat.length > 0) continue;

    const metaMatch = META_RE.exec(line);
    if (!metaMatch) continue;

    const key = (metaMatch[1] ?? "").toLowerCase();
    const value = metaMatch[2] ?? "";
    if (key === "id") group.id = value;
    else if (key === "title") group.title = value;
  }

  return group;
}

function parseRefIds(source: string): string[] {
  const ids: string[] = [];

  for (const raw of source.split(/[\n,]/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;

    const value = trimmed
      .replace(/^[-*+]\s+/, "")
      .replace(/^id\s*:\s*/i, "")
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim();

    if (value && !ids.includes(value)) ids.push(value);
  }

  return ids;
}

function locateBlock(
  data: string,
  info: MarkdownSectionInformation | null,
  id: string,
  source: string,
): TaskBlock | undefined {
  const blocks = findBlocks(data);

  let block = info
    ? blocks.find((candidate) => candidate.start === info.lineStart)
    : undefined;

  if (!block && id) {
    block = blocks.find((candidate) => parseGroup(candidate.body).id === id);
  }

  if (!block) {
    const normalized = source
      .split("\n")
      .map((line) => line.replace(/\r$/, ""))
      .join("\n");
    block = blocks.find((candidate) => candidate.body.join("\n") === normalized);
  }

  return block;
}

function percentOf(done: number, total: number): number {
  return total ? Math.round((done / total) * 100) : 0;
}

function formatCount(done: number, total: number, format: CountFormat): string {
  return format === "percent" ? `${percentOf(done, total)}%` : `${done}/${total}`;
}

function createBar(parent: HTMLElement, height = 8): ProgressBar {
  const el = parent.createDiv({ cls: "tg-bar" });
  el.setCssStyles({ height: `${height}px` });

  el.setAttr("role", "progressbar");
  el.setAttr("aria-valuemin", "0");
  el.setAttr("aria-valuemax", "100");

  const fill = el.createDiv({ cls: "tg-fill" });
  return { el, fill };
}

function setBar(bar: ProgressBar, done: number, total: number): void {
  const percentage = percentOf(done, total);
  bar.fill.setCssStyles({ width: `${percentage}%` });
  bar.el.toggleClass("is-complete", total > 0 && done === total);
  bar.el.setAttr("aria-valuenow", String(percentage));
}

class AddTaskModal extends Modal {
  private readonly onSubmit: (text: string) => void;

  constructor(app: App, onSubmit: (text: string) => void) {
    super(app);
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    this.setTitle("New task");

    const input = this.contentEl.createEl("input", {
      type: "text",
      cls: "tg-add-input",
      placeholder: "Task text",
    });

    const submit = (): void => {
      const value = input.value.trim();
      if (!value) return;
      this.close();
      this.onSubmit(value);
    };

    input.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });

    new Setting(this.contentEl).addButton((button) =>
      button.setButtonText("Add").setCta().onClick(submit),
    );

    input.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class TaskGroupSettingTab extends PluginSettingTab {
  private readonly taskGroup: TaskGroupPlugin;

  constructor(app: App, taskGroup: TaskGroupPlugin) {
    super(app, taskGroup);
    this.taskGroup = taskGroup;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Progress format")
      .setDesc("n/N shows 3/5, % shows 60%.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("fraction", "n/N")
          .addOption("percent", "%")
          .setValue(this.taskGroup.settings.countFormat)
          .onChange(async (value) => {
            this.taskGroup.settings.countFormat =
              value === "percent" ? "percent" : "fraction";
            await this.taskGroup.saveSettings();
          }),
      );

    new Setting(containerEl)
  .setName("Count position in taskgroup-ref")
  .setDesc("Where the progress number appears relative to the title and bar.")
  .addDropdown((dropdown) =>
    dropdown
      .addOption("before-title", "Before title")
      .addOption("after-title", "After title")
      .addOption("before-bar", "Before bar")
      .addOption("after-bar", "After bar")
      .setValue(this.taskGroup.settings.countPosition)
      .onChange(async (value) => {
        this.taskGroup.settings.countPosition = value as CountPosition;
        await this.taskGroup.saveSettings();
      }),
  );

new Setting(containerEl)
  .setName("Row order")
  .setDesc("Show the title first and the bar after it, or the other way around.")
  .addDropdown((dropdown) =>
    dropdown
      .addOption("title-first", "Title > bar")
      .addOption("bar-first", "Bar > title")
      .setValue(this.taskGroup.settings.rowOrder)
      .onChange(async (value) => {
        this.taskGroup.settings.rowOrder = value === "bar-first" ? "bar-first" : "title-first";
        await this.taskGroup.saveSettings();
      }),
  );

    new Setting(containerEl)
      .setName("Card style")
      .setDesc("Cards show a border and background. Plain shows only title, progress and tasks.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("cards", "Card")
          .addOption("plain", "Plain")
          .setValue(this.taskGroup.settings.cardStyle)
          .onChange(async (value) => {
            this.taskGroup.settings.cardStyle = value === "plain" ? "plain" : "cards";
            await this.taskGroup.saveSettings();
          }),
      );
      new Setting(containerEl)
  .setName("Progress bar height")
  .setDesc("Set the height of progress bars in pixels.")
  .addSlider((slider) =>
    slider
      .setLimits(8, 24, 2)
      .setValue(this.taskGroup.settings.barHeight)
      .onChange(async (value) => {
        this.taskGroup.settings.barHeight = value;
        await this.taskGroup.saveSettings();
      }),
  );
  }
}

export default class TaskGroupPlugin extends Plugin {
  settings: TaskGroupSettings = { ...DEFAULT_SETTINGS };
  groups = new Map<string, IndexedGroup>();
  byFile = new Map<string, string[]>();
  indexListeners = new Set<() => void>();
  settingListeners = new Set<() => void>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new TaskGroupSettingTab(this.app, this));

    this.registerMarkdownCodeBlockProcessor("taskgroup", (source, el, ctx) => {
      ctx.addChild(new GroupRenderer(this, el, source, ctx));
    });

    this.registerMarkdownCodeBlockProcessor("taskgroup-ref", (source, el, ctx) => {
      const ids = source
        .split(/[\n,]/)
        .map((value) => value.trim().replace(/^id\s*:\s*/i, ""))
        .filter(Boolean);
      ctx.addChild(new RefRenderer(this, el, ids, false));
    });

    this.registerMarkdownPostProcessor((el, ctx) => {
      for (const code of Array.from(el.querySelectorAll("code"))) {
        if (code.closest("pre")) continue;
        const match = /^taskgroup:\s*(.+?)\s*$/i.exec(code.textContent ?? "");
        if (!match) continue;

        const id = match[1];
        if (!id) continue;

        const span = createSpan({ cls: "tg-inline" });
        code.replaceWith(span);
        ctx.addChild(new RefRenderer(this, span, [id], true));
      }
    });

    try {
      this.registerEditorExtension(buildInlineExtension(this));
    } catch (error) {
      console.error("Task Groups: inline Live Preview extension failed", error);
    }

    this.app.workspace.onLayoutReady(() => void this.indexAll());

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && file.extension === "md") {
          void this.reindexFile(file);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile && file.extension === "md") {
          void this.reindexFile(file);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile && file.extension === "md") {
          this.dropFile(file.path);
          this.notifyIndex();
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile && file.extension === "md") {
          this.dropFile(oldPath);
          void this.reindexFile(file);
        }
      }),
    );
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<TaskGroupSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...saved };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.notifySettings();
  }

  notifyIndex(): void {
    for (const listener of this.indexListeners) listener();
  }

  notifySettings(): void {
    for (const listener of this.settingListeners) listener();
  }

  async indexAll(): Promise<void> {
    for (const file of this.app.vault.getMarkdownFiles()) {
      try {
        const text = await this.app.vault.cachedRead(file);
        if (text.includes("taskgroup")) this.indexText(file.path, text);
      } catch (error) {
        console.error("Task Groups: failed to index", file.path, error);
      }
    }
    this.notifyIndex();
  }

  async reindexFile(file: TFile): Promise<void> {
    try {
      const text = await this.app.vault.cachedRead(file);
      this.indexText(file.path, text);
      this.notifyIndex();
    } catch (error) {
      console.error("Task Groups: failed to index", file.path, error);
    }
  }

  dropFile(path: string): void {
    for (const id of this.byFile.get(path) ?? []) {
      const group = this.groups.get(id);
      if (group?.path === path) this.groups.delete(id);
    }
    this.byFile.delete(path);
  }

  indexText(path: string, text: string): void {
    this.dropFile(path);
    const ids: string[] = [];

    for (const block of findBlocks(text)) {
      const group = parseGroup(block.body);
      if (!group.id || this.groups.has(group.id)) continue;

      this.groups.set(group.id, {
        id: group.id,
        title: group.title,
        path,
        done: group.flat.filter((task) => task.done).length,
        total: group.flat.length,
      });
      ids.push(group.id);
    }

    if (ids.length) this.byFile.set(path, ids);
  }

  async toggleTask(
    path: string,
    info: MarkdownSectionInformation | null,
    id: string,
    source: string,
    taskIdx: number,
    checked: boolean,
  ): Promise<boolean> {
    return this.mutateBlock(path, info, id, source, (data, block) => {
      const lines = data.split("\n");
      const lineIndex = block.start + 1 + taskIdx;
      const currentLine = lines[lineIndex];

      if (
        lineIndex >= block.end ||
        currentLine === undefined ||
        !TASK_RE.test(currentLine.replace(/\r$/, ""))
      ) {
        return null;
      }

      lines[lineIndex] = currentLine.replace(/\[.\]/, checked ? "[x]" : "[ ]");
      return lines.join("\n");
    });
  }

  async addTask(
    path: string,
    info: MarkdownSectionInformation | null,
    id: string,
    source: string,
    text: string,
  ): Promise<boolean> {
    return this.mutateBlock(path, info, id, source, (data, block) => {
      const lines = data.split("\n");
      lines.splice(block.end, 0, `- [ ] ${text}`);
      return lines.join("\n");
    });
  }

  private async mutateBlock(
    path: string,
    info: MarkdownSectionInformation | null,
    id: string,
    source: string,
    edit: (data: string, block: TaskBlock) => string | null,
  ): Promise<boolean> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== "md") return false;

    let success = false;

    await this.app.vault.process(file, (data) => {
      const block = locateBlock(data, info, id, source);
      if (!block) return data;

      const next = edit(data, block);
      if (next === null) return data;

      this.indexText(path, next);
      success = true;
      return next;
    });

    if (success) this.notifyIndex();
    return success;
  }
}

class GroupRenderer extends MarkdownRenderChild {
  private readonly plugin: TaskGroupPlugin;
  private readonly ctx: MarkdownPostProcessorContext;
  private readonly source: string;
  private readonly group: TaskGroup;
  private scope: Component | null = null;
  private countEl: HTMLElement | null = null;
  private bar: ProgressBar | null = null;
  private listener!: () => void;

  constructor(
    plugin: TaskGroupPlugin,
    el: HTMLElement,
    source: string,
    ctx: MarkdownPostProcessorContext,
  ) {
    super(el);
    this.plugin = plugin;
    this.ctx = ctx;
    this.source = source;
    this.group = parseGroup(source.split("\n"));
  }

  onload(): void {
    this.listener = () => this.render();
    this.plugin.settingListeners.add(this.listener);
    this.register(() => this.plugin.settingListeners.delete(this.listener));
    this.render();
  }

  private render(): void {
    const el = this.containerEl;
    el.empty();

    if (this.scope) this.removeChild(this.scope);
    const scope = new Component();
    this.addChild(scope);
    this.scope = scope;

    const cardClass = this.plugin.settings.cardStyle === "plain" ? "is-plain" : "is-cards";
    const root = el.createDiv({ cls: ["tg-group", cardClass] });

    const head = root.createDiv({ cls: "tg-head" });
    head.createDiv({
      cls: "tg-title",
      text: this.group.title || this.group.id || "Unnamed task",
    });
    this.countEl = head.createDiv({ cls: "tg-count" });

    this.bar = createBar(root, this.plugin.settings.barHeight);

    const list = root.createDiv({ cls: "tg-tasks" });
    this.renderTasks(list, this.group.roots, scope);

    const addButton = root.createEl("button", {
      cls: "tg-add",
      text: "+ Add task",
    });
    addButton.addEventListener("click", () => {
      new AddTaskModal(this.plugin.app, (text) => {
        void this.addTask(text);
      }).open();
    });

    this.update();
  }

  private renderTasks(parent: HTMLElement, tasks: Task[], scope: Component): void {
    for (const task of tasks) {
      const item = parent.createDiv({ cls: "tg-task" });
      item.toggleClass("is-done", task.done);

      const row = item.createDiv({ cls: "tg-row" });
      const checkbox = row.createEl("input", {
        type: "checkbox",
        cls: "task-list-item-checkbox",
      });
      checkbox.checked = task.done;

      const label = row.createDiv({ cls: "tg-text" });
      void this.renderText(task.text, label, scope);

      checkbox.addEventListener("change", () => {
        void this.handleToggle(task, item, checkbox);
      });

      if (task.children.length > 0) {
        const children = item.createDiv({ cls: "tg-children" });
        this.renderTasks(children, task.children, scope);
      }
    }
  }

  private async renderText(text: string, el: HTMLElement, scope: Component): Promise<void> {
    await MarkdownRenderer.render(this.plugin.app, text, el, this.ctx.sourcePath, scope);
    const paragraph = el.querySelector(":scope > p");
    if (paragraph) paragraph.replaceWith(...Array.from(paragraph.childNodes));
  }

  private async handleToggle(task: Task, item: HTMLElement, checkbox: HTMLInputElement): Promise<void> {
    const checked = checkbox.checked;
    task.done = checked;
    item.toggleClass("is-done", checked);
    this.update();

    const info = this.ctx.getSectionInfo(this.containerEl);
    const success = await this.plugin.toggleTask(
      this.ctx.sourcePath,
      info,
      this.group.id,
      this.source,
      task.idx,
      checked,
    );

    if (!success) {
      task.done = !checked;
      checkbox.checked = !checked;
      item.toggleClass("is-done", !checked);
      this.update();
      new Notice("Task Groups: Unable to refresh tasks.");
    }
  }

  private async addTask(text: string): Promise<void> {
    const info = this.ctx.getSectionInfo(this.containerEl);
    const success = await this.plugin.addTask(
      this.ctx.sourcePath,
      info,
      this.group.id,
      this.source,
      text,
    );
    if (!success) new Notice("Task Groups: Unable to add task.");
  }

  private update(): void {
    const total = this.group.flat.length;
    const done = this.group.flat.filter((task) => task.done).length;
    this.countEl?.setText(formatCount(done, total, this.plugin.settings.countFormat));
    if (this.bar) setBar(this.bar, done, total);
  }
}

class RefRenderer extends MarkdownRenderChild {
  private readonly plugin: TaskGroupPlugin;
  private readonly ids: string[];
  private readonly inline: boolean;
  private signature: string | null = null;
  private indexListener!: () => void;
  private settingListener!: () => void;

  constructor(plugin: TaskGroupPlugin, el: HTMLElement, ids: string[], inline: boolean) {
    super(el);
    this.plugin = plugin;
    this.ids = ids;
    this.inline = inline;
  }

  onload(): void {
    this.indexListener = () => this.render();
    this.settingListener = () => this.render();

    this.plugin.indexListeners.add(this.indexListener);
    this.plugin.settingListeners.add(this.settingListener);
    this.register(() => this.plugin.indexListeners.delete(this.indexListener));
    this.register(() => this.plugin.settingListeners.delete(this.settingListener));

    this.render();
  }

  private resolveIds(): string[] {
    return this.ids.includes("*") ? Array.from(this.plugin.groups.keys()) : this.ids;
  }

  private render(): void {
    const ids = this.resolveIds();
    const groupState = ids.map((id) => {
      const group = this.plugin.groups.get(id);
      return group ? [id, group.title, group.path, group.done, group.total] : [id, "?"];
    });
    const signature = JSON.stringify([this.plugin.settings, groupState]);

    if (signature === this.signature) return;
    this.signature = signature;

    const el = this.containerEl;
    el.empty();
    const host = this.inline ? el : el.createDiv({ cls: "tg-refs" });

    if (ids.length === 0) {
      host.createDiv({ cls: "tg-missing", text: "No groups found" });
      return;
    }

    for (const id of ids) this.renderRow(host, id);
  }

  private renderRow(parent: HTMLElement, id: string): void {
  const group = this.plugin.groups.get(id);
  const row = this.inline
    ? parent.createSpan({ cls: "tg-ref" })
    : parent.createDiv({ cls: "tg-ref" });

  if (!group) {
    row.createSpan({ cls: "tg-missing", text: `Group "${id}" not found` });
    return;
  }

  const { settings } = this.plugin;
  const showCount = !this.inline;

  const titleEl = createEl("a", {
    cls: "tg-ref-title",
    text: group.title || group.id,
  });
  titleEl.addEventListener("click", (event: MouseEvent) => {
    event.preventDefault();
    void this.plugin.app.workspace.openLinkText(group.path, "", false);
  });

  const barHost = createDiv();
  const bar = createBar(barHost, settings.barHeight);
  setBar(bar, group.done, group.total);
  const barEl = bar.el;

  const countEl = createSpan({
    cls: "tg-ref-count",
    text: formatCount(group.done, group.total, settings.countFormat),
  });

  const parts = { title: titleEl, bar: barEl } as const;
  const order = settings.rowOrder === "bar-first"
    ? (["bar", "title"] as const)
    : (["title", "bar"] as const);

  const sequence: HTMLElement[] = [];
  for (const key of order) {
    if (showCount && settings.countPosition === `before-${key}`) sequence.push(countEl);
    sequence.push(parts[key]);
    if (showCount && settings.countPosition === `after-${key}`) sequence.push(countEl);
  }

  row.append(...sequence);
}
}

function buildInlineExtension(plugin: TaskGroupPlugin) {
  class RefWidget extends WidgetType {
    private readonly id: string;
    private child: RefRenderer | null = null;

    constructor(id: string) {
      super();
      this.id = id;
    }

    eq(other: RefWidget): boolean {
      return other.id === this.id;
    }

    toDOM(): HTMLElement {
      const span = createSpan({ cls: "tg-inline" });
      this.child = new RefRenderer(plugin, span, [this.id], true);
      this.child.load();
      return span;
    }

    destroy(): void {
      this.child?.unload();
    }

    ignoreEvent(): boolean {
      return true;
    }
  }

  class InlineViewPlugin {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }

    update(update: ViewUpdate): void {
      if (update.docChanged || update.viewportChanged || update.selectionSet) {
        this.decorations = this.build(update.view);
      }
    }

    private build(view: EditorView): DecorationSet {
      const builder = new RangeSetBuilder<Decoration>();
      if (!view.state.field(editorLivePreviewField)) return builder.finish();

      const selection = view.state.selection.main;
      const regex = /`taskgroup:\s*([^`\n]+?)\s*`/gi;

      for (const { from, to } of view.visibleRanges) {
        const text = view.state.doc.sliceString(from, to);
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;

        while ((match = regex.exec(text)) !== null) {
          const start = from + match.index;
          const end = start + match[0].length;
          if (selection.from <= end && selection.to >= start) continue;

          const id = match[1];
          if (id) {
            builder.add(
              start,
              end,
              Decoration.replace({ widget: new RefWidget(id) }),
            );
          }
        }
      }

      return builder.finish();
    }
  }

  return ViewPlugin.fromClass(InlineViewPlugin, {
    decorations: (viewPlugin) => viewPlugin.decorations,
  });
}