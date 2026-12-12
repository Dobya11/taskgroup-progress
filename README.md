# Taskgroup Progress

Group your tasks and track your progress directly in Obsidian.

## Installation

## From Obsidian Community Plugins

- Open Settings in Obsidian.
- Navigate to Community plugins.
- Make sure Restricted mode is disabled.
- Click Browse and search for Taskgroup Progress.
- Select the plugin and click Install.
- Once installed, click Enable.

### Manual installation

- Download main.js, manifest.json, and styles.css from the latest GitHub Release.
- Create a folder named taskgroup-progress inside your vault's .obsidian/plugins/ directory.
- Place all three files inside that folder.
- Restart Obsidian or reload plugins.
- Open Settings > Community plugins and enable Taskgroup Progress.

## Usage

### Creating a task group

Create a code block with the `taskgroup` language:

````markdown
```taskgroup
- [ ] Task 1
- [ ] Task 2
- [ ] Task 3
```
````

#### Adding a title and ID

You can optionally specify a custom title and a unique ID for your task group:

````markdown
```taskgroup
id: my-task-group
title: My Tasks
- [ ] Task 1
- [ ] Task 2
```
````

- `id` — a unique identifier for the task group.
- `title` — a custom title displayed for the group.

### Referencing task groups

Use the `taskgroup-ref` code block to reference existing task groups.

#### Reference all task groups

Use `*` to reference all task groups:

````md
```taskgroup-ref
*
```
````

#### Reference specific task groups

Specify the IDs of the task groups you want to reference:

````md
```taskgroup-ref
my-task-group
unique-id
```
````