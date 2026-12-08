import {
  Plugin,
  MarkdownRenderChild,
  MarkdownRenderer,
  Notice,
  editorLivePreviewField,
  type MarkdownPostProcessorContext,
  type MarkdownSectionInformation,
  type TFile,
} from "obsidian";
import { Decoration, ViewPlugin, WidgetType } from "@codemirror/view";
import { RangeSetBuilder } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";

interface Task {
  idx: number;
  done: boolean;
  text: string;
}

interface TaskGroup {
  id: string;
  title: string;
  tasks: Task[];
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
      body: lines
        .slice(i + 1, end)
        .map((line) => line.replace(/\r$/, "")),
    });

    i = end;
  }

  return blocks;
}

function parseGroup(body: string[]): TaskGroup {
  const group: TaskGroup = {
    id: "",
    title: "",
    tasks: [],
  };

  body.forEach((raw, idx) => {
    const line = raw.replace(/\r$/, "");
    const taskMatch = TASK_RE.exec(line);

    if (taskMatch) {
      const status = taskMatch[2];
      const text = taskMatch[3];

      if (status === undefined || text === undefined) return;

      group.tasks.push({
        idx,
        done: status.toLowerCase() === "x",
        text,
      });

      return;
    }

    const metaMatch = META_RE.exec(line);

    if (metaMatch && group.tasks.length === 0) {
      const key = metaMatch[1]?.toLowerCase();
      const value = metaMatch[2];

      if (
        (key === "id" || key === "title") &&
        value !== undefined
      ) {
        group[key] = value;
      }
    }
  });

  return group;
}

function createBar(parent: HTMLElement): ProgressBar {
  const el = parent.createDiv({ cls: "tg-bar" });
  el.setAttr("role", "progressbar");
  el.setAttr("aria-valuemin", "0");
  el.setAttr("aria-valuemax", "100");
  const fill = el.createDiv({ cls: "tg-fill" });
  return { el, fill };
}

function setBar(bar: ProgressBar, done: number, total: number): void {
  const percentage = total ? Math.round((done / total) * 100) : 0;
  bar.fill.style.width = `${percentage}%`;
  bar.el.toggleClass("is-complete", total > 0 && done === total);
  bar.el.setAttr("aria-valuenow", String(percentage));
}

class TaskGroupPlugin extends Plugin {
  groups = new Map<string, IndexedGroup>();
  byFile = new Map<string, string[]>();
  listeners = new Set<() => void>();

  async onload(): Promise<void> {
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
        const match = /^taskgroup:\s*(.+?)\s*$/i.exec(code.textContent || "");
        if (!match) continue;

        const span = document.createElement("span");
        span.className = "tg-inline";
        code.replaceWith(span);
        const id = match[1];

        if (id) {
          ctx.addChild(new RefRenderer(this, span, [id], true));
        }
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
        if (file instanceof Object && "extension" in file && file.extension === "md") {
          void this.reindexFile(file as TFile);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if ("extension" in file && file.extension === "md") {
          void this.reindexFile(file as TFile);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if ("extension" in file && file.extension === "md") {
          this.dropFile(file.path);
          this.notify();
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if ("extension" in file && file.extension === "md") {
          this.dropFile(oldPath);
          void this.reindexFile(file as TFile);
        }
      }),
    );
  }

  notify(): void {
    for (const listener of this.listeners) listener();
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
    this.notify();
  }

  async reindexFile(file: TFile): Promise<void> {
    try {
      const text = await this.app.vault.cachedRead(file);
      this.indexText(file.path, text);
      this.notify();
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
        done: group.tasks.filter((task) => task.done).length,
        total: group.tasks.length,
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
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!file || !("extension" in file) || file.extension !== "md") return false;

    let success = false;
    await this.app.vault.process(file as TFile, (data) => {
      const blocks = findBlocks(data);
      let block = info
        ? blocks.find((candidate) => candidate.start === info.lineStart)
        : undefined;

      if (!block && id) {
        block = blocks.find((candidate) => parseGroup(candidate.body).id === id);
      }
      if (!block) {
        const normalizedSource = source
          .split("\n")
          .map((line) => line.replace(/\r$/, ""))
          .join("\n");
        block = blocks.find((candidate) => candidate.body.join("\n") === normalizedSource);
      }
      if (!block) return data;

      const lines = data.split("\n");
      const lineIndex = block.start + 1 + taskIdx;
      const currentLine = lines[lineIndex];

      if (
        lineIndex >= block.end ||
        currentLine === undefined ||
        !TASK_RE.test(currentLine.replace(/\r$/, ""))
      ) {
        return data;
      }

      lines[lineIndex] = currentLine.replace(
        /\[.\]/,
        checked ? "[x]" : "[ ]",
      );
      const next = lines.join("\n");
      this.indexText(path, next);
      success = true;
      return next;
    });

    if (success) this.notify();
    return success;
  }
}

