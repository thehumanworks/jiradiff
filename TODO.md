# Tasks

## Backlog

## In Progress

## Done

- [x] JDIF-001: In WSL, 'o' (open) errors with "No browser available". Move the ticket to "Rejected" if the solution is in the WSL config, writing a note to .agents/kbtd/{id}.md explaining why. @claude
  - Fixed in code, not WSL config: xdg-open is not installed in the distro, but Windows interop works. On WSL the viewer now tries wslview, then explorer.exe (on PATH, then /mnt/c/Windows/explorer.exe), then xdg-open (src/tui.ts `browserCommands`).

## Rejected
