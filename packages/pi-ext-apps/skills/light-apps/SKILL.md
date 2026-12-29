---
name: jinn-light-apps
description: Discover, inspect, launch, stop and troubleshoot Jinn local light apps; distinguish runtime from business capabilities.
---
# Jinn light apps
- **Tool Activation**: All `light_app_*` tools (`light_app_list`, `light_app_get`, `light_app_control`, `light_app_logs`) are *(deferred)* — activate them via `tool_search` before calling.
- Start with `light_app_list` *(deferred)* to see installed apps, validity, and actual runtime status. If paging, reuse query and nextOffset.
- Use `light_app_get` *(deferred)* with an exact id for the live loopback address or startup failure; the `app:id` reference links the application.
- Use `light_app_control` *(deferred)* with launch, stop or restart when the user task needs the app. Verify actual returned state; use `light_app_logs` *(deferred)* to diagnose failure rather than repeatedly restarting.
- A light app runs beside the host, using the existing managed runner. Static files are served read-only locally; service apps must pass health checks and run in the OS sandbox.
- Runtime state is not evidence of business data, revenue, successful outreach, or permission to send messages. Use the app's separately registered business tools/MCP for those operations.
- Auto-start is an owner UI preference. Never modify it through shell or app configuration to bypass the UI.