class GroupRenderer extends MarkdownRenderChild {
  private readonly plugin: TaskGroupPlugin;
  private readonly ctx: MarkdownPostProcessorContext;
  private readonly source: string;
  private readonly group: TaskGroup;
  private countEl!: HTMLElement;
  private bar!: ProgressBar;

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
    this.group = parseGroup(source.split("\n").map((line) => line.replace(/\r$/, "")));
  }

  onload(): void {
    const group = this.group;
    const root = this.containerEl.createDiv({ cls: "tg-group" });
    const head = root.createDiv({ cls: "tg-head" });
    head.createDiv({ cls: "tg-title", text: group.title || group.id || "Unnamed task" });
    this.countEl = head.createDiv({ cls: "tg-count" });
    this.bar = createBar(root);

    const list = root.createDiv({ cls: "tg-tasks" });
    const path = this.ctx.sourcePath;

    for (const task of group.tasks) {
      const row = list.createDiv({ cls: "tg-task" });
      row.toggleClass("is-done", task.done);
      const checkbox = row.createEl("input", { type: "checkbox" });
      checkbox.checked = task.done;
      const label = row.createDiv({ cls: "tg-text" });

      const rendered = MarkdownRenderer.render
        ? MarkdownRenderer.render(this.plugin.app, task.text, label, path, this)
        : MarkdownRenderer.renderMarkdown(task.text, label, path, this);

      void Promise.resolve(rendered).then(() => {
        const paragraph = label.querySelector(":scope > p");
        if (paragraph) {
          while (paragraph.firstChild) label.insertBefore(paragraph.firstChild, paragraph);
          paragraph.remove();
        }
      });

      checkbox.addEventListener("change", async () => {
        const checked = checkbox.checked;
        task.done = checked;
        row.toggleClass("is-done", checked);
        this.update();

        const info = this.ctx.getSectionInfo(this.containerEl);
        const success = await this.plugin.toggleTask(
          path,
          info,
          group.id,
          this.source,
          task.idx,
          checked,
        );

        if (!success) {
          task.done = !checked;
          checkbox.checked = !checked;
          row.toggleClass("is-done", !checked);
          this.update();
          new Notice("Task Groups: Unable to refresh tasks.");
        }
      });
    }

    this.update();
  }

  private update(): void {
    const total = this.group.tasks.length;
    const done = this.group.tasks.filter((task) => task.done).length;
    this.countEl.setText(`${done}/${total}`);
    setBar(this.bar, done, total);
  }
}

class RefRenderer extends MarkdownRenderChild {
  private readonly plugin: TaskGroupPlugin;
  private readonly ids: string[];
  private readonly inline: boolean;
  private signature: string | null = null;
  private listener!: () => void;

  constructor(plugin: TaskGroupPlugin, el: HTMLElement, ids: string[], inline: boolean) {
    super(el);
    this.plugin = plugin;
    this.ids = ids;
    this.inline = inline;
  }

  onload(): void {
    this.listener = () => this.render();
    this.plugin.listeners.add(this.listener);
    this.register(() => this.plugin.listeners.delete(this.listener));
    this.render();
  }

  private resolveIds(): string[] {
    return this.ids.includes("*") ? Array.from(this.plugin.groups.keys()) : this.ids;
  }

  private render(): void {
    const ids = this.resolveIds();
    const signature = ids
      .map((id) => {
        const group = this.plugin.groups.get(id);
        return group
          ? [id, group.title, group.path, group.done, group.total].join("|")
          : `${id}?`;
      })
      .join(";");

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

    const bar = createBar(row);
    setBar(bar, group.done, group.total);

    const name = row.createEl("a", { cls: "tg-ref-title", text: group.title || group.id });
    name.addEventListener("click", (event: MouseEvent) => {
      event.preventDefault();
      void this.plugin.app.workspace.openLinkText(group.path, "", false);
    });

    if (!this.inline) {
      row.createSpan({ cls: "tg-ref-count", text: `${group.done}/${group.total}` });
    }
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
      const span = document.createElement("span");
      span.className = "tg-inline";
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
    decorations: ReturnType<RangeSetBuilder<Decoration>["finish"]>;

    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }

    update(update: ViewUpdate): void {
      if (update.docChanged || update.viewportChanged || update.selectionSet) {
        this.decorations = this.build(update.view);
      }
    }

    private build(view: EditorView) {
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

export default TaskGroupPlugin;
