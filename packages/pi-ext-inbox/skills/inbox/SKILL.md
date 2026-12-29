---
name: jinn-inbox
description: Read, organize, ingest, and archive items in Jinn's unified Inbox (manual captures, links, screenshots, and items ingested by independent external extensions).
---

# Jinn Unified Inbox

- **`inbox_list`** *(direct)*, **`inbox_read`** *(direct)* & **`inbox_mark`** *(direct)*: Inspect unread items, read full snapshots in bounded chunks, update status (`processed` / `archived`), or convert an item into a Task.
- **`inbox_ingest`** *(deferred)* & **`inbox_delete`** *(deferred)*: Activate via `tool_search` when ingesting external captures or permanently deleting an item.

Process inbox items into concrete actions, memory updates, or reply drafts, and mark them `processed` or `archived` once handled. Never fabricate content for unfetched URLs.
