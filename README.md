# Taskgroup Progress

Group your tasks and track your progress directly in Obsidian.

## Creating a task group

Create a code block with the `taskgroup` language:

````markdown
```taskgroup
- [ ] Task 1
- [ ] Task 2
- [ ] Task 3
```
````

### Adding a title and ID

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

## Referencing task groups

Use the `taskgroup-ref` code block to reference existing task groups.

### Reference all task groups

Use `*` to reference all task groups:

````markdown
```taskgroup-ref
*
```
````

### Reference specific task groups

Specify the IDs of the task groups you want to reference:

````markdown
```taskgroup-ref
my-task-group
unique-id-2
```
````