# jiradiff

`jiradiff` shows what changed in Jira between two points in time, across boards, projects and JQL scopes.

Jira shows the current state. A manager needs the *change*: which issues moved, slipped, got new owners, or were reopened since yesterday. `jiradiff` replays each issue's change history (the changelog) and reduces it to the net change per field between the two points. It then marks the changes that need attention.

It is also a stable input for coding agents: `--format json` gives the transitions as data, so an agent does not need to keep its own Jira snapshots. `jiradiff mcp` offers the same as tools to any MCP client, and `jiradiff serve` shows it as a web view in the browser, on phones and desktops.

In a terminal, each issue reads like a file in a code diff, and each changed field like a hunk. The left side is the value at the start of the window (before), and the right side the value at the end (after). Removed values are red, new values green, and the words that changed inside a value are highlighted. A "needs attention" note sits next to the change that raised it.

![Side-by-side Jira diff: status, due date, labels and description changes, with a "needs attention" note next to the due date change](docs/split.png)

`jiradiff ui` opens the same view interactively, with the list of changed issues on the left:

![Interactive viewer: changed issues listed on the left, the selected issue's before and after values on the right](docs/viewer.png)

The board view draws the same change on the board itself: its columns and cards, with new, moved, changed and departed cards marked. A moved card sits on the same row as the red ghost it left, with an arrow from the ghost (before) to the card (after):

![Board view: four columns; new and moved cards in green, a card changed in place marked "~", red ghost cards where cards moved away or left the board, "T" on cards slow for their column](docs/board.png)

On a phone, tablet or desktop browser, `--format html` writes the same two views as one self-contained page that fits any screen from 360 px wide (here at 360 px: the changes, and the board):

![The HTML report on a 360 px phone: tabs, summary counts and needs-attention list on the left; the board stacked one column per row on the right](docs/mobile.png)

In a pipe, or with `--display compact`, the output is one line per change:

```
Jira diff  Wed 25 Nov 2026 09:00 → Thu 26 Nov 2026 09:00  (24h, Europe/London)
Scope      Team Board (board 42), Support (SUP)

Risk  nothing at risk, slow, newly blocked or changed

18 issues changed · 3 new · 5 done · 11 comments · 2 need attention

NEEDS ATTENTION (2)
  APP-311  Due date slipped 2026-12-01 → 2026-12-08 (+7d)  Checkout fails on retry · Sam Lee
  SUP-907  Reopened: Done → In Progress  Export times out for large accounts · Unassigned

━━ Team Board (board 42) · 9 issues · 2 new · 3 done
  APP-305  Add audit log export
    Story · Medium · Done · Alex Kim · https://example.atlassian.net/browse/APP-305
    Status      To Do (6d 2h) → In Progress (5h 10m) → Review (2h 15m) → Done  column To Do → Done  Alex Kim, Jo Park, 16:44
    Assignee    — → Alex Kim  Alex Kim, 08:37
    Comment     Alex Kim: “Released to production”  16:45
```

`jiradiff` is read-only. It sends only GET requests and read-only POST queries (JQL search, issue counts, bulk changelog fetch).

## Run it

It needs [Bun](https://bun.sh) 1.1+ or Node.js 22.18+. It has no runtime dependencies.

```sh
bun src/cli.ts --board 42            # with Bun
node src/cli.ts --board 42           # with Node 22.18+
bun run build && ./dist/jiradiff -h   # one self-contained binary
bun link                              # puts `jiradiff` on your PATH
nix run github:thehumanworks/jiradiff -- --board 42   # with Nix, no clone needed
nix profile install github:thehumanworks/jiradiff     # `jiradiff` on your PATH, from Nix
```

### Credentials

`jiradiff` reads credentials from the environment. With Doppler:

```sh
doppler run --project tools --config atlassian -- jiradiff --board 42
```

| Purpose | Names (first one set wins) |
|---|---|
| Site | `ATLASSIAN_BASE_URL`, `JIRA_BASE_URL`, `TWG_SITE` (a scheme is optional) |
| User email | `ATLASSIAN_API_USERNAME`, `JIRA_EMAIL`, `TWG_USER` |
| API token | `ATLASSIAN_API_TOKEN`, `JIRA_API_TOKEN`, `TWG_TOKEN` |

## Use it

```sh
jiradiff --board "Team Board" --project SUP                # last 24 hours
jiradiff --filter "Release 4.2"                             # a saved filter, by name or id
jiradiff -b 42 --since monday                              # this week
jiradiff -b 42 --since 2026-11-01 --until 2026-11-08       # a past week
jiradiff -b 42 --fields @workflow,@people,duedate          # only some fields
jiradiff -b 42 --exclude "Date-In*" --ignore-bots          # less noise
jiradiff -b 42 --brief                                     # summary + attention only
jiradiff -b 42 --working-hours 09:00-17:00                 # durations in working time, Mon to Fri
jiradiff ui -b 42 --since monday                           # interactive viewer
jiradiff -b 42 --display board                             # the board, with the change on it
jiradiff -b 42 -d split --color always | less -R           # side by side, in a pager
jiradiff -b 42 --log                                       # every change, in time order
jiradiff -b 42 --format md > today.md                      # for notes or chat
jiradiff -b 42 --format html > today.html                  # one page for phone, tablet or desktop
jiradiff serve -b 42 --since monday                        # web view: open the link it prints
jiradiff mcp                                               # MCP server on stdio, for AI agents
jiradiff doctor -b 42                                      # check jiradiff's assumptions against your Jira
jiradiff -b 42 --format json                               # for agents and scripts
jiradiff explain APP-311 -b 42                             # where one card's time went
jiradiff flow -b 42                                        # cards per column per day: where work piles up
jiradiff weekly -b 42 > week.md                            # the last 7 days on one page, for a staff meeting
jiradiff blocked -b 42                                     # blocked time by cause: blockers, flags, waiting statuses
jiradiff epics -b 42                                       # risk per epic: findings, a range, the epic's due date
jiradiff pace -b 42 --by 2026-12-31                        # how many cards finish by a day; --cards 20: when 20 are done
```

Run `jiradiff --help` for all options.

### Find names and ids

You do not need to know board names, keys or ids. Each value the options accept has a lookup command. An optional name narrows the list (case is ignored, and part of a name is enough). Each command also takes `-o md` or `-o json`.

| Command | Lists | For |
|---|---|---|
| `jiradiff boards [name] [-p <key>] [--details]` | Boards: id, type, project, name. `--details` adds each board's saved filter and its JQL. | `--board` |
| `jiradiff filters [name]` | Saved filters: id, name, owner, JQL | `--filter` |
| `jiradiff projects [name]` | Projects: key, name, type, team- or company-managed, lead | `--project` |
| `jiradiff views` | Saved views in your config file, and where the file is | `--view` |
| `jiradiff fields [name]` | Every Jira field: name, id, group; changelog-only and pseudo-fields too | `--fields`, `--exclude` |
| `jiradiff fields -b <board> --since 7d` | Only the fields that changed there, with counts | `--fields`, `--exclude` |
| `jiradiff versions -p <key> [name] [--all]` | Fix versions with their state, start and release dates (open ones; `--all` adds released and archived) | `--jql`, `--where` |
| `jiradiff statuses [-p <key>] [name]` | Statuses and their category | `--jql`, `--where` |
| `jiradiff users <name>` | Account ids | `--jql`, `--where` |
| `jiradiff rules` | The "needs attention" rules | reading the output |

Names also forgive small differences:

- `--board ai-outreach` finds "AI Outreach", because case, spaces and punctuation are ignored when that gives one match.
- `--project "feature squad"` works as well as `--project SQUAD`.
- A typo fails with a suggestion: `No board matches "outreech". Did you mean: AI Outreach (1733)?`
- A name in `--fields` or `--exclude` that matches no field gives a warning with suggestions, instead of a silently empty result.

### Read the diff

| `--display` | Looks like | Default when |
|---|---|---|
| `split` | Before on the left, after on the right (like a side-by-side code diff) | Terminal at least 110 columns wide |
| `unified` | Before above after, with `-` and `+` (like `git diff`) | Narrower terminal |
| `compact` | One line per change | Output goes to a pipe or a file |
| `board` | The board's columns and cards, with the change drawn on it (see below) | Never (choose it) |

`--display auto`, the default, picks by the last column. With `--log`, `board` falls back to `compact`.

- Long text fields (description, acceptance criteria) show the changed lines with line numbers and 2 unchanged lines around them, up to 30 lines (`--text-lines`; the default is 4 in compact output and Markdown).
- A field that changed several times shows its path below the values, for example `via To Do → In Progress → Review`.
- A status change shows how long the issue was in the status it left: `6d 4h in Review`, or in a path `To Do (2d) → In Progress (3h 20m) → Review`. The time counts from the change that entered the status, also before the window, or from the issue's creation. On a board, a column that holds several statuses also shows the time in the column it left: `3d 6h in column In Progress`. When the changelog cannot tell (no creation time, or a gap in the history), no time is shown. Times are elapsed calendar time (a day is 24 hours, weekends included), rounded down; with `--working-days` or `--working-hours` they are [working time](#working-time).
- The letter before each issue key: `N` new issue, `M` changed, `J` joined a scope, `L` left a scope, `S` stalled (listed only for the `stalled` rule; nothing changed), `T` slow for its column (listed only for the `slow_for_column` rule; nothing changed), `D` due date at risk (listed only for the `due_date_at_risk` rule; nothing changed).
- Colours follow the terminal: `--color auto|always|never` (`NO_COLOR` is respected; `--no-color` is `--color never`), and `--theme light` for light backgrounds. The theme comes from `--theme`, then `"theme"` in the config file, then `JIRADIFF_THEME`, else from the terminal's `COLORFGBG` if it sets one, else dark. Without 256 colours, `-`/`+` signs and red/green text carry the difference.
- `--width <n>` sets the line width, for example to keep side-by-side output in a file.
- Text from Jira (summaries, names, statuses, field values, board names, warnings) is cleaned before it reaches the terminal, Markdown or an MCP text result: escape sequences, control characters, line breaks and characters that reorder or hide text (bidi controls, zero-width spaces, tag characters outside a flag emoji) go, so it cannot run terminal commands or forge a line. Descriptions and comments keep their lines only where they are shown as a block, behind a `+`/`-` or bar. In Markdown, `` \ ` * _ [ ] | < > `` are escaped, so Jira text cannot add HTML or a link whose text hides where it goes, and issue links always point to the configured site. A bare URL in a summary is still shown, and a Markdown viewer may turn it into a link. JSON keeps the raw text.

#### The board view

`--display board` (or `v` in the viewer) shows each scope as a board. A board scope uses the board's own columns. Other scopes (project, filter, JQL) get one column per status, in To Do → In Progress → Done order.

| Card | Meaning |
|---|---|
| `+` green | New issue, or joined the board |
| `→` green / `←` | Moved into this column from an earlier / a later column (`←` is a move back) |
| `~` | Changed, but stayed in its column; the card lists what changed |
| `−` red | A ghost: where a card was at the start. It moved to another column, or left the board |
| `──▶` / `◀──` | A move: the red ghost (before) and the green card (after) on one row, the arrow pointing from the ghost to the card. A long move's arrow runs through the columns in between |
| `!n` | Needs attention (n reasons) |
| `T` | Slow for the column it is in (see [Slow for its column](#slow-for-its-column)); `slow` in the HTML report |
| `D` | Its due date is at risk: overdue, likely late or at risk (see [Due dates at risk](#due-dates-at-risk)); `due` in the HTML report. The legend shows `D` only on reports that have one |

- The number next to each column name is the number of cards in that column now. Below the cards, `· N unchanged` counts the rest. Counts follow the board: a kanban board's sub-filter (which hides old done cards) applies, and a scrum board counts only its open sprints. Counts are shown only when the window ends now.
- `--all-cards` shows the unchanged cards too, dimmed, instead of a count. This reads every card on the board, so it is slower on big boards (capped by `--max-issues`).
- A stalled card (see [Needs attention](#needs-attention)) is shown even without `--all-cards`: dimmed like an unchanged card, with `!n` and `no activity 10d` as its note. So is a card slow for its column, with `T`, `!n` and its time against the usual one first in its note: `6d 4h ×2 · usual 1d–2d` (×2: over 2 visits), or `6d 4h ×2 vs 1d–2d` on a card too narrow for that. A card whose due date is at risk shows `D`, `!n` and the risk with its due day: `likely late · due 27 Nov`.
- A moved card's note starts with the time it spent in the column it left, for example `6d 4h in column Review` (in the HTML report, `after 6d 4h` below the move). A card that left its start column more than once shows the time of the first stay. Column times follow the board of the issue's primary scope (the section it is listed in); on other boards the card shows no time.
- A card whose status is not mapped to any column goes to a "Not on the board" column.
- Columns that do not fit the width continue below, as a further row of columns. A move between columns in different rows of columns has no arrow; its notes say where the card went ("moved to …") and came from ("from …").
- Moves that share no column share a row, and a column that a row's moves leave free shows its next card there, so the board stays compact.

#### The interactive viewer

`jiradiff ui [scope] [window] [fields]` takes the same options as a diff, except `--log` (refused) and `--format`, `--brief` and `--width` (ignored). Long text fields show up to 400 lines here (`--text-lines`). It opens in the diff view (or in the board view with `--display board`); `v` switches between them. In the diff view, the list on the left follows the scroll position; `n`/`p` jump between issues.

| Keys | Action |
|---|---|
| `↓` `↑` `j` `k`, mouse wheel | Scroll |
| `Space` `PgDn` `Ctrl-f` / `b` `PgUp` `Ctrl-b`, `Ctrl-d` / `Ctrl-u` | Page, half page |
| `n` `→` `Tab` `]` / `p` `←` `Shift-Tab` `[` | Next / previous issue |
| `g` `Home` / `G` `End` | First / last issue |
| Click an issue in the list | Go to it |
| `v` | Board view, or diff view |
| `s` | Side by side, or before above after |
| `a` | Only issues that need attention (again: all) |
| `o` `Enter` | Open the issue in the browser |
| `e` | Where the selected issue's (or card's) time went: the [explain](#explain-a-card-jiradiff-explain) picture. `e`, `Esc` or `q` returns |
| `?` | Help |
| `q` `Esc` `Ctrl-c` | Quit |

The list is hidden when the terminal is narrower than 100 columns.

`e` reads the card's changelog and the scope's history in the background (the history once per viewer session): the screen says "Reading … from Jira" until it is ready, or why it failed; `e` again retries. The explanation is as of the window's end.

`o` opens links with `open` on macOS, `start` on Windows and `xdg-open` on Linux. On WSL it uses the Windows browser instead, through `wslview` if it is installed, else `explorer.exe`, so `xdg-open` is not needed there. If no opener starts, the footer shows the link.

On the board view, `←` `→` move between columns and `↑` `↓` (or `n` `p`) between cards. `Enter`, or a second click on a card, shows that card's changes in the diff view; `v` comes back to the board. `g` `G` select the first and last card, and `o` opens the selected card in the browser. `j` `k`, `Space` and `b` scroll.

#### On a phone or in a browser: the HTML report

`--format html` writes one self-contained page: no server, nothing loaded from the internet, and no credentials in the page. Open it on any device: send it by email or chat, put it on a shared drive, or have a scheduled job publish it.

- **Two tabs.** *Changes* shows the diff issue by issue. *Board* shows the board view. Tap a card to see its changes; the back button returns to the board. Each issue links to its card ("On the board") and to Jira. A moved card and its ghost both show the move as the column it left (red) → the column it is in (green); pointing at either one outlines both, and their arrow.
- **The board as in the terminal** when all its columns fit side by side (170 px each; boards of up to 12 columns): each move's red ghost and green card on one row, joined by an arrow from the ghost to the card, and the columns as equal-height lanes. On any screen, a board is drawn this way with two columns from 400 px wide, three columns from 598 px wide, four columns from 828 px wide, and five columns from 1026 px wide. When they do not fit, the columns wrap and each shows its cards in the same order, without arrows: one column per row, two side by side from 524 px, three from 808 px. With **Attention** on, the rows where nothing needs attention go, and the rest stay aligned.
- **Attention** shows only the issues that need attention, on both tabs.
- **Flow**, below the attention list: per scope, the due dates (see [Due dates at risk](#due-dates-at-risk)), a small table of the usual time in each in-progress column (cards, the middle half, the median, and the time 85% of cards stay within), and the cards that passed a column quickly. Cards slow for their column carry a `slow` badge, cards whose due date is at risk a `due` badge.
- **The layout follows the screen width**, with no horizontal scrolling from 360 px up:

  | Width | Layout |
  |---|---|
  | Under 720 px (phones) | Before above after. The issue list folds into a tap-to-open list. |
  | 720–1099 px (tablets) | Before and after side by side. |
  | 1100 px and wider | As on tablets, and the issue list stays open as a sidebar. |

- Tap targets are at least 44 × 44 px. Light and dark mode follow the device. The tabs and the filter work without JavaScript; a small inline script adds the jump from a card to its issue and the back button.
- `--text-lines` (default 60 here) limits long text fields. `--all-cards` and `--brief` work as in the terminal; with `--log`, the page lists every change in time order.

To check a report in a real browser at phone, tablet and desktop widths, run `bun run test:mobile -- today.html` (it needs Playwright; see [Develop](#develop)).

### The window: from B to A

The diff goes from `--since` (point "B") to `--until` (point "A").

- `--until` defaults to now.
- `--since` defaults to 24 hours before `--until`.
- `--from` and `--to` are other names for `--since` and `--until`.
- Times can be: `now`, `24h`, `3d`, `2w`, `90m` (also `"3 days ago"`), `yesterday`, `today`, a weekday such as `monday` or `mon` (00:00 of the most recent one; today if it is that day), `2026-11-25`, `"2026-11-25 09:00"`, or ISO with an offset (`2026-11-25T09:00:00Z`).
- Durations and calendar words in `--since` count back from `--until`. Thus `--until 2026-11-20 --since 3d` is 17 to 20 November. `--since now` is always the current time.
- An `--until` in the future is cut to now. When `--since` is later than `--until`, the two are swapped, with a warning.
- Times are read and shown in `--tz`, then the config `timezone`, then the time zone of the API user's Jira profile.
- The window's boundaries are always calendar time, also under [working time](#working-time): `--since 3d` is 72 hours back.

### Working time

By default every hour counts: a card that went into Review on Friday at 15:00 and is still there on Monday at 10:00 has been there 2d 19h. With working time, only the team's working days and hours count, so that card has been there 19h (whole working days) or 3h (09:00 to 17:00).

```sh
jiradiff -b 42 --working-days mon-fri                      # weekends do not count
jiradiff -b 42 --working-hours 09:00-17:00                 # only 09:00 to 17:00, Mon to Fri
jiradiff -b 42 --working-days sun-thu --working-tz Asia/Jerusalem
```

- `--working-days`: a range (`mon-fri`, `sun-thu`, `fri-mon` wraps), a list (`mon,tue,thu`), or `off` for calendar time. `--working-hours` (`09:00-17:00`, `9-17:30`; not across midnight) alone means Monday to Friday. Also `workingDays`, `workingHours` and `workingTimezone` in the config file or a view; days or hours on the command line win over `"off"` there. `--working-tz` without days or hours anywhere changes nothing and says so on stderr.
- **The zone** of the days and hours is `--working-tz`, then the config `workingTimezone`, then the time zone of the API user's Jira profile. Not `--tz`, which only changes how times are shown: the same report read in another zone counts the same hours. Hours are wall-clock times, so a working day across a daylight-saving change still runs 09:00 to 17:00, and a day of whole working days has the 23 or 25 hours it really has.
- **What a day is.** In durations, `d` is 24 working hours with whole working days, and one working day with working hours: under 09:00 to 17:00, `1d 2h` is 10 working hours. Every output that shows durations says which clock it uses: a `Durations` line (text, Markdown, HTML, the viewer; its top bar reads `(24h calendar; durations in working time, 1d = 8h)`), a `clock` line in `jiradiff explain`, and `clock` in the JSON (`daySeconds` is the length of a `d`). Without the options, nothing changes: the outputs are as before, byte for byte.
- **What uses it**: time in a status or column, the usual times and the slow and fast verdicts, the stalled rule (`--stalled-days 5` is 5 working days without activity), the cycle time in [Compared with before](#compared-with-before), `jiradiff explain` (the stays, conditions, shares, elapsed and last activity), and the forecast, whose finish dates are working time added to now and shown as calendar dates (one that falls at the end of a working day shows as that day, not the next). The risk to a due date compares them with the end of the due day, a calendar day. The thresholds are in working time too: slow needs at least 4 working hours; a cycle time change needs at least one working day.
- **What stays calendar time**: the window and the history period (`--history 12w` is 12 calendar weeks), the earlier windows of Compared with before (its line says `the last 24h of calendar time against …; cycle times in working time`), a done that lasted less than 24 hours (which does not count as a reopening), due dates and the time axis of the pictures (a stretch of the axis can hold no working time; the durations written on it are working time).
- **Public holidays are out of scope**: jiradiff does not know them, so a holiday on a working day counts as a working day. The outputs say "holidays not known".

### Scope

| Option | Meaning |
|---|---|
| `-b, --board <id\|name>` | The board's saved filter. It also maps statuses to board columns, so status changes show the column move. |
| `-F, --filter <id\|name>` | A saved filter (JQL), by id or name. |
| `-p, --project <key\|name>` | All issues in the project. |
| `-q, --jql <jql>` | Any JQL. |
| `-w, --where <jql>` | Extra JQL added to every scope, for example `"assignee = currentUser()"`. |
| `--view <name>` | A saved view from the config file (see below). |

Repeat an option or separate values with commas. `--jql` is never split at commas: repeat it for several scopes. `--where` takes one value (a repeated `--where` replaces the earlier one). The output has one section per scope. An issue that matches more than one scope shows in the first one only.

**Issues that joined or left a scope.** A scope's JQL is evaluated now by Jira. For example, a board filter `fixVersion = "Release 4.2"` stops matching an issue when someone moves the issue to another version. `jiradiff` therefore also searches the scope's projects for changed issues that do *not* match now. It then decides membership at the start and at the end of the window:

1. It rebuilds the issue's field values at both times from the changelog: project, issue type, status, status category, fix versions, affects versions, components, labels, priority, resolution, assignee, reporter, parent and key.
2. It evaluates the scope's JQL on those values (`=`, `!=`, `IN`, `NOT IN`, `IS EMPTY`, `IS NOT EMPTY`, `AND`, `OR`, `NOT`, `currentUser()`).
3. It trusts this result only when the same evaluation on today's values agrees with Jira's own answer.

An issue that was in the scope at the start and not at the end is `[LEFT]`. An existing issue that was not in the scope at the start and is at the end is `[JOINED]` (new issues are `[NEW]` instead). The output names the scope when the report has more than one.

When the JQL uses something the evaluator cannot handle (`openSprints()`, `WAS`, custom fields, ...), a fallback decides. The issue counts as left only if a field that the JQL uses changed in the window and, for boards, its status at the start was on a board column. The fallback never reports "joined".

### Fields

All fields that Jira keeps in its change history are available. Select them with `--fields` (show only these) and `--exclude` (hide these). Each one takes:

- field names or ids, with case and spaces ignored: `status`, `"Due date"`, `duedate`, `customfield_10020`, `cf[10020]`;
- globs: `"Date-In*"`;
- groups: `@workflow`, `@people`, `@dates`, `@content`, `@planning`, `@links`, `@time`, `@other`, and `@all` for every field;
- pseudo-fields: `created` (new issues), `comment` (comments are not in the changelog, so `jiradiff` reads them separately) `scope` (issues that joined or left a scope), `stalled` (the `stalled` attention rule, see below), `slow` (the flow verdicts: the `slow_for_column` rule and the cards that passed quickly; without it the history is not read) and `forecast` (the `due_date_at_risk` rule and the due dates of the flow section; it needs `slow` too).

`Rank`, `RemoteWorkItemLink`, `RemoteIssueLink` and `WorklogId` are hidden by default because they are frequent and rarely useful. Name one in `--fields`, or use `--all-fields`, to show it.

With a scope, `jiradiff fields` lists every field that changed there in the window (by default the last 24 hours), with its id, group, change and issue counts, and whether the current selection shows it. Without a scope, it lists every Jira field and marks those hidden by default. Use it to build your `--fields` and `--exclude` lists.

**Net change, not a log.** For each field, the output shows the value at the start and at the end of the window. When a value changed more than once, the path shows each step (`To Do → In Progress → Review`). A field that changed and then went back to its start value is hidden (`--show-reverted` shows it). Multi-value fields (links, versions, components, attachments, labels, sprints) show `+ added` and `− removed`. Long text fields (description, text areas) show the changed lines. `--log` lists every single change in time order instead.

**Bots.** `--ignore-bots` hides fields that only apps changed (Automation for Jira, Zendesk, Swarmia, ...). Bot changes stay in the replay, so start and end values stay correct. Status and resolution changes are always shown, because automation often moves work across the board.

### Risk summary

Every output opens with three lines that answer, from what the rest of the report already holds: are we at risk of delay, what is slow and where, and did anything change against the earlier windows.

```
At risk  1 overdue, 1 likely late, 1 at risk (of 5 open cards with a due date): ABC-111, ABC-112, ABC-115
Slow     3 slow for their column (2 in In Progress, 1 in Review): ABC-106, ABC-107, ABC-103; 1 stalled (named above)
Changed  against the earlier 24h windows: done fewer than usual (1; usual 6 to 7; the previous 24h was usual), started fewer than usual (0; usual 5 to 8; as in the previous 24h)
```

- **At risk**: the open cards with a due date that are overdue, likely late or at risk ([Due dates at risk](#due-dates-at-risk)), counted per risk, most at risk first. With none: `none overdue or at risk: 4 on track`.
- **Slow**: the cards slow for their column ([Slow for its column](#slow-for-its-column)) and the columns they are in, most first; the stalled cards; and the cards that became blocked or were flagged in the window. Each part names its own cards; a card already named in an earlier part is not named again (`(named above)`). It says where the time goes, not why.
- **Changed**: the measures of [Compared with before](#compared-with-before) beyond the range of the earlier windows, with the value, the usual range, and, when the comparison knows it, whether it is sudden (`the previous 24h was usual`) or ongoing (`as in the previous 24h`). They are about the scope, not cards, so this line names no keys.
- **Cards**: each part of a line names at most 3 cards, the worst first, then `and N more`; the attention list below has them all. In Markdown and HTML the keys link like the other keys (to the issue on the page, or to Jira on a brief page), and in HTML the line's label leads to its section (due dates, needs attention, compared with before) when the page has it.
- **No data**: a question that cannot be answered, wholly or in part, keeps its line and says so: `unknown (no history read)`, `unknown (no open card has a due date)`, `unknown (due dates are judged only for a window that ends now)`, `none overdue or at risk: 1 on track, 4 unknown`, `stalled not checked`, `not judged: cycle time (not enough history)`, `too few cards per 24h to show a drop`, `history cut at --history-max: open cards may be missing; raise --history-max`. Its level is then `unknown`. The line is never left out, so a missing line cannot read as "nothing to see". Without due dates the At risk line is unknown, not clear: nothing says those cards will be on time.
- **Cards not judged for slow**: a column that holds cards but has too few done cards to judge them, a card whose time in its column a gap in the changelog hides, and an in-progress card whose status is on no board column. With no slow card found: `no card stalled; none became blocked or flagged in the window; slow for their column: none in the judged columns; unknown in Blocked (not enough history)`, or `…: none among the judged cards; unknown for 1 card (gap in the changelog): ABC-700`. With slow cards, the unknown part follows them. The JSON has these cards in `flow[].unjudged` (`issueKey`, `reason` `changelog_gap` or `no_column`, `column`) and the cards per column in `flow[].columns[].openCards`.
- **A read that failed or was cut**: when a Jira read the report depends on failed or stopped at a limit (each also gives a warning), the line it touches says what is unknown and, where there is one, what to do: `stalled unknown (the read failed)`, `blocked or flagged in the window unknown (search cut at --max-issues; raise it)`, `blocked or flagged in the window unknown for cards that left the scope (the read failed)`, `unknown (the history read failed)`, `history cut at --history-max: open cards may be missing; raise --history-max`. What was found is still shown. With several scopes, it names the scope. The JSON has these reads in `reads` (absent when every read came back whole): per scope, `search` (the window read), `left` (the read for cards that left the scope), `stalled` and `history`, each `failed` or `truncated`. A read that fails outright otherwise (the window read, the board configuration, a changelog) stops the run with an error.
- **Blocked and flagged** are what happened in the window, as in the attention rules: the line says `none became blocked or flagged in the window`, not that no card is blocked now.
- **Nothing found**: only when all three questions were fully judged, found nothing, and every read came back whole do the three lines become one: `Risk  nothing at risk, slow, newly blocked or changed`.
- **Several scopes**: one summary for the report. Each card counts once, in its primary scope, as in the counts below it; the changes of Compared with before, and columns that could not be judged, name their scope; scopes that say the same thing share one part (`Team A, Team B: no notable change`). Slow cards are grouped by column name across boards.
- Every output has it: text (full and `--brief`), compact, split, unified, board, the viewer (at the top of the diff and the board), Markdown, HTML and the served page. JSON, the API and MCP have it as `summary.risk`: one entry per line, with `question` (`at_risk`, `slow`, `changed`, or `all` for the single line), `level` (`attention`, `change` for a change that cannot delay work, `ok`, `unknown`), `label`, `text` as printed, and `issueKeys`, every card the line counts, in order, once. Jira text in it is raw, as in the rest of the JSON.

### Needs attention

These rules mark a change for attention. `jiradiff rules` lists them.

| Code | Rule |
|---|---|
| `due_date_slipped` | A due date (or a date field named like due / deadline / target end / end date / release date) moved later |
| `due_date_removed` | A due date was cleared |
| `reopened` | Moved out of a Done status, or the resolution was cleared |
| `moved_back` | Moved to an earlier board column (without a board: an earlier status category) |
| `blocked` | Moved to a blocked or on-hold status, or got an "is blocked by" link |
| `flagged` | Flagged (impediment) |
| `priority_raised` | Priority went up |
| `unassigned` | Assignee removed from an issue that is not done |
| `new_high_priority` | New issue with one of the site's two highest priorities (on sites with three or more priorities) |
| `stalled` | In progress with no change and no comment for `--stalled-days` days (default 5) at the end of the window. Checked only when the window ends now |
| `slow_for_column` | In an in-progress column for much longer than the cards done there in the last `--history` (default 12 weeks). See below |
| `due_date_at_risk` | Open, with a due date that is over (overdue), or before the time half (likely late) or about 85% (at risk) of the comparable cards done in the last `--history` took. Checked only when the window ends now. See below |

The rules only look at the fields you selected. Due dates at risk come first in the list, most at risk first (overdue, likely late, at risk, then the earliest due day); then the change items, the slow cards and the stalled work.

**Stalled work.** The other rules look at what changed; `stalled` finds the cards that did not move. An issue is stalled when, at the end of the window:

- its status category is In Progress. This is the deciding fact on every scope: on a board, a card in a To Do or Done category status is never stalled, whichever column holds it;
- its last changelog entry (any field, by anyone, bots included), its last comment (written or edited) and its creation are all at least `--stalled-days` days old. A day is 24 hours, weekends included; under [working time](#working-time), the days are working days. Exactly 5 days counts. Since any activity counts, a bot that comments on or edits a card regularly keeps it from being flagged.

The message says how long, and since when the issue has been in its status, or on a board in its column: `No activity for 10d · 13d in column In Progress`. Stalled items come after the other attention items, longest first. Stalled issues that did not change in the window are listed too (with no changes), but are not counted in "issues changed"; the summary counts them as `stalled` and in "need attention". Printed output (text, Markdown, split, unified, compact, board) and HTML show the 20 longest per scope and then "and N more"; JSON and the interactive viewer (which scrolls) have all of them. The "Needs attention" heading counts every item, listed or not (the summary line's "need attention" counts issues). An issue that did not change is left out of the printed issues when every item it was listed for was trimmed, and stays when one is still listed (a stalled card beyond the 20 that is also due at risk among the 20 most at risk).

- `--stalled-days <n>` sets the days; `--stalled-days 0` turns the rule off. Also `stalledDays` in the config file or a view.
- The rule is the pseudo-field `stalled` (in `@workflow`): `--exclude stalled` hides it, and a `--fields` list hides it unless it names `stalled` or `@workflow`.

#### Slow for its column

`slow_for_column` compares a card's time in the column it is in at the end of the window with the cards that went through that column and were done in the history period (`--history`, default the 12 weeks before `--until`; see [Flow history](#flow-history)). Only columns that hold an in-progress status count; without a board, each status is a column.

- **The card's time** is its total in the column over all its visits since it was last reopened, so a card that bounces between Review and In Progress does not restart its clock. A done that lasted less than 24 hours (a card dragged to Done by mistake) does not count as a reopening.
- **Usual** is the middle half of the done cards' totals in that column (25th to 75th percentile). We show the typical time (the median) and the usual range, not the average: a few very long stays pull the average up, so most cards would look fast. The JSON also has the mean (`meanSeconds`).
- **Slow** means all of: above the 85th percentile, at least twice the median, and at least 4 hours. Judged only where at least 10 done cards give a usual time; otherwise the flow section says "not enough history". A card with a gap in its changelog is not judged.
- The message: `6d 4h in Review over 2 visits; usual 1d to 2d` ("over N visits" only for more than one). These items come after the change items and before the stalled ones, slowest first (by the ratio to the median, then by time). A slow card that did not change in the window is listed too (`T`, with no changes). Printed outputs and HTML show the 20 slowest per scope; JSON and the viewer have all.
- **A stalled card that is also slow** gets one item, the stalled one, with the usual time added. Its time is then the same total in the column: `No activity for 10d · 13d in column In Progress; usual 1d to 3d`.
- **Passed quickly** is not an attention item: a card that left an in-progress column for good in the window, below the 15th percentile of the done cards there, for example `ABC-108 Review in 3m; usual 1d to 2d`. A quick pass often means a skipped step, or a card moved on after the work was done elsewhere; the output says only how long it was there.
- **The flow section** (text, Markdown and HTML, below the attention list) gives, per scope, the usual time per in-progress column and the cards that passed quickly. It starts with [Compared with before](#compared-with-before), then one line, or two with quick passes; nothing without a history.
- These say how long, not why: reasons outside Jira (waiting for a review, people away) are not recorded.
- The verdicts are the pseudo-field `slow` (in `@workflow`), like `stalled`. `--history 0`, `--exclude slow`, or a `--fields` list without `slow` or `@workflow` turn them off, and the history is then not read.
- **Past windows** work: the times are replayed from the changelog at `--until`, and later moves do not count. The history read finds every card in progress at a past `--until` (it changed status since, or is still in progress). Limits: the history is read with the scope's JQL as it matches now, so a card that left the scope since is missing; and the stalled rule does not run for past windows, so a past slow card always has a `slow_for_column` item.
- It is checked only when the window ends now (the default `--until`). For a window in the past, a warning says it was not checked: Jira tells when an issue was last updated, not whether it was updated before `--until`.

#### Due dates at risk

Will a card make its due date? `due_date_at_risk` forecasts each open card with a due date from the same history, and says so when the due date is at risk. The forecast is the one `jiradiff explain` shows.

- **The forecast.** The comparable cards are those done in the history period that were still not done after as long in the card's column as this card has been there (a card in a to-do column: every card started in the period, timed from its start, as if this card started now). Their remaining times give the day by which half, and about 85%, of them were done. Comparable cards still open count as later than every done one, so the forecast errs late, never early. With fewer than 10 comparable cards it is rough: the column's median time left plus the medians of the columns after it, with twice that as the allowance. With fewer than 10 done cards, or too few comparable cards for a card already past its column's median, there is no forecast.
- **The due day** is a calendar day in the Jira profile's time zone (as Jira shows it to the API user, not `--tz`; a profile without a zone is read as UTC): done any time that day, up to midnight, is on time.
- **The risk**:
  - *overdue*: the due day is over;
  - *likely late*: it ends before half the comparable cards were done;
  - *at risk*: otherwise, it ends before about 85% of them were done;
  - *on track*: about 85% were done by the end of the due day;
  - *unknown*: comparable cards still open could put the 85% either side of the due day, there is no forecast, or the due date is not a calendar day.
- **Items** for overdue, likely late and at risk only, with the due phrase as the message: `due 27 Nov; half the comparable cards took until 28 Nov or later: likely late`, `due 29 Nov; half the comparable cards took until 28 Nov or later, the slowest of them until 2 Dec or later: at risk`, `due 24 Nov; overdue`. "Or later" when cards still open could only push the day later. A card with an item that did not change in the window is listed too (`D`, with no changes), and a done card never has one. Printed outputs (text, Markdown, split, unified, compact, board) and HTML show the 20 most at risk per scope and then "and N more overdue or at risk"; JSON and the viewer have all. Brief text and Markdown (`--brief`, and the MCP tool's `brief`), and the summary above the split, unified, compact and board views, fold them to one line per risk with the count and the first 5 keys: `Overdue (80)  ABC-900, ABC-930, ABC-960, ABC-910, ABC-940, and 75 more (JSON has all)`; the MCP tool's brief JSON keeps only `issueKey`, `risk`, `dueDate` and `message` in `flow[].due`.
- **In the flow section**, per scope, before the rest: `Due dates  5 open cards with a due date, forecast from the cards done in the last 12w`, then one line per group: overdue, likely late and at risk with each card's due phrase (5 per group, then "and N more"), then on track and unknown folded to their keys (10, then "and N more"). JSON has all. Nothing when no open card has a due date.
- **No forecast**: an open card whose status is on no board column has no forecast. It is *overdue* once its due day is over (`due 10 Nov; overdue`), and *unknown* before (`due 20 Dec; no forecast: risk unknown`), and counts like the other cards. The heading says how many have no forecast: `22 open cards with a due date, forecast from the cards done in the last 12w (1 without a forecast)`.
- **Each card once**, by its primary scope, from that scope's history, like the slow cards.
- It is the pseudo-field `forecast` (in `@workflow`): `--exclude forecast` turns it off. It needs the history and `slow`, so `--history 0` or `--exclude slow` turn it off too.
- **Only when the window ends now**: the due dates read are today's, and a past `--until` would judge them against a forecast of then. For a past window the flow section says `Due dates  judged only for a window that ends now` (JSON: `"dueJudged": false` on the scope's `flow[]` entry), when an open card of the scope has a due date.

#### Compared with before

Did things slow down suddenly? Per scope, the flow history also compares the report's window with earlier windows of the same length, so the answer needs no extra Jira request. It is part of the flow section: `--history 0` or leaving out the pseudo-field `slow` turns it off with the rest.

```
Compared with before  the last 24h against 11 earlier 24h windows at the same time of the week; usual = lowest to highest
Done  █▇▇███▇██▇▇ ▂  1 card; previous 24h: 5; usual 6 to 7: fewer than usual; the previous 24h was usual
No notable change  reopened 0 (usual 0) · moved back 1 (usual 0)
Not enough history  cycle time (1 done card with a known start; 5 needed)
```

- **The measures**, all from the changelogs and the cycle rule of [Slow for its column](#slow-for-its-column) (a done counts when it lasted 24 hours or is still done; a card's cycle begins at its last such done that a reopening followed):
  - **Done**: moves into done that count. A card done exactly at the window's end counts in that window, not the next.
  - **Cycle time**: the median, over the cards done in the window, of the time from the first move into an in-progress status in the cycle to the done. It needs 5 such cards in a window; a card with a gap in its changelog during the cycle is left out.
  - **Reopened**: moves out of done after a done that counts (a card dragged to Done for a minute and back is neither reopened nor moved back).
  - **Moved back**: moves to an earlier board column (without a board, an earlier status category), other than out of done.
  - **Started**: cycles whose first move into an in-progress status falls in the window.
  - **In progress at the end**: cards in an in-progress status at the window's end. The history read holds every card in progress at any time in the history (it changed status since, or is in progress now), so this is rebuilt exactly, except: a gap in a card's changelog around that time makes it unknown, and a history cut at `--history-max` may miss quiet cards, so it is then not judged.
- **The earlier windows**: for a window shorter than a week, the same window in each of the weeks before (a Monday against earlier Mondays, so weekends do not count as slow days); for a week or longer, the windows just before it, end to end. Only windows inside the history count; when the history was cut at `--history-max`, only those after the oldest update it kept (every card left out was last updated before that, so later windows are complete). The **previous** window, the one just before, is shown for reference and judged the same way against its own earlier windows.
- **The verdict**: *higher* or *lower* than usual only when the value lies beyond the whole range (lowest to highest) of the earlier windows by at least a minimum change: 3 cards for the counts; for cycle time, the larger of 1 day and a quarter of the earlier windows' median. In the example, done 1 is 5 below the lowest earlier day (6), so it is flagged; 4 would not be. Anything else is *usual* ("no notable change"). This keeps small numbers and changes within the range seen before quiet, but it is not a guarantee: on a team whose pace did not change, a value beyond every earlier window by that much still happens by chance now and then (in a simulation of steady work, about 1 to 4% of windows per measure and direction, more for large counts). Read a single flag as "look", not as proof. With only 6 earlier windows a chance flag is about twice as likely as with 11 (the value has to beat 6 windows instead of 11). And no flag is no proof of no change either: on small daily counts even a halving usually stays within the range, so a 7-day window (`--since 7d`) answers "did we slow down" better than a 24-hour one. When done or started could not have been flagged lower at all (the lowest earlier window is under 3), the output says so instead of "no notable change": `Too few to show a drop  done 1 (usual 0 to 4) · started 0 (usual 0 to 3): too few cards per 24h to show a drop; compare 7d for a trend` (in the JSON, `tooFewToShowDrop: true` on the measure). *Not enough history* when fewer than 6 earlier windows have a value, the window is shorter than a day, or the history does not reach back to it; the line then says how long a `--history` would give 6 windows. With the default 12 weeks, windows of 2 weeks or more never get a verdict: a 14-day window needs `--history 14w`, a 4-week one `--history 28w`. The line says what changed, never why.
- **Order**: changes that can delay work first (fewer done, longer cycle time, more reopened, moved back or in progress), then other changes, each with a trend strip of up to 24 earlier windows and this one; the rest is folded into one line. With nothing to flag it is one line.
- **Not an attention item**: the "needs attention" list is about cards (each item has an issue key), so a scope-level change stays in this section, which comes first in the flow section. Agents read `flow[].compare.measures[]` (`attention: true` for the ones that matter).
- A card in two scopes counts in its primary scope only, as in the flow section.
- **Limits**: the counts see only the moves the changelogs record, so a gap in a changelog hides moves (and makes a cycle time or the status at a window's end unknown). The history is read with the scope's JQL as it matches now, so cards that have left the scope since are missing from the earlier windows, which can make the past look quieter than it was.

##### Rework

Reopened and Moved back above count moves for the whole scope. **Rework** follows them, per column and as shares, with the cards behind them:

```
Rework  moved back or reopened, against 11 earlier windows
Back from Review  5 of 6 that left (83%): ABC-103, ABC-2001, ABC-2002, ABC-2003, ABC-2004; usual 0% to 17%: more than usual
Reopened  1 of 4 done or reopened (25%): ABC-930; usual 0% to 20%: no notable change
```

- **Back**: a status change to an earlier column in the board's column order. A change between two statuses of one column is no move; a change to or from a status on no column is left out. Without a board there is no column order, so only the reopened share is given.
- **The columns**: every board column except to-do columns (all statuses in the To Do category: going back from there is not rework) and done columns (all Done: the reopened share covers them). A move out of a Done status is a reopening, or the end of a done shorter than 24 hours, never a move back.
- **The share of a column**: the cards with a move back out of it in the window, of the cards that left it for another column in the window, in either direction. A card that bounces several times counts once (`ABC-1 ×2` says how often; JSON has each card's `moves` and the columns it went back `to`).
- **Reopened**: the cards reopened in the window (out of a done that counts: it lasted 24 hours or is still done, at any earlier time), of the cards done (such a done) or reopened in the window, each card once. These are the cards behind the Reopened count above.
- **The verdict**, against the same share in the earlier windows of Compared with before that have a card leaving the column (a card done or reopened): *more* than usual when the window has at least 3 cards more than the highest earlier share would give on its cards (5 of 6 against at most 17%: 5 − 1 = 4), *fewer* when at least 3 fewer than the lowest would; else no notable change. Not enough history with fewer than 6 such windows, or when Compared with before has none. On a steady board a share is still flagged now and then by chance: a few percent of windows per direction in simulations, up to about 5% on busy boards (7-day windows, 15 cards a day, a fifth of them reopened). The rule is strict, so a rise is seldom caught in a 24-hour window on a small board: with 5 cards a day and moves back from Review doubled from 20% to 40%, under 1% of 24-hour windows and about half of 7-day windows were flagged. Use `--since 7d` for this question.
- **Shown**: only the columns with a move back or a verdict (more first, then fewer, then the larger share; at most 3, then "and N more columns"), and reopened when a card was reopened or it has a verdict. With none, one line: `...: none (no card moved back; 0 of 5 done cards reopened)`. Every output that shows Compared with before shows it (text, brief, Markdown, the board, split and unified views, the viewer, HTML and the served page, MCP text); JSON has every judged column in `flow[].rework` (`columns[]`, `reopened`, and the earlier windows' counts in `earlier[]`).
- **Gaps**: a gap in a card's changelog that may hide a move makes that window unknown: an earlier window is then left out of the usual range, and for this window the line names the cards (`unknown in the last 24h: a gap in the changelog of ABC-5 may hide moves`). A gap in any card's changelog makes the whole Rework window unknown, while Moved back above still shows its count of the moves recorded. Working days and hours change no count.

##### Unplanned work

Is work arriving that nobody planned? **Unplanned** follows Rework with one line: of the cards started in the window, those started within a day of their creation, against the same share in the earlier windows.

```
Unplanned  3 of 6 started within a day of creation (50%): ABC-3001, ABC-3002, ABC-3003; usual 25% to 40%: no notable change
```

- **Started**: a card's first move into an In Progress category status in a cycle, as Started in Compared with before (a card reopened after a done that counts starts again). The share's "of" counts each card once in the window, while Started counts cycle starts, so a card started twice in a 7-day window is 2 in Started and 1 here.
- **A candidate**: a card whose first move ever into an In Progress status (or its creation in one) falls in the window, at most a day after its creation. So it was created in the window or in the day before it, and never waited a day in the backlog. Under [working time](#working-time) the day is one working day, so a card created on Friday evening and started on Monday morning counts. Why a day and not "the same window": the same rule then holds for a 24-hour and a 7-day window (a card created on Monday and started on Friday waited four days: planned, at least loosely), and counting a card by its start keeps the candidates a part of the cards started, with no card lost at a window's edge.
- **The verdict**: Rework's rule, against the earlier windows of Compared with before that had a card started: *more* than usual when the window has at least 3 cards more than the highest earlier share would give on its starts, *fewer* when at least 3 fewer than the lowest would, else no notable change; not enough history with fewer than 6 such windows. More than usual is in the attention tone.
- **False flags**: in a simulation of a steady board (cards started at random, 3, 5 or 15 a day; a fixed share of them new, 20% or 50%, the rest created 2 to 22 days before their start; mulberry32, 1000 boards per case; `bun test/sim-unplanned.ts`, not part of the suite), a 24-hour window was flagged by chance in at most 0.2% of windows per direction; a 7-day window in 0.1 to 0.9% with 3 or 5 starts a day and 2.0 to 3.1% with 15 a day. The strict rule also misses real change on small boards: with 5 starts a day and the share doubled from 20% to 40%, 0.2% of 24-hour windows and 52% of 7-day windows were flagged (15 a day: 11% and 99%). Use `--since 7d` for this question.
- **Unknown**: a gap in a card's changelog that may hide a start makes the window unknown (`unknown in the last 24h: a gap in the changelog of ABC-5 may hide a start`), and an earlier window with one is left out of the usual range. So does a gap before the window when the card's first move into In Progress that the changelog shows is in the window, within a day of its creation: the gap may hide an earlier start, so whether it is a candidate is unknown. Without a history there is no line, as for the rest of the flow section. Cards that left the scope are missing from the history, as for Compared with before.
- **Shown** in every output that shows Rework, but not when no card started in the window (Compared with before already says `started 0`). JSON always has it in `flow[].unplanned`: `count`, `of`, `share`, `usual`, `verdict`, `attention`, `reason`, `text`, `withinSeconds`, `gapCards`, the earlier windows' `count` and `of` in `earlier[]`, and every candidate in `cards[]` with its evidence (below).
- It says what the changelog shows. Whether a card was really unplanned is a judgement the changelog cannot make; the [MCP tool `jira_unplanned`](#unplanned-work-candidates-for-an-agent-to-judge) hands the candidates to an agent for it.

### Config file and saved views

`jiradiff` reads the first of `./jiradiff.json` and `~/.config/jiradiff/config.json` (`$XDG_CONFIG_HOME/jiradiff/config.json` when that is set) that exists, or `--config <path>`. See [`jiradiff.example.json`](jiradiff.example.json).

```json
{
  "timezone": "Europe/London",
  "exclude": ["Date-In*"],
  "defaultView": "daily",
  "views": {
    "daily": { "boards": [42, "Platform Kanban"], "projects": ["SUP"] },
    "weekly": { "boards": [42], "since": "monday", "fields": ["@workflow", "@people", "@dates"], "ignoreBots": true }
  }
}
```

- `jiradiff` with no scope uses `defaultView`.
- `jiradiff --view weekly` uses that view.
- Options on the command line override the view. A scope on the command line replaces the view's boards, filters, projects and JQL, but the view's `where` is kept unless `--where` is given. `exclude` lists add up (top level, view and `--exclude`).
- Top-level `exclude` applies to every run.

| Key | Where | Same as |
|---|---|---|
| `timezone` | top level | `--tz` |
| `workingDays`, `workingHours`, `workingTimezone` | top level or in a view | `--working-days`, `--working-hours`, `--working-tz` |
| `theme` | top level | `--theme` |
| `defaultView` | top level | the view used when no scope is given |
| `exclude`, `ignoreBots`, `display` | top level or in a view | `--exclude`, `--ignore-bots`, `--display` |
| `boards`, `filters`, `projects`, `jql` (one or a list), `where` | in a view | `--board`, `--filter`, `--project`, `--jql`, `--where` |
| `fields`, `since`, `until` | in a view | `--fields`, `--since`, `--until` |
| `mode` (`"net"` or `"log"`) | in a view | `--log` |
| `stalledDays` | top level or in a view | `--stalled-days` |
| `history` (e.g. `"12w"`, or `0`) | top level or in a view | `--history` |

## Explain a card: `jiradiff explain`

`jiradiff explain KEY [scope] [--until <time>] [--history <d>] [-o visual|text|json]` tells where one card's time went in its current cycle, from its full changelog, against the usual time per column on its scope (from the [flow history](#flow-history)). It says what Jira recorded, with when and who, and what it cannot tell; it does not say why.

```
$ jiradiff explain APP-311 -b 42
card APP-311 | Checkout fails on retry | Bug | High | assignee Sam Lee
scope board:42 Team Board | asof 2026-11-28T09:00Z | baseline 12w, 418 cards
now Review since 2026-11-23T09:00Z (5d 0h) moved by Sam Lee
started 2026-11-13T12:00Z by Sam Lee | elapsed 14d 21h | due 2026-12-01
verdict slow | Review 9d 2h over 2 visits vs usual 1d 5h-1d 16h, p85 1d 18h, n=64
main flagged 8d 4h = 54% of elapsed (conditions overlap; shares can exceed 100%)
stays: column | visits | total | share | usual p25-p75 | verdict
  To Do | 1 | 0d 2h | - | - | -
  In Progress | 2 | 5d 18h | 38% | 2d 22h-4d 18h | usual
  Review | 2 | 9d 2h | 61% | 1d 5h-1d 16h | slow
conditions: kind | total | share | from-to | who (conditions overlap; shares can exceed 100%)
  flagged | 8d 4h | 54% | 2026-11-18T10:00Z-2026-11-26T14:00Z | set by Jo Park; cleared by Jo Park
  blocked_link APP-290 | 6d 0h | 40% | 2026-11-22T09:00Z-now | added by Sam Lee
  unassigned | 0d 13h | 3% | created-2026-11-14T01:00Z | assigned by Jo Park
moves_back 1: at | from->to | who
  2026-11-21T16:30Z | Review->In Progress | moved by Alex Kim
last_activity 2026-11-26T15:00Z comment by Jo Park (1d 18h ago)
unknown blocker APP-290 status not read; reasons outside Jira not recorded
```

**Which format.** On a terminal, `jiradiff explain` draws the picture for people (`-o visual`, below). In a pipe, and with `-o text`, it prints the text for agents shown here, byte for byte the same in both cases; scripts and agents should pass `-o text` (or `-o json`) so a pseudo-terminal does not change the output. `-o visual` in a pipe draws without colour.

The text is the format for agents (and readable in a terminal): the lines always come in this order, as `key value` pairs and `|` columns, times in UTC to the minute, durations in `d` and `h` (minutes only under an hour: `0d 0h 3m`), shares in whole percent rounded down (so a printed 40% always meets the 40% rule). Each "who" names the person who made the change: `set by`, `cleared by`, `added by`, `removed by`, `moved by`, `assigned by` (who assigned the card, not to whom); the people of one period are separated by `; `, and several periods of one condition by ` + ` in its `from-to` and `who` columns. `created` is a period that held from the card's creation, `now` one that still holds. A total that a changelog gap makes a lower bound reads `>=`. When the card entered its status later than its column (a move between statuses of one column), the `now` line gives both: `now Blocked since … (1d 0h) moved by Jo Park | column In Progress since … (5d 0h) moved by Sam Lee`. Text from Jira (summaries, names, statuses) is cleaned of escape sequences, control characters, `|` and line breaks, so it cannot add or break lines.

- **Cycle.** Only the card's current cycle counts: since its creation, or since the last done (of at least 24 hours) that a reopening followed; that stay in Done belongs to the cycle before and is not listed. `started` is its first entry into an in-progress column in the cycle; `elapsed` runs from there to the done, or to `--until`. A card not started counts from the cycle's start.
- **Columns.** Each column's total over all visits in the cycle, its share of the elapsed time, the usual range (25th to 75th percentile of the scope's done cards) and the verdict: `slow` (above the 85th percentile, at least twice the median and at least 4 hours), `fast`, `usual`, or `unknown` (fewer than 10 done cards, or a gap). Columns that are not in progress (To Do, Done) are not judged. The `verdict` line names the slowest judged column, else the current one.
- **Conditions,** rebuilt from the changelog with the same rules as [needs attention](#needs-attention): `flagged` (the Flagged field set), `blocked_status` (a status whose name contains block, on hold or impediment), `blocked_link` with the blocking key (an "is blocked by" link present), `unassigned`. With more than one blocker, a row `blocked_link (any)` adds the time while any of them was linked; the main-condition rule uses it instead of the single blockers. Totals count only the elapsed time, and a condition with none of it is not listed. **Conditions overlap, so their shares can add up to more than 100%.**
- **Main.** The largest condition is named only when it covers at least 40% of the elapsed time ("8d 4h of 14d 21h were while flagged"); otherwise `main none | no single condition; most time in <column>`.
- **Working time.** Under [working time](#working-time) a line follows `scope`: `clock working mon,tue,wed,thu,fri 09:00-17:00 Europe/London | 1d = 8h (durations and shares in working time; holidays not known)`, and every duration and share is working time; in the JSON, `clock` as in the diff.
- **Unknown.** Always "reasons outside Jira not recorded"; the blocker's status (not read); changelog gaps; columns without enough history.

Finding the card: the window read and the history read (`--history`, default `12w`; the stalled read is skipped) usually hold it, and then one search reads its comments and checks that it is in the scope. A card that neither read found costs one search and its changelog. A key that does not exist, or a card outside the scope, is an error that says which.

`-o json` gives the same as JSON (`schemaVersion: 1`; times ISO 8601 with the offset of `timezone`, durations in whole seconds, shares as fractions rounded down to 3 decimals). The timeline fields (`spans`, `span`) are there for drawing:

```jsonc
{
  "schemaVersion": 1, "timezone": "Europe/London",
  "key": "APP-311", "id": "10311", "url": "...", "summary": "...", "issueType": "Bug", "priority": "High",
  "assignee": "Sam Lee", "dueDate": "2026-12-01", "scopeId": "board:42", "scopeLabel": "Team Board", "asof": "...",
  "baseline": { "since": "...", "until": "...", "cards": 418, "truncated": false, "minCards": 10 },
  "now": { "status": "Review", "statusSince": "...", "statusSeconds": 432000, "statusBy": "Sam Lee",   // entered the status
           "column": "Review", "columnSince": "...", "columnSeconds": 432000, "columnBy": "Sam Lee" }, // entered the column (unbroken)
  "cycle": { "from": "...", "reopenedAt": null, "reopenedBy": null, "startedAt": "...", "startedBy": "Sam Lee",
             "doneAt": null, "elapsedFrom": "...", "elapsedSeconds": 1285200 },   // shares are of elapsedSeconds
  "verdict": { "column": "Review", "kind": "slow" },                              // or null
  "main": { "kind": "condition", "condition": "flagged", "seconds": 705600, "share": 0.549 },  // "blocker", or "any": true for the union
       // or { "kind": "column", "column": "Review", "seconds": ..., "share": ... }, or null
  "columns": [{ "column": "Review", "visits": 2, "seconds": 786480, "complete": true, "open": true, "share": 0.612,
                "verdict": "slow", "ratio": 6.2,                                   // verdict null: not an in-progress column
                "usual": { "n": 64, "p25Seconds": 104400, "medianSeconds": 126000, "p75Seconds": 144000, "p85Seconds": 151200 },
                "spans": [["...", "..."], ["...", "..."]] }],                      // each visit: entered, left (or asof)
  "conditions": [{ "kind": "blocked_link", "blocker": "APP-290", "seconds": 518400, "share": 0.403,   // the union row: "any": true, no "blocker"
                   "periods": [{ "setAt": "...", "clearedAt": null, "setBy": "Sam Lee", "clearedBy": null,
                                 "span": ["...", "..."], "seconds": 518400 }] }],  // setAt null: since creation; clearedAt null: still holds
                                                                                   // blocked_status periods also have "status"
  "movesBack": [{ "at": "...", "from": "Review", "to": "In Progress", "by": "Alex Kim" }],
  "lastActivity": { "at": "...", "kind": "comment", "by": "Jo Park", "secondsAgo": 151200 },  // kind change (with "fields"), comment or created
  "unknown": ["blocker APP-290 status not read", "reasons outside Jira not recorded"],
  "warnings": []
}
```

### The picture: where the time went

`-o visual` (the default on a terminal; `--width`, `--color`, `--theme light` and `NO_COLOR` apply) draws the same explanation, in times of your time zone:

```
Where the time went  Fri 13 Nov → Sat 28 Nov 09:00 · 1 cell = 12h · UTC
                    14 Nov        21 Nov
To Do              ·                                            2h 50m
In Progress        ▓▓▓▓▓▓▓▓         ◀▓▓                         5d 18h  38%
Review                     █████████   ██████████                9d 2h  61% slow
Flagged                      ━━━━━━━━━━━━━━━━                    8d 4h  54%
Blocked by APP-290                   ━━━━━━━━━━━━                   6d  40%
Unassigned         ━                                               13h   3%
                   ◀ moved back Sat 21 Nov 16:30: Review → In Progress by Alex
                     Kim
Heat = share of the elapsed time: ░ <10% ▒ <25% ▓ <50% █ 50%+
· not in progress (To Do, Done)
◀ moved back · ━ while the condition held

Path
  To Do 2h 50m → In Progress 4d 2h → Review 4d 2h ◀ In Progress 1d 16h
  → Review 5d (now)

Total per column against the usual  [ ] middle half of done cards
In Progress        ▓▓▓▓▓▓▓▓▓▓▓▓▓[▓▓▓▓▓▓▓]▓▓▓▓                   5d 18h 1.5×
                   2 visits · usual 2d 22h–4d 18h, 85% within 5d 2h (12 cards)
Review             ██████[█]████████████████████████████████     9d 2h 6.2× slow
```

- **Timeline.** One row per column (board order), one time axis from the start of the cycle to `--until`, in cells of a round span (`1 cell = 12h`) chosen to fit the width; the heading names the time zone. A reopened card's axis starts at the reopening, and a done card's axis ends shortly after it was done; the lines below the heading say so. Each visit is a bar where it happened, so a step up is a move back (`◀`, at most one per cell and never over a bar; the first three are listed below the rows with who moved it, then how many more). A visit shorter than a cell still gets one cell. Time in no known column (a changelog gap, or a status on no board column) is a row `Not recorded` of `?`.
- **Heat.** A column's colour (or, without 256 colours, its glyph `░ ▒ ▓ █`) is its share of the elapsed time: below 10%, 25%, 50%, and 50% or more. Columns that are not in progress (To Do, Done) are grey (`·`). `slow` and `fast` are the verdicts of the text.
- **Conditions** are bands `━` on the same axis, with their total and share; they overlap.
- **Path** lists the visits in time order with their lengths; a path of more than 12 visits shows the first and last six.
- **Against the usual.** Each judged column's total on a duration scale, with the usual range (25th to 75th percentile of done cards) in brackets and the total as a multiple of the median (`6.2×`).
- Below: the main condition ("8d 4h of the 14d 21h elapsed were while flagged (54%)"), never a cause; with a forecast (`src/forecast.ts`, the same as the `forecast` and `due_risk` lines of the text), its sentence and the risk to the due date, which ends in words ("at risk"; a label on the web page): overdue and likely late in the strongest colour, at risk in a milder one, on track and unknown plain; a card without a forecast (done, or in no known column) shows neither; the last activity; what Jira cannot tell. A card with no column moves, or no stay in a column, says so.

It is drawn for 60 to 160 columns.

Limits: Flagged, blocked links and the assignee are known only from their changes. A flag or link set when the card was created, without a changelog entry, is not seen. The link text "is blocked by" is Jira's default; a site with other link names finds no `blocked_link`. Without a board, columns are statuses and a move back is a move to an earlier status category.

## Cards per column: `jiradiff flow`

`jiradiff flow [scope] [--until <time>] [--history <d>] [-o visual|text|json]` shows where work piles up, with no WIP limit needed in Jira. From the [flow history](#flow-history) it already reads (no other Jira request), it rebuilds per scope and per day the cards in each board column at the end of the day, and the cards that arrived in and left each column. Days end at midnight in `--tz` (default: the API user's Jira profile zone). It says what Jira recorded, never why.

```
$ jiradiff flow -b 42 -o text
flow board:42 Team Board | asof 2026-11-26T21:00Z | days 2026-09-04..2026-11-26 (84, each to midnight Europe/London; the last to asof) | cards 150
note cards in the scope now: cards that left it are missing from the past
note To Do, Done: arrivals and departures only (cards that sat in a To Do or Done status since before the history are not read)
weeks 12 ending 2026-09-10 2026-09-17 2026-09-24 2026-10-01 2026-10-08 2026-10-15 2026-10-22 2026-10-29 2026-11-05 2026-11-12 2026-11-19 2026-11-26
columns: column | now | end of each week | arrived per week | left per week
  To Do | - | - | 13 9 11 10 13 ? 13 9 9 10 9 9 | 10 13 8 13 9 ? 10 10 9 10 11 8
  In Progress | 2 | 1 2 3 3 3 5 6 4 3 2 4 2 | 10 13 8 13 9 ? 10 10 9 10 11 8 | 16 12 7 13 9 ? 9 12 10 11 9 10
  Review | 10 | 4 3 1 2 1 1 1 0 1 8 9 10 | 16 12 7 13 9 ? 9 12 10 11 9 10 | 12 13 9 12 10 ? 9 13 9 4 8 9
  Done | - | - | 12 13 9 12 10 ? 9 13 9 4 8 9 | 0 0 0 0 0 ? 0 0 0 0 0 0
unknown counts unknown 2026-10-09 to 2026-10-12 (changelog gap: ABC-3999)
unknown arrivals and departures unknown 2026-10-09 to 2026-10-13 (changelog gap: ABC-3999)
finding above_usual attention | Review | now 10 cards; usual 0 to 3 (10th to 95th percentile of 59 days, 2026-09-04 to 2026-11-05, before the last 21): above usual by 7
finding grew | Review | grew most: a mean of 2.4 cards at the end of each day in the first week (2026-09-04 to 2026-09-10), 7.3 in the last week (2026-11-20 to 2026-11-26), +4.9: not notable (the last week is not above the highest count of the days before it, 10)
finding usual | In Progress | now 2 cards; usual 2 to 5 (10th to 95th percentile of 59 days, 2026-09-04 to 2026-11-05, before the last 21): within or near the usual range
```

- **Which columns get counts.** Only columns whose statuses are all in progress (category "In Progress"). The history read holds every card in progress and every card whose status changed in the period, so those counts are complete. A card that sat in a To Do or Done status since before the history began is not read, so To Do and Done columns (and a column that mixes such statuses with in-progress ones) get their arrivals and departures only: for Done, the cards finished per day; a cumulative Done would dwarf the rest anyway. Without a board, each status is a column, To Do statuses first.
- **A day** runs from midnight to midnight; a move at exactly midnight belongs to the day it ends. The first day is the first whole day after the history's start; the last ends at `--until` (today so far). A card created into a column arrives there; a move between two statuses of one column is no move. Each known day's count is the day before plus arrivals minus departures.
- **Unknown, never guessed.** A gap in a card's changelog (a change that leaves a status the previous one did not enter) makes the counts unknown while it hides the card's status, and the arrivals and departures unknown on the days it spans. A history cut at `--history-max` makes every count unknown (a card left out may sit in progress) and the moves unknown before the oldest kept update. Unknown days are `?` in the text and the terminal, grey on the page, `null` in the JSON, and listed with the cards.
- **What is missing.** The history is read with the scope's JQL as it matches now: cards that left the scope are missing from the past. When that JQL filters on `status`, `statusCategory` or `resolution`, a warning says past counts may be too low, as cards that moved on no longer match it. A card in two scopes is counted in the first (its primary scope); the second says how many, and names its columns that lack them.
- **Findings**, attention first, each with its evidence:
  - **Grew most:** the in-progress column whose mean count over the last 7 days rose most against the first 7 days of the period (each week needs 4 known days). Flagged only at +3 cards or more, +50% or more, **and** a last-week mean above the highest end-of-day count of the column before the last 7 days (at least 14 known days; with fewer, it is named but not flagged), as "Compared with before" flags only values beyond the range of earlier windows. So a column that swung this high before does not alarm, and a pile-up older than a week is left to the next two findings.
  - **More in than out:** an in-progress column where more cards arrived than left on each of the last 5 or more days with moves, up to the last day; days without moves are skipped, and a day where departures kept up, or an unknown day, ends the run. Always flagged; such a run adds at least 5 cards.
  - **Now against usual:** each counted column's count now against its usual range, the 10th to 95th percentile of its end-of-day counts on the days before the last 21 when at least 14 known days remain there (so a pile-up of the last weeks does not raise its own range), else before the last 7 (at least 14 known days). The finding names the period. Above or below only by 3 cards or more beyond the range, so small columns do not alarm; only above is flagged.
  - **How often they fire.** In a simulation of steady boards (cards arriving at random, random stays), about 1% of boards got a flag at 1 card a day and 3 to 4% at 3 cards a day. When the cards that entered Review in the last 3 weeks stayed there 4 times as long, Review was flagged on about half of the boards at 1 card a day and nearly all at 3. Read a flag as "look", and no flag as no proof that nothing changed.
- **Text for agents** (`-o text`; the default in a pipe): the lines always come in this order: `flow` (scope, `asof` in UTC, the days with their zone, cards), `note` lines (what the chart cannot show), `weeks` (7-day weeks counted back from the last day, by end date; the first may be shorter), one line per column with the count now, the count at the end of each week, and the arrivals and departures per week (`?` unknown, `-` not kept), `unknown` runs, and `finding` lines (`kind [attention] | column | evidence`). Jira text is cleaned as in `explain`.
- **`-o json`** (`schemaVersion: 1`) has the daily series: per scope `days` (`date`, `start`, `end` with the zone's offset, `partial`), per column `counted`, `startCount` and the arrays `counts`, `arrived`, `left` (one entry per day, `null` unknown), `unknown` runs, `findings` with dates, `notes`, and the thresholds as `rules`.
- **The picture** (`-o visual`, the default on a terminal; `--width`, `--color`, `--theme light` and `NO_COLOR` apply): one row of bars per in-progress column on one shared scale, two lines high, a cell per day (or per few days, to fit 60 to 160 columns), with the count now and the usual range at the right and `▲ above` when flagged; then a row of arrivals per day for To Do and Done; then the findings. `·` is none, `?` unknown, so it reads without colour.

On `jiradiff serve` the page is `/flow` (linked from the report's flow section), the JSON `/api/flow` (`format=text` for the text), and MCP has `jira_flow`. The daily report's text and Markdown point to it in one line.

## Weekly summary: `jiradiff weekly`

`jiradiff weekly [scope] [--until <time>] [-o markdown|text|json|html]` puts the last 7 days on one page for a staff meeting: what finished, what is slow, stalled or at risk of missing its due date, and how the week compares with the weeks before. It is made from the report of those 7 days with its history (the same Jira requests as `jiradiff -b 42 --since 7d`, no more) and adds no analysis of its own: every line is a part of that report. The 7 days end at `--until` (default now); `--since` is refused. Markdown is the default, to paste into a document or a chat (here from the test sample; keys link to Jira):

```markdown
# Weekly summary: Team board (board 1)

_Thu 19 Nov 2026 12:00 → Thu 26 Nov 2026 12:00 (7d to now, Europe/London)_

**At risk:** 1 overdue (of 5 open cards with a due date): ABC-111  
**Slow:** 3 slow for their column (2 in In Progress, 1 in Review): ABC-106, ABC-107, ABC-103; 1 stalled (named above)  
**Changed:** against the earlier 7d windows: done fewer than usual (31; usual 38 to 57; the previous 7d was usual), moved back more than usual (8; usual 2 to 3; the previous 7d was usual), started fewer than usual (29; usual 41 to 55; the previous 7d was usual)  

## Finished: 2 cards

_Finished counts cards that ended the week done; Done below counts every move into done._

- ABC-108 Bump the logging library to 2.4 (Cara Diaz)
- ABC-104 Update the onboarding emails (Ann)

## Slow, stalled or at risk of missing its due date

**Due date at risk (1)**

- ABC-111 due 24 Nov; overdue — Renew the payment provider certificate (Bob Ray)

**Slow for its column (2, and 1 more under Stalled)**

- ABC-107 6d 4h in Review over 2 visits; usual 8h to 1d — Retry failed payment webhooks (Ann Lee)
- ABC-103 4d 20h in In Progress over 2 visits; usual 16h to 2d — Move billing jobs to the new queue (Unassigned)

**Stalled (1)**

- ABC-106 No activity for 10d · 13d in column In Progress; usual 16h to 2d — Migrate the audit log to the new storage cluster (Dan Moss)

## Compared with the weeks before

_the last 7d against the 11 7d windows before it; usual = lowest to highest_

- ⚠ **Done:** 31 cards; previous 7d: 42; usual 38 to 57: fewer than usual; the previous 7d was usual
- **Started:** 29; previous 7d: 43; usual 41 to 55: fewer than usual; the previous 7d was usual
- ⚠ **Moved back:** 8; previous 7d: 2; usual 2 to 3: more than usual; the previous 7d was usual
- **Reopened:** 0; previous 7d: 0; usual 0: no notable change
- **Cycle time:** median 2d; previous 7d: 2d; usual 2d: no notable change
- **In progress at the end:** 11 cards; previous 7d: 13; usual 11 to 18: no notable change
- **Rework:** moved back or reopened, against 11 earlier windows
  - ⚠ **Back from Review:** 8 of 37 that left (22%): ABC-103, ABC-107, ABC-1011, ABC-1026, ABC-2001, and 3 more; usual 4% to 7%: more than usual
```

- **The period** and its time zone come first ("to now" when the week ends now), then the [risk summary](#risk-summary) as every output has it, so a question that could not be judged keeps its `unknown` line and reason.
- **Finished**: the cards moved to done in the 7 days (net, as the report's "done" count), 10 at most, then "and N more". This can differ from Done in the comparison, which counts every move into done that counts, from the history (a card done twice counts twice). A line under the heading says so. A window search cut at `--max-issues`, or a cut or failed read for cards that left the scope, makes it "at least", and with no card found "None found in the cards read (the window search was cut)", never a plain none.
- **Slow, stalled or at risk**: the attention items of those rules ([Due dates at risk](#due-dates-at-risk), [Slow for its column](#slow-for-its-column), stalled), worst first, 5 per group, each with its message as the evidence. A slow card that is also stalled is listed under Stalled, and the slow group's heading counts it (`Slow for its column (2, and 1 more under Stalled)`). "None found" only when due dates, slow and stalled were fully judged (the At risk and Slow lines, a history for every scope, the stalled rule on) and every read came back whole; otherwise a line says that not everything could be judged. The page's count tiles show `?`, not 0, for a question not fully judged.
- **Compared with the weeks before**: [Compared with before](#compared-with-before) for the 7-day window against the 7-day windows before it, every measure in a fixed order (done, started, moved back, reopened, cycle time, in progress) with the previous week and the usual range, then [Rework](#rework). ⚠ marks a change that can delay work.
- **Not known**: the Jira reads that failed or were cut, in words, and the warnings.
- It says what the data shows, never why, and gives no advice.
- `-o text` (MCP `jira_weekly`'s default, `/api/weekly` on `jiradiff serve`) is compact text for agents: a fixed line order (`weekly`, `risk`, `finished`, `watch`, `compare`, `rework`, `unknown`, `warning`), `|` columns, no colour. `-o json` (`schemaVersion: 1`, `format=json`) has every card and each measure's numbers; `-o html` is the page `/weekly` shows.

## Blocked time by cause: `jiradiff blocked`

`jiradiff blocked [scope] [--until <time>] [--history <d>] [-o visual|text|json]` adds up what cost the board the most time over the [flow history](#flow-history) (default the last 12 weeks): per blocking issue, flags, and waiting statuses. It says what Jira recorded, "while", never "because".

```
$ jiradiff blocked -b 42 -o text
blocked board:42 Team board | asof 2026-11-26T17:00Z | period 2026-09-03T17:00Z..2026-11-26T17:00Z (12w) | cards 12 | unit card-days, 1d = 24h
note counted: a card's time from its move into an In Progress status to its next move into Done, within the period
note lines overlap (a card flagged in a Blocked status is in both); the total counts each card's time once
note cards in the scope now: cards that left it, and cards that sat all period in a To Do status, are not read
total 174 card-days while 10 cards were linked as blocked by an open issue, flagged or in a waiting status (each card's time counted once), of 350 card-days of work in the period
lines: kind | cause | card-days | cards | in words
  blocker | PLAT-88 | 71 | 3: APP-311 30, APP-322 25, APP-318 16 | PLAT-88 open: 71 card-days while 3 cards were linked as blocked by it | now In Progress: Upgrade the payments SDK
  status | Blocked | 48 | 3: APP-311 30, APP-360 10, APP-350 8.0 | Status Blocked: 48 card-days while 3 cards were in it
  blocker | PLAT-91 | 42 | 2: APP-333 22, APP-330 20 | PLAT-91 open: 42 card-days while 2 cards were linked as blocked by it | now Done: Staging database migration
  flagged | Flagged | 28 | 3: APP-341 12, APP-340 9.0, APP-322 7.0 | Flagged: 28 card-days while 3 cards were flagged
unknown 1 link since a time the changelog does not show, not counted: APP-355 by PLAT-88
unknown 1 blocking issue not read, so whether open is unknown, not counted: VEND-7 (1 card)
unknown changelog gap, status unknown there, not counted: APP-360
```

**The rules** (one set for every board, from the changelog, not from board settings):

- **Work time.** Only a card's time from its move into a status of the In Progress category to its next move into Done counts, within the period. Time in To Do before the start does not; a card moved back to To Do after it started still counts. A card in progress before its first recorded change counts from its creation.
- **Blocking issue** (one line per blocker): the time a card was linked as "is blocked by" the issue *and* the issue was open (its status category not Done, from its own changelog). Links come from the changelog's `Link` items (`This issue is blocked by PLAT-88`, added and removed). `ABC-12 open: 14 card-days while 3 cards were linked as blocked by it`.
- **Flagged** (one line): the time the Flagged field was set, as the `flagged` attention rule reads it. A flag set before the field's first recorded change was set at creation.
- **Waiting status** (one line per status): the time in a status whose name says blocked, on hold or impediment: the same rule as the `blocked` attention rule and `jiradiff explain`. Statuses named "Waiting for …" do not count: they are mostly queues (review, QA, deploy) whose time the flow section and `jiradiff flow` already show per column, and widening the rule would change the attention list too.
- **Overlap.** Each line counts a card's time once. Lines overlap: a card flagged while in a Blocked status is in both lines, a card blocked by two open issues is in both blockers' lines, so the lines do not add up. The **total** counts each instant of each card once (the union of all its lines), so it never exceeds the card's work time; the outputs say "of N card-days of work in the period" beside it.
- **Units.** Card-days: one decimal under 10, whole above. Under [working time](#working-time) the durations are working card-days (1d = one working day), and the outputs carry the clock.
- **Order and caps.** Most time first (ties: blockers, then flags, then statuses, then by name). Printed outputs show the 10 costliest lines, then `and N more causes (… card-days; JSON has all)`, and 5 card keys per line, then `and N more`. JSON has every line and every card with its seconds.

**What the data allows, and the limits.** The changelog records issue links (added and removed, with the other issue's key), but not on every path: a link made at creation, by an import or by some apps may have no record, and a link whose blocker was deleted can disappear without one. So nothing is guessed:

- A link the changelog shows only as removed, or that Jira holds now with no recorded addition, began at an unknown time: it is listed as "since unknown", never counted. A link recorded as added that Jira no longer holds was removed at an unknown time: listed, not counted. Such a link is not listed when its blocker was Done throughout the card's work.
- A blocker that cannot be read (deleted, not visible to the API user, or renamed by a move to another project) is listed with its cards, not counted.
- A blocker linked while in a status of unknown category (one the site's status list does not name) is listed the same way, not counted.
- A gap in a card's changelog hides its status: that stretch is not counted, and the card is listed.
- The history is read with the scope's JQL as it matches now, and holds the cards whose status changed in the period, in progress now, or open with a due date. Cards that left the scope, and cards that sat all period in a To Do status, are missing.
- A card in two scopes counts in the first one whose history holds it.

**Requests.** It reads what `jiradiff flow` reads (the window and the history; serve and MCP reuse the history in memory), and then: per scope one search for the cards Jira holds an "is blocked by" link on now (`(<scope JQL>) AND issueLinkType = "is blocked by"`, with the `issuelinks` field; paged, capped at `--history-max`), and for the blockers neither read holds one bulk issue read per 100 keys (`POST /rest/api/3/issue/bulkfetch`) and their changelogs (one bulk changelog page, usually). In the tests' fake Jira, 3 more requests than `jiradiff flow`. A site without the default "Blocks" link type gets a warning, and links are then only read from the changelog.

**In the daily report** the flow section gets one line per scope when anything was blocked for 0.1 card-days or more, or a blocker was not read: the costliest cause from the history and the window alone (no extra request; blockers outside them are counted as not read, and the links Jira holds now are not checked), and a pointer: `Blocked time  most in the last 12w, from the history: PLAT-88 open: 71 card-days while 3 cards were linked as blocked by it · links Jira holds now not checked here; all causes: jiradiff blocked (MCP jira_blocked)`. The JSON has it as `flow[].blocked` (`top`, `unreadBlockers`); the served HTML links to `/blocked`.

- **`-o visual`** (the default on a terminal): the total, then a table of the causes with a bar each on one scale, the card keys, the blocker's summary and status now, the unknowns and the rules. **`-o text`** (the default in a pipe): the text for agents above, Jira text cleaned. **`-o json`** (`schemaVersion: 1`): per scope `since`, `until`, `cards`, `clock`, `daySeconds`, `currentLinksRead`, `workSeconds`, `total` (`seconds`, `cardDays`, `text`, `cards`), `lines` (`kind` `blocker`/`flagged`/`status`, `cause`, `text`, `seconds`, `cardDays`, `blocker` with key, summary, url and status now, `cards` with `issueKey` and `seconds`), `unknown` (`sinceUnknown`, `endUnknown`, `unread`, `gaps`), `notes`; the rules as `rules`; Jira text raw.

On `jiradiff serve` the page is `/blocked` (linked from the report's flow section; card keys link to `/explain`), the JSON `/api/blocked` (`format=text` for the text), and MCP has `jira_blocked`. They take the query parameters of `/explain` without `key`, working time included.

## Risk per epic: `jiradiff epics`

`jiradiff epics [scope] [--history <d>] [-o visual|text|json]` rolls risk up per epic, now: for each epic with cards in the scope, its open and done cards, the open ones with a finding (and what could not be judged), a range for when its open cards are done, and its own due date against that range. Most serious first. It says what Jira recorded, "while", never "because". It reads the open cards, their blocked links and the Flagged field as they are now, so it takes no `--until` (a past end is refused: exit 2 on the command line, 400 from the API, an error from MCP).

```text
$ jiradiff epics -b 42 -o text
epics board:42 Payments board | asof 2026-11-26T17:00Z | history 2026-09-03T17:00Z..2026-11-26T17:00Z (12w) | epics 11 | open cards 31 | dates in UTC
method the epic's open cards at its own pace: its cards done over its whole weeks in the history (from the first whole week after its first card started), with the doubt so few weeks leave about that pace (cards done per week taken as Poisson, its rate as Gamma(done + 0.5, weeks); computed exactly, no sampling); the range runs from the week by which 15% of those futures had finished the open cards to the week by which 85% had, its middle the 50% week; unknown under 3 done cards or 8 weeks, when a read failed or was cut, or with open cards outside the scope
note the range assumes the pace holds and no cards are added; it is not a promise
note done counts are the history period's; cards done earlier are not counted
note an epic is listed when it has open cards in the scope or cards done in the history period
epics: key | open | done | outside | cards with findings: by kind | range | epic due | status | summary
  PAY-2 | 2 | 5 | 0 | 1: slow PAY-21 | 10 Dec to 28 Jan 2027 (2w to 9w) at its pace of 4 cards done in 9w | due 20 Nov; over with 2 open cards: overdue | In Progress | Mobile login
  PAY-1 | 6 | 10 | 0 | 4: due PAY-12; blocked PAY-13, PAY-14; flagged PAY-14; stalled PAY-12; slow PAY-11 | 17 Dec to 21 Jan 2027 (3w to 8w) at its pace of 10 cards done in 8w | due 10 Dec; before the range (from 17 Dec): likely late | In Progress | Payments rework
  PAY-60 | 3 | 12 | 1 (0 open) | 0: none | 10 Dec to 31 Dec (2w to 5w) at its pace of 12 cards done in 10w | due 14 Dec; before the middle of the range (17 Dec): at risk | In Progress | Refunds
  PAY-3 | 2 | 6 | 3 (1 open) | 0: none | unknown: 1 open card outside the scope, not read | due 15 Jan; no range: risk unknown | In Progress | Search revamp
  PAY-80 | 2 | 6 | 0 | 0: none | 3 Dec to 14 Jan 2027 (1w to 7w) at its pace of 5 cards done in 8w | due 8 Jan; too few done cards for a verdict (5; needs 8) | In Progress | Quiet epic 8
  PAY-4 | 3 | 2 | 0 | 0: none | unknown: its first card started under 8 whole weeks ago | none | In Progress | Reporting for the finance team's quarterly close, with exports to the data warehouse and audit trail
  ...
  PAY-70 | 2 | 5 | 0 | none found; not judged: slow in QA | 10 Dec to 21 Jan 2027 (2w to 8w) at its pace of 4 cards done in 8w | none | In Progress | Quiet epic 7
  ...
  and 1 more epic (0 with a finding; JSON has all)
finding PAY-1 | blocked | PAY-14 | linked as blocked by OPS-7, not done
finding PAY-1 | stalled | PAY-12 | No activity for 6d in In Progress
...
no-epic | 4 open, 3 done in 12w; 1 open sub-task not rolled up
unknown slow not judged in QA: fewer than 10 done cards
```

- **Membership.** A card's epic is its parent (Jira's `parent` field, which the reads already ask for). A sub-task's parent is a story, so sub-tasks are counted apart (`1 open sub-task not rolled up`), not rolled up. The classic "Epic Link" custom field is not read: Jira Cloud's REST API v3, which jiradiff uses, holds an epic's children in `parent` for company-managed and team-managed projects alike, and the reads ask for a fixed list of fields. Cards with no epic get one line of counts.
- **Counts.** *Open*: the epic's cards in the scope whose status is not Done now. *Done*: those whose last move into a Done status is in the history period (cards done earlier are not counted); when the history read was cut, `at least N`. *Outside*: its cards that the scope's JQL does not match now; when there are any, the line says the epic may have more cards than the scope shows, and open ones outside make the range unknown (they are not read).
- **Findings** on open cards: *slow* for its column, *stalled* and *due* date at risk, exactly as the daily report finds them; *blocked*: now in a status named like blocked, on hold or impediment, or linked as "is blocked by" an issue that is not done or whose state Jira did not give (the links Jira holds now); *flagged*: the Flagged field set now.
- **Never an all-clear over what was not judged.** An epic with open cards says `none found; not judged: …` instead of `0: none` or "no finding" when stalled was not checked or its read failed, slow was not judged in a column it has open cards in (too few done cards there, a gap in a card's changelog, a status on no board column), the history read failed (then slow and card due dates are not judged either), card due dates were not judged (the `forecast` field not selected, or no forecast for one of its cards), or the site has no Flagged field. The scope's `unknown` lines say why. A read that failed says unknown, never none: the open cards (`epics: unknown`, no-epic counts unknown, JSON `epics` and `noEpic` null), the epics' own fields (`epic due` unknown for an epic not read), the cards outside the scope (range unknown).
- **The range.** The epic's own pace: its cards done over its whole 7-day weeks in the history, counted back from now, from the first whole week after its first card started (a partial first week is left out with its cards, so it does not lower the pace). A few weeks give the pace only roughly, so the range carries that doubt: cards done per week are taken as Poisson with a rate drawn from Gamma(done + 0.5, weeks), so the cards done in the next k weeks follow a negative binomial, NB(done + 0.5, weeks / (weeks + k)). The range runs from the week by which 15% of those futures had finished the open cards to the week by which 85% had; its middle is the 50% week. Computed exactly, no random sampling, so the same input always gives the same range. It is a range, never a date, and it does not foresee new cards or a change of pace. **Unknown**, with the reason, under 3 done cards or 8 whole weeks, when the history, the open-card read or the outside read failed or was cut, and when the epic has open cards outside the scope.
- **The epic's due date** against the range: *overdue* once its day is over with open cards. A verdict from the range needs 8 done cards or more in the epic's weeks: *likely late* when due before the range (its 15% week), *at risk* when due before its middle (the 50% week), *no finding* when due at or after the middle. With fewer done cards: `too few done cards for a verdict (N; needs 8)`. *Risk unknown* without a range. Due days are calendar days in the Jira profile's zone.
- **Order and caps.** Most serious first: the epic's due-date risk, then more open cards with a finding, then an unknown range, then more open cards. The printed outputs show 10 epics and 5 card keys per kind, then `and N more`; JSON has all.

**How often it is wrong**, from a simulation against the real code (`paceForecast` and `epicDue`; not part of the tests): 4000 runs per case with the mulberry32 generator (seed 20261129, plus a per-case offset); history 4, 8 and 12 weeks; 0.5, 1, 2 and 4 cards a week; 3, 5, 10 and 20 open cards; two paces: *steady* (Poisson weeks) and *bursty* (one week in three does three weeks' work, the others none). Each cell is the range over the rates and open-card counts; the rates are about right, to a few points (4000 runs).

| Pace, history | Range given | Done before the range | Done inside the range | Done by its end | With a verdict (≥ 8 done) |
|---|---|---|---|---|---|
| steady, 4 weeks | never (needs 8 weeks) | | | | |
| steady, 8 weeks | 76–100% | 0–14% | 72–96% | 82–96% | 6–100% |
| steady, 12 weeks | 93–100% | 0–15% | 73–96% | 85–96% | 27–100% |
| bursty, 8 weeks | 65–96% | 1–32% | 38–66% | 54–77% | 17–99% |
| bursty, 12 weeks | 83–99% | 1–33% | 36–62% | 51–77% | 35–100% |

With the epic due at the week by which it truly finishes in 50%, 85% or 95% of futures: of the epics that then finish on time, the share called *likely late* (and *at risk*); of those that finish late, the share flagged either way.

| Pace, history | Due at 50%: likely late on time (at risk) | flagged when late | Due at 85%: likely late on time (at risk) | flagged when late | Due at 95%: likely late on time (at risk) | flagged when late |
|---|---|---|---|---|---|---|
| steady, 8 weeks | 0–7% (0–45%) | 0–49% | 0% (0–11%) | 0–10% | 0% (0–11%) | 0–13% |
| steady, 12 weeks | 0–5% (0–47%) | 0–49% | 0% (0–16%) | 0–15% | 0% (0–8%) | 0–7% |
| bursty, 8 weeks | 0–19% (0–21%) | 0–39% | 0–5% (0–9%) | 0–14% | 0% (0–6%) | 0–9% |
| bursty, 12 weeks | 0–18% (0–30%) | 0–37% | 0–5% (0–9%) | 0–11% | 0–2% (0–5%) | 0–6% |

What that means: a steady epic that will make its date is about never called likely late when the date has a real margin (85% or 95%), and at most about 7% of the time when the date is a coin flip (50%). With a real margin (due at the true 85% week or later), *at risk* is still said for up to about 16% of large epics (20 open cards) that make it. A bursty team breaks the Poisson assumption: its ranges are too narrow (only about 51–77% finish by the range's end) and an on-time epic due at a coin-flip date is called likely late up to about 19% of the time; the method line says the pace is taken as Poisson. The verdicts are cautious, so many late epics are not flagged. Slow epics mostly get no verdict: at half a card a week, about 93% of those with a range (8 weeks) and about 72% (12 weeks) have fewer than 8 done cards. With 4 weeks the range held badly for slow epics (only about 57–69% finished by its end at half a card a week, since only the lucky ones reach 3 done cards), which is why the range needs 8 whole weeks.

- **`-o visual`** (the default on a terminal): per epic its key, summary and seriousness, then its cards, range, due date, the keys per finding and what was not judged. **`-o text`** (the default in a pipe): the text for agents above, Jira text cleaned. **`-o json`** (`schemaVersion: 1`): `timezone`, `dueTimeZone`, `rules`, per scope `until`, `historySince`, `openCards`, `doneAtLeast`, `epics` (null when the open cards could not be read; each with `key`, `summary`, `url`, `status`, `statusCategory`, `read`, `open` keys, `done`, `outside` with `open` keys and `done`, `cardsWithFindings`, `findings` with `kind`, `issueKey`, `text` and `risk`, `notJudged`, `forecast` with `method` `pace`/`none`, `reason`, `weeks`, `done`, `open`, `p15Weeks`, `p50Weeks`, `p85Weeks`, `p15At`, `p50At`, `p85At`, `text`, and `due` with `dueDate`, `dueAt`, `risk` `overdue`/`likely_late`/`at_risk`/`none`/`unknown`, `text`), `noEpic` (null when unknown), `subtasks`, `unknown`, `notes`; Jira text raw.

**Requests.** It reads what the daily report reads with its history (serve and MCP reuse the history in memory), and then: per scope one search for the open cards (`(<scope JQL>) AND (statusCategory != "Done")`, with `summary`, `status`, `issuetype`, `parent`, `issuelinks` and the Flagged field; paged, capped at `--history-max`; a card in two scopes counts in the first), one bulk issue read per 100 epics that no other read holds (`POST /rest/api/3/issue/bulkfetch`, for their summary, status and due date), and per scope one search per 100 epics for their cards outside it (`(parent in (…)) AND (NOT (<scope JQL>))`, with `parent` and `status`; paged). In the tests' fake Jira, 3 more requests than `jiradiff -b …`, whose own requests are unchanged.

**In the daily report** the flow section gets one line per scope when open cards with a finding have an epic, from the report's reads alone (no extra request): `Epics  open cards with a finding: PAY-1 3, PAY-2 1, PAY-7 1 and 2 more · jiradiff epics`. It counts the open cards listed as stalled, slow, due date at risk, blocked or flagged (the last two as the attention rules: in the window), so it can differ from the view, which judges blocked and flagged now. The JSON has it as `flow[].epics` (`key`, `cards`); the served HTML links to `/epics` when the report ends now. In the terminal viewer it is one more line of the flow section, two rows at 70 columns.

On `jiradiff serve` the page is `/epics` (linked from the report's flow section; card keys link to `/explain`), the JSON `/api/epics` (`format=text` for the text), and MCP has `jira_epics`. They take the query parameters of `/explain` without `key`, working time included, and `stalledDays`.

## Pace: `jiradiff pace`

`jiradiff pace [scope] [--by <day>] [--cards <n>] [--history <d>] [-o visual|text|json]` answers two questions from the scope's cards done per whole week in the history: **how many cards finish by a day** (`--by`: a range of counts) and **when N cards are done** (`--cards`: a range of dates). With neither, it gives the counts for the next 2, 4 and 8 weeks and the dates for the cards open now. It is the epics' range (see [Risk per epic](#risk-per-epic-jiradiff-epics)) at scope level, with the same model and code (`src/pacemath.ts`). It reads the open cards as they are now and looks ahead from now, so it takes no `--until` (refused as `epics` refuses it).

```text
$ jiradiff pace -b 42 -o text
pace board:42 Payments board | asof 2026-11-26T17:00Z | history 2026-09-03T17:00Z..2026-11-26T17:00Z (12w) | done 41 in 12w | open cards 31 | dates in UTC
method the scope's cards (no sub-tasks, no epics) done per whole week in the history, from the first whole week after its first card started, with the doubt so few weeks leave about that pace (cards done per week taken as Poisson, its rate as Gamma(done + 0.5, weeks); computed exactly, no sampling); cards done by a date: from the 15% to the 85% value of that count, its middle the 50% value; when N cards are done: from the week by which 15% of those futures had done N to the week by which 85% had; when the weekly counts vary more than Poisson allows (D = Σ(x − mean)² / mean above the 99% value of χ²(weeks − 1)), the ranges are widened by φ = D / (weeks − 1): counts φ times those at done / φ, dates those for N / φ cards at done / φ; unknown under 3 done cards or 8 weeks, or when a read failed or was cut
note the range assumes the pace holds, cards are alike in size and, for a date, no cards are added (a count takes cards done whether open now or added later); it is not a promise
note cards are the scope's standard issues; sub-tasks and epics are not counted
weekly done per week, oldest first | 3, 4, 2, 5, 3, 1, 4, 6, 2, 3, 5, 3
pace known
dispersion 6.7 | limit 24.8 | within what the method assumes; range not widened
count: by | ahead | cards done 15% | 50% | 85%
  10 Dec | 2w | 4 | 7 | 10
  24 Dec | 4w | 9 | 14 | 18
  21 Jan 2027 | 8w | 21 | 27 | 35
date: cards | done by 15% | 50% | 85%
  31 open now | 14 Jan 2027 (7w) | 28 Jan 2027 (9w) | 18 Feb 2027 (12w)

$ jiradiff pace -b 42 --by 2026-12-31 --cards 20 -o text
...
count: by | ahead | cards done 15% | 50% | 85%
  31 Dec | 35d | 12 | 17 | 23
date: cards | done by 15% | 50% | 85%
  20 | 31 Dec (5w) | 7 Jan 2027 (6w) | 21 Jan 2027 (8w)

$ jiradiff pace -b 43 -o text     # a team that finishes 60 cards every third week
...
weekly done per week, oldest first | 0, 0, 60, 0, 0, 60, 0, 0, 60, 0, 0, 60
pace known
dispersion 480.0 | limit 24.8 | weekly counts vary 43.6 times as much as this method assumes; range widened
count: by | ahead | cards done 15% | 50% | 85%
  10 Dec | 2w | 0 | 44 | 88
  24 Dec | 4w | 0 | 87 | 175
  21 Jan 2027 | 8w | 43 | 175 | 306
...
```

- **Cards.** The scope's standard issues: sub-tasks and epics are not counted, done or open. *Done*: a card's last move into a Done status, in a whole 7-day week counted back from now, from the first whole week after the scope's first card started (a new board's partial first week is left out). *Open*: not Done now. A card in two scopes counts in the first.
- **The model.** Cards done per week are taken as Poisson with a rate drawn from Gamma(done + 0.5, weeks), so the cards done in the next t weeks follow a negative binomial NB(done + 0.5, weeks / (weeks + t)), for any t, not only whole weeks. *Cards done by a day*: from the 15% value of that count to its 85% value; the middle is the 50% value. *When N cards are done*: from the first week by which 15% of those futures had done N cards to the first week by which 85% had; beyond 104 weeks, `not within 104w`. Computed exactly, no random sampling: the same input always gives the same answer. Always a range, never one number.
- **Uneven weeks.** Poisson weeks vary about as much as their mean. When the weekly counts vary more, the range would be too narrow, so it is widened and every output says so in one line: `weekly counts vary 43.6 times as much as this method assumes; range widened`. The test: D = Σ(x − m)² / m over the weekly counts (m their mean), about χ²(W − 1) under Poisson for W weeks; the range is widened when D is above the 99% value of χ²(W − 1) (18.5 at 8 weeks, 24.8 at 12; Wilson–Hilferty's approximation, within 0.2% of the exact value). Widened with φ = D / (W − 1): a count is φ times the count at a pace of done / φ cards (its 15% value rounded down, its 85% value up), a date is the date for ⌈N / φ⌉ cards at done / φ; each widened range also takes in the unwidened one, so neither end moves in. The text for agents always prints D and the limit. Risk per epic does not have this guard yet.
- **Assumptions**, on every output: the pace holds, cards are alike in size and, for a date, no cards are added. A count takes cards done whether open now or added later, so it can be larger than the open count. It is not a promise.
- **Unknown, with the reason**, never a number: under 3 done cards or 8 whole weeks (of history, or since the scope's first card started), when the history read failed (`no history was read`) or was cut at `--history-max`; the weekly counts and the done count are then unknown too, never zeros. When the open-card read failed or was cut, the date for the open cards is unknown and the counts are still given.
- **The questions.** `--by`: a day `YYYY-MM-DD` (to the end of that day in the Jira profile's zone, as due dates), a time ahead (`6w`, `30d`) or an ISO time with a zone; refused when not after now or more than 104 weeks ahead. `--cards`: a whole number from 1 to 100000. Both may repeat. Asking either drops the default questions. A bad value is refused before Jira is asked (exit 2, 400, an MCP error); `--by` and `--cards` on another command are refused too.
- **`-o visual`** (the default on a terminal): a bar per week of cards done, then each question in words with its range as a bar on one scale (the dot is the middle). **`-o text`** (the default in a pipe): the text for agents above. **`-o json`** (`schemaVersion: 1`): `timezone`, `dueTimeZone`, `method`, `notes`, per scope `until`, `historySince`, `method` `pace`/`none`, `reason`, `historyWeeks` (null without a history), `weeks`, `done` and `weekly` (null when not known whole), `openCards` (null when not known), `dispersion`, `dispersionLimit` (null without weekly counts), `widened`, `widenedBy` (φ, or null), `widenedText`, `counts` with `at`, `weeks`, `label`, `p15`, `p50`, `p85`, `reason`, `text`, and `dates` with `cards` (null when the open cards are not known), `source` `asked`/`open`, `p15Weeks`, `p50Weeks`, `p85Weeks`, `p15At`, `p50At`, `p85At`, `reason`, `text`; then `warnings`.

**How often it is wrong**, from a simulation against the real code (`dispersion`, `widenedCards`, `widenedWeeks` and the 3-card rule; `bun test/sim-pace.ts`, not part of the tests): 4000 runs per case with the mulberry32 generator (seed 20261129, plus a per-case offset); history 8 and 12 weeks; 1, 2, 5, 10 and 20 cards a week; three paces: *steady* (Poisson weeks), *mild* (each week Poisson at the rate times a Gamma(2) draw of mean 1, so the counts vary by rate + rate² / 2) and *bursty* (one week in three does three weeks' work, the others none, at a random phase). Each cell is the range over the rates and the horizons (2, 4 and 8 weeks ahead) or the counts (4 and 8 weeks' worth of cards), without the uneven-weeks guard and with it; the shares are good to about a point.

| Pace, history | Range given | Guard triggers | Without the guard: true count below | inside | above | With it: below | inside | above |
|---|---|---|---|---|---|---|---|---|
| steady, 8 weeks | 99–100% | 1% | 6–15% | 71–83% | 11–15% | 6–14% | 71–83% | 11–15% |
| steady, 12 weeks | 100% | 1% | 7–14% | 72–82% | 11–15% | 7–14% | 72–82% | 11–14% |
| mild, 8 weeks | 97–100% | 7–97% | 10–40% | 26–77% | 13–37% | 8–17% | 63–79% | 13–21% |
| mild, 12 weeks | 100% | 12–99% | 12–41% | 25–75% | 14–37% | 10–17% | 66–77% | 13–19% |
| bursty, 8 weeks | 98–100% | 59–100% | 16–64% | 3–69% | 15–59% | 0–5% | 84–100% | 0–13% |
| bursty, 12 weeks | 100% | 81–100% | 14–55% | 4–72% | 14–64% | 0–2% | 91–100% | 0–9% |

| Pace, history | Without the guard: N cards truly done before the date range | inside | after | With it: before | inside | after |
|---|---|---|---|---|---|---|
| steady, 8 weeks | 3–12% | 76–94% | 3–12% | 3–12% | 76–94% | 3–12% |
| steady, 12 weeks | 2–14% | 75–96% | 2–11% | 2–14% | 75–96% | 2–11% |
| mild, 8 weeks | 13–33% | 38–71% | 15–29% | 13–20% | 65–77% | 10–15% |
| mild, 12 weeks | 14–32% | 38–70% | 16–30% | 12–18% | 67–78% | 10–15% |
| bursty, 8 weeks | 15–32% | 21–70% | 15–47% | 0–13% | 83–100% | 0–5% |
| bursty, 12 weeks | 1–24% | 68–76% | 7–30% | 0–15% | 83–100% | 0–2% |

What that means: for a steady team the guard triggers about 1% of the time, as its 99% limit intends, and leaves the ranges as they were: the true count is inside the count range 71–83% of the time (aimed at 70%; more at 1 or 2 cards a week, where whole cards widen the range), with misses about even on both sides; the date range holds more often (75–96%), since it is in whole weeks. Without the guard, uneven weeks make the ranges much too narrow: a mild team's count range held only 25–77% of the time, a bursty team's as little as 3–4% (two weeks ahead hold one burst or none). With the guard a mild team's ranges hold 63–79%, near the aim; the guard triggers less often at 1 or 2 cards a week (7–28% of mild runs), where few cards hide the unevenness; at 1 a week the unevenness matters little (65–77% held even without the guard), and the lowest coverage with it, 63–64%, is at 2 and 5 cards a week over 8 weeks. A bursty team's widened ranges hold 84–100%: wide, but no longer wrong, and the line says why.

**Requests.** It reads what the daily report reads with its history, less the stalled search (serve and MCP reuse the history in memory), and then per scope one search for the open cards: the epics view's (`(<scope JQL>) AND (statusCategory != "Done")`, paged, capped at `--history-max`; without the Flagged field). In the tests' fake Jira: the report's 9 requests, less the stalled search, plus the open-card search. When the scope's JQL filters on status, statusCategory or resolution, a warning says done cards may be missing from the history.

On `jiradiff serve` the page is `/pace`: a bar chart of the cards done per week, each answer with its range as a band (the line marks the middle), and a form to ask another day or count. The text for agents is `/api/pace` (`format=json` for JSON), and MCP has `jira_pace`. They take the query parameters of `/flow`, and `by` and `cards` (repeat them or separate with commas).

## Web view and API: `jiradiff serve`

`jiradiff serve` shows the HTML report as a web view in your browser: a form to choose the board (or filter, project, JQL) and the time window, and the diff and the board below it, on phones, tablets and desktops. The same server offers a JSON API and the MCP server over HTTP. It only reads Jira, with the credentials of the machine it runs on.

1. Start it. A scope and window (`-b 42 --since monday`) fill in the link it prints; without them, the page asks for them:

   ```sh
   doppler run --project tools --config atlassian -- jiradiff serve -b 42 --since monday
   # jiradiff 0.3.0: web view of Jira (read-only) at http://127.0.0.1:8787. Ctrl-C stops it.
   # Open this link in your browser (once per browser; it then keeps the token in a cookie):
   #   http://127.0.0.1:8787/?board=42&since=monday&token=<access token>
   ```

2. Open the printed link. Change the board and the window in the form at the top of the page.
3. `Ctrl-C` stops it. Typing `jiradiff web` (or `browser`, `server`) points you to `jiradiff serve`.

- **Access token.** Every request needs it, except `/healthz`. Open the printed link once per browser; the server stores the token in an HttpOnly cookie for 30 days and removes it from the address. Scripts and agents send `Authorization: Bearer <token>`. Without `--token` or `JIRADIFF_TOKEN`, a new random token is made at every start; set `JIRADIFF_TOKEN` (16+ characters) to keep links and bookmarks working.
- **From a phone.** The default address, 127.0.0.1, is reachable from this computer only. To reach it from a phone on the same network or VPN, run `jiradiff serve --host 0.0.0.0` and open `http://<this computer's address>:8787/?token=…` on the phone. Off a trusted network, use HTTPS: `--tls-cert cert.pem --tls-key key.pem`, a reverse proxy, or a VPN such as Tailscale.
- **Links to share.** The form sends GET parameters, so a report's address can be bookmarked or shared with someone who has the token: `/?board=API2&since=monday&ignoreBots=1`.
- **Since my last visit.** `since=last-visit` (the form's "Since my last visit" button, or a bookmark such as `/?board=42&since=last-visit`) shows the changes since the end of the last report you viewed that way, in this browser, for the same board, filter, project, JQL, `where` and view. The scope is matched as written: `board=42` and `board=Team Board`, or `42,7` and `7,42`, are different scopes. Each such report then becomes the new last visit. A reload within 30 minutes shows the same window again, so the changes you just saw stay on the page; reloading does not extend the 30 minutes. The page says when the window starts and links to the window before it ("Previous: Mon 30 Nov 09:00 → Tue 1 Dec 09:00"), so a later reload does not lose the morning's report. The first time for a scope (or when it is no longer remembered), it shows the last 24 hours and says so. Only reports with `since=last-visit` that the browser loads to show move the last visit; other windows, such as `since=7d`, a HEAD request and a prefetch leave it alone. The server keeps it in an HttpOnly cookie (`jiradiff_seen`, 30 days, up to 20 scopes; the one used longest ago is dropped) that holds only a hash of each scope and three times, no Jira data. Changes that Jira indexes late, just before a visit ends, can be missed by the next one. The window runs to now, so `until` must stay empty. `/api/diff`, the command line and MCP have no browser to remember a visit and refuse `last-visit`.
- **Download.** Under the form, "Download this report" offers the report shown as a file: **HTML file** (the self-contained report, as `--format html` writes it, so it opens from disk without the server: no form, issue keys not linked to `/explain`), **Markdown** or **JSON** (as `--format markdown` and `--format json`). The files have the page's scope, window and options, working time included; for `since=last-visit` they hold the window the page shows. They are plain links to `/api/diff` (no JavaScript), named `jiradiff-<scope>-<first day>[-to-<last day>].<html|md|json>`, the scope titles reduced to `A-Z a-z 0-9 . _ -` and the days in the report's zone, e.g. `jiradiff-Team-board-2026-11-23-to-2026-11-25.md`. The links ask for the same window as the page, so within the cache time (60 s, `--cache`) the files are the very report shown, without asking Jira again. After that the question is read again: for a window that ends "now", the file then runs to the new now and can be slightly newer than the page. `/api/diff` also takes `format=md` and `format=htm`, as `--format` does. The explain, flow and blocked pages have no Download control: each links its own API (`/api/explain`, `/api/flow`, `/api/blocked`, JSON or `format=text`).
- **Load on Jira.** The same question within 60 seconds is answered from memory (`--cache <seconds>`; `0` turns it off), and at most two reports are computed at a time.
- **Safety.** Pages send a strict Content-Security-Policy that allows only their own inline style and script, `X-Frame-Options: DENY`, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`. All Jira text is escaped. `/mcp` takes only the bearer token (not the cookie), only POST, bodies up to 1 MB, and refuses requests from other web origins.

| Address | Returns |
|---|---|
| `GET /` | The start page with the form, or the report when the query names a scope (or the config file has a `defaultView`) |
| `GET /api/diff?…` | The report as JSON, in the `--format json` shape below. `format=markdown` or `format=html` gives the Markdown (`text/markdown`) or the self-contained HTML report instead; `download=1` adds `Content-Disposition: attachment` with the file name above (the page's Download links) |
| `GET /api/briefing?…` | The top risks as text for agents (`text/plain`; see [The briefing](#the-briefing-top-risks-in-one-call)); `format=json` gives the same as JSON, `limit` the cards listed (default 10). Same query and cache as `/api/diff`, so one after the other asks Jira once |
| `GET /api/unplanned?…` | The unplanned-work candidates with their evidence as text for agents (`text/plain`; see [Unplanned work candidates](#unplanned-work-candidates-for-an-agent-to-judge)); `format=json` gives every candidate as JSON, `limit` the candidates listed per scope (default 20). Same query and cache as `/api/diff` |
| `GET /explain?key=KEY&…` | Where one card's time went: the timeline as a heat map, the conditions as bands, the path, each column against the usual. HTML and CSS with inline SVG, no script. A form asks for another key |
| `GET /api/explain?key=KEY&…` | The explanation as JSON (the `explain -o json` shape); `format=text` gives the text for agents (`text/plain`), followed by one `warning …` line per warning |
| `GET /flow?…` | Cards per column per day over the history: the findings, a bar chart per in-progress column with its usual range, arrivals per day for To Do and Done. HTML and CSS with inline SVG, no script |
| `GET /api/flow?…` | The same as JSON (the `flow -o json` shape); `format=text` gives the text for agents, followed by one `warning …` line per warning |
| `GET /weekly?…` | The [weekly summary](#weekly-summary-jiradiff-weekly) of the 7 days to `until`: the query parameters of `/` but `since`, which is refused (400) |
| `GET /api/weekly?…` | The same as text for agents (`text/plain`); `format=json` or `format=markdown` |
| `GET /blocked?…` | Blocked time by cause over the history: the total, the costliest causes with a bar and their cards, what could not be counted. HTML, no script |
| `GET /api/blocked?…` | The same as JSON (the `blocked -o json` shape); `format=text` gives the text for agents, followed by one `warning …` line per warning |
| `GET /epics?…` | Risk per epic: counts, open cards with a finding, a range for the open cards, the epic's due date against it. HTML, no script |
| `GET /api/epics?…` | The same as JSON (the `epics -o json` shape); `format=text` gives the text for agents, followed by one `warning …` line per warning |
| `GET /pace?…` | The [pace](#pace-jiradiff-pace): cards done per week as a bar chart, cards done by a day (`by`) and when N cards are done (`cards`), each with its range; a form to ask again. HTML and inline SVG, no script |
| `GET /api/pace?…` | The same as text for agents (`text/plain`), followed by one `warning …` line per warning; `format=json` (the `pace -o json` shape) |
| `GET /api/boards`, `filters`, `projects`, `versions`, `statuses`, `users`, `fields`, `views`, `rules` | The lookup lists as JSON. Query: `name`, `project`, `details=1`, `all=1`. `fields` is always every Jira field, not only the changed ones |
| `POST /mcp` | MCP (Streamable HTTP, JSON responses) |
| `GET /healthz` | `ok` (no token needed) |

In a served report, each issue's key links to its `/explain` page with the report's scope, `until`, `tz` and `history` (the window's start does not matter to it), and a "Jira ↗" link opens the issue in Jira. Query parameters for `/flow` and `/api/flow`: as for `/explain`, without `key` and the working-time ones (the chart counts calendar days); errors have the same shapes. Query parameters for `/explain` and `/api/explain`: `key`, `board`, `filter`, `project`, `jql`, `where`, `view`, `until`, `tz`, `history`, `historyMax`, `workingDays`, `workingHours`, `workingTz`. Errors are JSON `{ "error": "…" }` (HTML on the page) with status 400 for bad input (no key, a card outside the scope), 404 for a key that does not exist or that the API user cannot see, 502 for a Jira failure.

Query parameters for `/` and `/api/diff`: `board`, `filter`, `project` (repeat them or separate with commas), `jql` (repeat for several), `where`, `view`, `since` (also `last-visit`, page only), `until`, `tz`, `fields`, `exclude`, `ignoreBots=1`, `allCards=1`, `showReverted=1`, `allFields=1`, `mode=log`, `maxIssues`, `stalledDays`, `history`, `historyMax`, `workingDays`, `workingHours`, `workingTz`, and `textLines` (lines per long text field: HTML, default 60; `/api/diff?format=markdown`, default 4; `format` and `download` are for `/api/diff` only). `allCards` changes only the HTML page and file.

## MCP server for AI agents: `jiradiff mcp`

`jiradiff mcp` speaks the [Model Context Protocol](https://modelcontextprotocol.io) on stdio, so an agent (Claude Code, Claude Desktop, or any MCP client) can ask what changed in Jira. Every tool is read-only.

| Tool | Does |
|---|---|
| `jira_diff` | The report. Arguments as on the command line: `boards`, `filters`, `projects`, `jql`, `where`, `view`, `since`, `until`, `timezone`, `fields`, `exclude`, `ignore_bots`, `all_fields`, `show_reverted`, `mode` (`net`/`log`), `max_issues`, `stalled_days`, `history`, `history_max`, `working_days`, `working_hours`, `working_tz`. `format`: `json` (default), `markdown`, `text` or `board`; `all_cards` adds the unchanged cards to `board`. `brief=true` returns only the summary, the attention list and the flow section, for large scopes (due dates at risk folded per risk in text and Markdown, `flow[].due` slimmed in JSON). |
| `jira_briefing` | The top risks in a few lines (see below): the scope, `since`, `until`, `timezone`, `max_issues`, `stalled_days`, `history`, `history_max`, `working_days`, `working_hours`, `working_tz`; `limit` (cards listed, default 10); `format`: `text` (default) or `json` |
| `jira_unplanned` | The cards started within a day of their creation, each with its evidence and marked `clear` or `ambiguous` (see below): the scope, `since`, `until`, `timezone`, `max_issues`, `history`, `history_max`, `working_days`, `working_hours`, `working_tz`; `limit` (candidates listed per scope, default 20); `format`: `text` (default) or `json` |
| `jira_explain` | Where one card's time went: `key` (required), the scope (`boards`, `filters`, `projects`, `jql`, `where`, `view`), `until`, `timezone`, `history`, `history_max`, `working_days`, `working_hours`, `working_tz`. `format`: `text` (default; the [text for agents](#explain-a-card-jiradiff-explain), with any warnings in a second text block) or `json`. A key that does not exist, or a card outside the scope, is a tool error that says which |
| `jira_flow` | Cards per column per day over the history: the scope, `until`, `timezone`, `history`, `history_max`. `format`: `text` (default; the [text for agents](#cards-per-column-jiradiff-flow), with any warnings in a second text block) or `json` (the daily series) |
| `jira_weekly` | The [weekly summary](#weekly-summary-jiradiff-weekly) of the 7 days to `until`: the scope, `until`, `timezone`, the working-time arguments, `stalled_days`, `history`, `history_max`, `max_issues`. `format`: `text` (default), `json` or `markdown` |
| `jira_blocked` | Blocked time by cause over the history: the scope, `until`, `timezone`, `history`, `history_max`, `working_days`, `working_hours`, `working_tz`. `format`: `text` (default; the [text for agents](#blocked-time-by-cause-jiradiff-blocked), with any warnings in a second text block) or `json` (every line and card) |
| `jira_epics` | Risk per epic: the scope, `until`, `timezone`, `history`, `history_max`, `stalled_days`, `working_days`, `working_hours`, `working_tz`. `format`: `text` (default; the [text for agents](#risk-per-epic-jiradiff-epics), with any warnings in a second text block) or `json` (every epic, card and finding) |
| `jira_pace` | How many cards finish by a day, and when N cards are done: the scope, `by` (days), `cards` (numbers), `until` (only now), `timezone`, `history`, `history_max`. `format`: `text` (default; the [text for agents](#pace-jiradiff-pace), with any warnings in a second text block) or `json` |
| `list_boards`, `list_filters`, `list_projects` | Find scope names and ids |
| `list_fields` | Field names for `fields`/`exclude`; with a scope and window, only the fields that changed there |
| `list_versions`, `list_statuses`, `list_users` | Values for JQL in `jql` or `where` |
| `list_views` | Saved views from the config file |
| `attention_rules` | The "needs attention" rules and their codes |

### The briefing: top risks in one call

`jira_briefing` (and `GET /api/briefing`) answers "what are the top risks here?" in a few lines for an agent's context, from the same report as `jira_diff` and with the same Jira reads, no more:

```
briefing | Team board (board 1) | 2026-11-25T12:00Z to 2026-11-26T12:00Z
At risk | attention | 1 overdue, 1 likely late, 1 at risk (of 5 open cards with a due date): ABC-111, ABC-112, ABC-115
Slow | attention | 3 slow for their column (2 in In Progress, 1 in Review): ABC-106, ABC-107, ABC-103; 1 stalled (named above); 2 blocked or flagged in the window: ABC-121, ABC-120
Changed | attention | against the earlier 24h windows: in progress at the end more than usual (10; usual 0 to 3; as in the previous 24h)
cards 10 with a risk, most serious first
1 | ABC-111 | Renew the payment provider certificate | Bob Ray | due 24 Nov; overdue
2 | ABC-112 | Ship the holiday banner | Ann Lee | due 27 Nov; half the comparable cards took until 28 Nov or later: likely late
3 | ABC-115 | Export invoices for the auditors | Cara Diaz | due 29 Nov; half the comparable cards took until 27 Nov or later, the slowest of them until 1 Dec or later: at risk
4 | ABC-121 | Fix the red report line | unassigned | Flagged: Impediment; since 2026-11-25T16:00Z
5 | ABC-120 | Rotate the API keys | Ann | blocked: Status is now Blocked; since 2026-11-25T15:00Z
and 5 more cards (1 stalled, 2 slow, 2 reopened) | limit 5; raise it to list them
```

- **First the [risk summary](#risk-summary)**, one line per question with its level (`attention`, `change`, `ok`, `unknown`), as every output prints it.
- **Then one line per card**: key, title, assignee, and each of its risks with the evidence, the message of its [attention item](#needs-attention): the due date against the forecast (`due_date_at_risk`), the time in the column against the usual range (`slow_for_column`), the time without activity and the last activity (`stalled`), and since when a card is blocked (a blocked status) or flagged. The risks: overdue, likely late, at risk, blocked or flagged in the window, stalled, slow for its column, reopened in the window. Reopened cards are those of the `reopened` attention item and those behind the Reopened share of [Rework](#rework) with the scope's share (`reopened in the window; scope rework: 2 of 3 done or reopened (67%)`); a card that Rework alone names (reopened and done again in the window, so with no net change) has no known title or assignee in the briefing (`-` for both).
- **Most serious first**: by the card's worst risk in that order (blocked and flagged rank together), then as in the attention list (due dates by risk and day, slow cards by their ratio to the median, stalled cards by time).
- **At most `limit` cards** (default 10), then `and N more cards (…)`, counted by their worst risk.
- **Times**: the header's times and every `since` and `last activity` are UTC; due days are calendar days in the Jira profile's zone, as in the due-date messages.
- **Never all clear over what was not judged**: a question whose level is `unknown` keeps its line and is named again in a `not judged | …` line (a line at `attention` can still name parts it could not judge in its own text), and each Jira read that failed or was cut gets a `read | <scope> | …` line in words (`the history read was cut at --history-max`), and a scope whose reopened cards a changelog gap hides gets `not judged | Reopened | <scope>: a gap in the changelog of ABC-5 may hide a reopening`. With no card found, the line reads `cards none found in what could be judged` then; `cards none with a risk` only under the single all-clear line; else, when everything was judged, `cards none with a risk of their own; the lines above still apply` (a scope-level change in Changed, for example). Warnings follow as `warning …` lines.
- Text from Jira is cleaned as in the other text outputs, and `|` in it becomes a space. It says what Jira recorded, not why.
- `format=json` has the same, with the raw Jira text and ISO times (`schemaVersion: 1`): `risk` (as `summary.risk`), `cards` (all cards with a risk), `limit`, `items[]` (`issueKey`, `summary`, `url`, `assignee`, `scopeId`, `known: false` on a card that only Rework names, whose `summary` is then `""` and `assignee` `null`, `risks[]` with `kind` `overdue`, `likely_late`, `at_risk`, `blocked`, `flagged`, `stalled`, `slow` or `reopened`, `message` and, where known, `since`), `more` (the cards not listed, per worst risk), `unknown` (the questions whose level is `unknown`; a line at `attention` can still name parts it could not judge in its text), `reopenedUnknown` (per scope, the cards whose changelog gap may hide a reopening), `reads` and `warnings`.

### Unplanned work: candidates for an agent to judge

Was this work planned? The changelog cannot tell, but it can say which cards look unplanned and what speaks for and against. `jira_unplanned` (and `GET /api/unplanned`) lists the candidates of [Unplanned work](#unplanned-work), the cards started within a day of their creation, with the evidence, so that the agent's own model judges the unclear ones. jiradiff itself makes no judgement beyond the marks below, and calls no model. Same report and Jira reads as `jira_diff`, no more:

```
unplanned | Team board (board 1) | 2026-11-25T12:00Z to 2026-11-26T12:00Z
rule | candidate: a card whose first move into an In Progress status (or its creation in one) is in the window, at most a day (a working day under working time) after its creation; share: the candidates of the cards started in the window (each card once; Compared with before's Started counts cycle starts), against the same share in the earlier windows; ambiguous: the changelog shows a sign of planned work (a sub-task, the child of a card in progress, created and started by one person within 15m, moved from another project, created in a batch of 5 or more), or a rule could not run (sign not_checked: reporter or account id unknown, parent not in the history read); clear: every rule ran and showed no such sign. Signs of unplanned work (a bug type, priority raised before the start, a top-two priority) are evidence only. jiradiff does not decide which cards are unplanned: judge them yourself
share | Team board (board 1) | 3 of 6 started within a day of creation (50%); usual 25% to 40%: no notable change
cards | Team board (board 1) | 3 candidates, 1 ambiguous, oldest start first
columns | n | key | judgement | type | priority | reporter | created | started, by | after | status at the end | labels | title | evidence
1 | ABC-3001 | clear | Bug | Medium | Ann Lee | 2026-11-25T13:00Z | 2026-11-25T14:00Z by Bob Ray | 1h | In Progress | - | Hotfix 3001 | started 1h after creation; no sign of planned work in the changelog; for unplanned: issue type Bug
2 | ABC-3002 | ambiguous | Story | Medium | Ann Lee | 2026-11-25T14:00Z | 2026-11-25T14:05Z by Ann Lee | 5m | In Progress | - | Hotfix 3002 | started 5m after creation; for planned: created and started by Ann Lee within 5m: may be planned work written down as it began
3 | ABC-3003 | clear | Story | Medium | Ann Lee | 2026-11-25T15:00Z | 2026-11-25T16:00Z by Bob Ray | 1h | In Progress | - | Hotfix 3003 | started 1h after creation; no sign of planned work in the changelog
```

- **Evidence per candidate**: key, title, issue type, priority and labels (as Jira holds them now), the reporter at creation (the first reporter change's old value, else the reporter now; Jira's API does not give the creator), created, started and by whom (the author of the move; the reporter for a card created in an In Progress status), the delay between them (on the report's clock), the status at the end of the window, and the parent's key. All from fields the reads already ask for.
- **`ambiguous`**: the changelog also shows a sign of planned work. Each sign is a fixed rule:
  - `sub_task`: the issue type is a sub-task (planned work split up), with the parent's status when it was created if the history holds the parent;
  - `parent_in_progress`: not a sub-task, but the child of a card (not an epic: by the hierarchy level of the card's parent field, else by the type name) that the history holds and that was in an In Progress status when this one was created;
  - `same_person`: created and started by the same person within 15 minutes, compared by account id (one display name with two account ids is two people): perhaps a planned card written down as the work began;
  - `moved_in`: moved from another project (a key or project change): its creation may be in another project's backlog;
  - `batch`: created within a minute of 4 or more other cards of the scope's history by the same reporter: a bulk create or an import;
  - `not_checked`: a rule could not run, with the reason: `same person and batch not checked: reporter unknown`, `same person not checked: no account id` (only when the start came within 15 minutes, where the rule would apply), `parent not checked: PARENT-1 is not in the history read` (a card that is not a sub-task, whose parent the history does not hold, so its status is unknown; not when the card's own parent field says the parent is an epic: hierarchy level 1 or higher, or a type named epic when Jira gives no level). A card is never `clear` over a rule that did not run.
- **`clear`**: every rule ran and showed none of these signs. It is not proof that the work was unplanned.
- **Signs of unplanned work** are listed as evidence and never change the mark: `bug` (an issue type named bug, defect or incident), `priority_raised` (raised between creation and start), `top_priority` (one of the two highest priorities at the start, on sites with three or more). The `reason` says it all in words: `started 5m after creation; for planned: …; for unplanned: …`.
- The tool's description tells the agent what `ambiguous` means and that the judgement is its own. jiradiff gives no score.
- **At most `limit` candidates per scope** (default 20), oldest start first, then `and N more | limit 20; raise it, or format=json has all`.
- **Each card once**: the share's "of" counts each card once, while Compared with before's Started counts cycle starts; the rule line says so too.
- **Unknowns in words**: the share line says `unknown in the last 24h: a gap in the changelog of ABC-5 may hide a start` or `not enough history (…)`; a scope without a history gets `unknown | <scope> | unknown: no history read (…)` or `unknown: the history read failed`; a cut history read gets a `read | <scope> | …` line. Warnings follow as `warning …` lines. Times are UTC; text from Jira is cleaned as in the other text outputs, and `|` in it becomes a space.
- `format=json` (`schemaVersion: 1`): `rule`, `unplanned[]` (per scope, `flow[].unplanned` with `scopeId`; each card has `issueKey`, `url`, `summary`, `issueType`, `priority`, `labels`, `reporter`, `created`, `startedAt`, `startedBy`, `delaySeconds`, `status`, `statusCategory`, `parentKey`, `judgement`, `planned[]` and `unplanned[]` with `code` and `text`, and `reason`), `unknown[]`, `reads[]`, `warnings`; raw Jira text, ISO times.

Bad input (an unknown board, a bad date) comes back as a tool error with the message and suggestions, so the agent can correct itself.

Add it to Claude Code (credentials through Doppler):

```sh
claude mcp add jiradiff -- doppler run --project tools --config atlassian -- jiradiff mcp
```

Or in an MCP client's JSON configuration (for example `.mcp.json` or Claude Desktop's config):

```json
{
  "mcpServers": {
    "jiradiff": {
      "command": "doppler",
      "args": ["run", "--project", "tools", "--config", "atlassian", "--", "jiradiff", "mcp"]
    }
  }
}
```

`jiradiff` must be on the PATH (`bun link`, or the built binary); otherwise use `bun /path/to/jiradiff/src/cli.ts mcp`. Add `--config <path>` for saved views, and `-v` to log Jira requests to stderr.

Agents that cannot start a local process can use the HTTP endpoint of `jiradiff serve`:

```sh
claude mcp add --transport http jiradiff http://127.0.0.1:8787/mcp --header "Authorization: Bearer $JIRADIFF_TOKEN"
```

## For coding agents

Run `jiradiff --format json`. The JSON always holds the full report (`--brief` changes only text, Markdown and HTML). The shape is stable (`schemaVersion: 1`):

```jsonc
{
  "schemaVersion": 1,
  "mode": "net",                       // "log" adds an "events" array; status events also have "enteredAt" and "seconds"
  "site": "https://example.atlassian.net", "generatedAt": "...",
  "window": { "since": "2026-11-25T09:00:00+00:00", "until": "...", "timezone": "Europe/London" },
  "clock": { "kind": "working", "days": ["mon", "tue", "wed", "thu", "fri"], "hours": "09:00-17:00",  // only with working time: every
             "timezone": "Europe/London", "daySeconds": 28800, "text": "working time: ..." },        // seconds field below is then working seconds
  "scopes": [{ "id": "board:42", "kind": "board", "title": "...", "jql": "...", "boardId": 42, "boardType": "kanban", "columns": [{ "name": "To Do", "statusIds": ["10000"] }] }],
  "fields": { "include": null, "exclude": [], "ignoreBots": false, "showReverted": false },  // the field selection
  "summary": { "issues": 18, "newIssues": 3, "movedToDone": 5, "joinedScope": 1, "leftScope": 0, "comments": 11, "attention": 2, "stalled": 1, "slow": 2, "dueAtRisk": 1, "byScope": [...] },  // byScope[] has "slow" too; "dueAtRisk" (here and in byScope[]) only when due dates were judged
  "stalledDays": 5,                    // the stalled rule's days; null when it was not checked (off, not selected, or a window in the past)
  "attention": [{ "issueKey": "SUP-907", "code": "reopened", "message": "Reopened: Done → In Progress", ... }],  // due_date_at_risk (most at risk first), change items, then slow_for_column (slowest first), then stalled (longest first)
                                       // due_date_at_risk items also have "risk": overdue | likely_late | at_risk
  "issues": [{
    "key": "APP-305", "id": "10305", "url": "...", "projectKey": "APP", "summary": "...", "issueType": "Story", "priority": "Medium",
    "status": "Done", "statusId": "10001", "statusCategory": "done", "assignee": "...",  // values at the end of the window
    "created": "...", "isNew": false, "scopeIds": ["board:42"], "joinedScopeIds": [], "leftScopeIds": [],   // scopeIds: member at the end
    "primaryScopeId": "board:42", "lastChangeAt": "...",                                   // primaryScopeId: the section it is listed in
    "changes": [{
      "key": "status", "field": "Status", "fieldId": "status", "group": "workflow", "kind": "scalar",  // kind: scalar | set | text
      "from": "To Do", "to": "Done", "fromId": "10000", "toId": "10001", "fromCategory": "new", "toCategory": "done",
      "path": ["To Do", "In Progress", "Review", "Done"], "column": { "from": "To Do", "to": "Done", "fromIndex": 0, "toIndex": 3 },
      "added": [], "removed": [],                                                            // set and list fields
      "text": { "added": ["..."], "removed": ["..."] },                                      // text fields
      "count": 3, "authors": ["..."], "firstAt": "...", "lastAt": "...", "reverted": false,
      "steps": [{                                                                            // status only: one per status change in the window
        "at": "...", "from": "Review", "fromId": "10002", "to": "Done", "toId": "10001",    // when it left "from" for "to"
        "enteredAt": "...", "seconds": 518400,                                               // when it entered "from"; elapsed whole seconds in it, rounded down (null when unknown)
        "column": "Review", "columnEnteredAt": "...", "columnSeconds": 518400                // board scopes, columns of the issue's primary scope; the last two only when the step leaves the column
      }]
    }],
    "comments": [{ "id": "...", "author": "...", "authorIsBot": false, "created": "...", "updated": "...", "edited": false, "body": "plain text" }],
    "attention": [...],
    "stalled": {                                                                             // only on stalled issues
      "lastActivityAt": "...", "seconds": 864000,                                            // last change, comment or creation; whole seconds since, to the end of the window
      "status": "In Progress", "statusEnteredAt": "...", "statusSeconds": 1123200,           // time in the current status (null when unknown)
      "column": "In Progress", "columnEnteredAt": "...", "columnSeconds": 1123200            // board scopes: time in the current column (current visit; for the total see flow.seconds)
    },
    "flow": {                                                                                // only when the history judged the card
      "column": "Review", "seconds": 532800, "visits": 2,                                    // total whole seconds in the column over its visits since it was last reopened
      "verdict": "slow",                                                                     // slow | usual: in the column at the end of the window; fast: left it for good in the window
      "ratio": 4.11,                                                                         // seconds / the column's median, 2 decimals; null when the median is 0
      "usual": { "n": 13, "p25Seconds": 86400, "medianSeconds": 129600, "p75Seconds": 172800, "p85Seconds": 178560 }  // the done cards of the column
    },
    "due": { "risk": "likely_late", "dueDate": "2026-11-27", "dueAt": "...", "reason": "due before p50" },  // open cards with a due date the flow section judged, any risk; dueAt: end of the due day (null when not a calendar day)
    "unchanged": true                                                                        // only on issues listed just for being stalled, slow or due at risk: "changes" and "comments" are empty
  }],
  "flow": [{                                                                                 // only when the history was read: per scope
    "scopeId": "board:42", "since": "...", "until": "...", "historyDays": 84,                // the history period: cards done in it make the baseline
    "issuesRead": 418, "truncated": false, "minCards": 10,                                   // cards of the scope in the history; cut at --history-max; done cards a column needs
    "columns": [{ "column": "Review", "n": 64, "enough": true,                               // in-progress columns; enough: n >= minCards ("not enough history" otherwise)
      "p15Seconds": 30000, "p25Seconds": 93600, "medianSeconds": 140400, "p75Seconds": 187200, "p85Seconds": 266400, "meanSeconds": 160000 }],  // null when n is 0
    "slow": [{ "issueKey": "APP-311", "summary": "...", "url": "...", "assignee": "...", "column": "Review", "seconds": 532800, "visits": 2, "verdict": "slow", "ratio": 4.11, "usual": {...} }],  // slowest first
    "fast": [{ "issueKey": "APP-330", ..., "column": "Review", "seconds": 180, "verdict": "fast", ... }],  // passed quickly in the window
    "due": [{ "issueKey": "APP-340", "summary": "...", "url": "...", "assignee": "...",       // only when due dates were judged: the scope's open cards with a due date, most at risk first
      "dueDate": "2026-11-27", "dueAt": "...", "risk": "likely_late", "reason": "due before p50",  // risk: overdue | likely_late | at_risk | unknown | on_track
      "message": "due 27 Nov; half the comparable cards took until 28 Nov or later: likely late",
      "method": "look_alike", "column": "In Progress", "lookAlikes": 12, "stillOpen": 3,     // method: look_alike | rough | none; the comparable cards, done and still open
      "p50At": "...", "p85At": null, "p50LowAt": "...", "p85LowAt": "..." }],               // half / about 85% done by; null when unknown; Low: the earliest they can be
    "dueJudged": false,                                                                      // only for a past window with open cards that have a due date: not judged
    "compare": {                                                                             // Compared with before (see that section)
      "windowMs": 86400000, "strideMs": 604800000,                                           // the window's length; the distance between the earlier windows
                                                                                             // "daySeconds": 28800 with working time: a "d" in "text"
      "current":  { "since": "...", "until": "...", "done": 2, "cycleMedianSeconds": null, "cycleCards": 2,
                    "reopened": 0, "movedBack": 1, "started": 2, "wip": 12 },                // wip null when unknown
      "previous": { ... },                                                                   // the window just before; null when the history does not reach it
      "earlier": [{ ... }],                                                                  // the windows the usual range comes from, oldest first
      "truncated": false,                                                                    // "limit": "..." when no measure can be judged, and why
      "measures": [{                                                                         // attention first, then other changes, usual, not enough history
        "measure": "done",                                                                   // done | cycle_time | reopened | moved_back | started | wip
        "value": 2, "previous": 9,                                                           // cards, or whole seconds for cycle_time; null when unknown
        "usual": { "low": 6, "median": 8, "high": 11, "windows": 11 },                       // the earlier windows
        "verdict": "lower", "previousVerdict": "usual",                                      // higher | lower | usual | not_enough_history ("reason": "..." then)
        "attention": true,                                                                   // flagged in the direction that can delay work
                                                                                             // "tooFewToShowDrop": true on done or started when no value could have been flagged lower
        "text": "Done: 2 cards; previous 24h: 9; usual 6 to 11: fewer than usual; the previous 24h was usual"
      }]
    }
  }],
  "warnings": []
}
```

`issues[]` also holds stalled, slow and due-at-risk issues that did not change (`unchanged: true`, `changes: []`). A stalled card that is also slow has a `stalled` item, not a `slow_for_column` one; find every slow card with `issues[].flow.verdict == "slow"` or `flow[].slow`. Each card is judged once, by its primary scope (`flow[].slow` lists what each scope's own history judged). Count changed issues with `summary.issues` / `byScope[].issues`, or filter out `unchanged`.

All times are ISO 8601 with the offset of `window.timezone`.

## Check it against your Jira: `jiradiff doctor`

Several features rest on how Jira Cloud answers: the JQL it accepts, the date format and time zone of JQL dates, the bulk changelog endpoint, the names of status categories, Flagged and link changes. `jiradiff doctor` tests each of these with your credentials and prints PASS, WARN, FAIL or SKIP per check, with one line of evidence; a WARN or FAIL also says which feature it affects and what to do.

```sh
jiradiff doctor -b 42             # or -F, -p, -q, --view, as for a diff
jiradiff doctor -b 42 -o json     # for agents: id, title, status, detail, feature, hint, requests, ms
jiradiff doctor -b 42 --raw-errors   # Jira's error texts in full, to diagnose locally
```

It is read-only, like every command: only GET requests and the read-only POST queries the diff sends (search, count, bulk changelog); anything else (another method or path, another host, dot segments in the path) is refused before it is sent and never retried, and redirects are not followed. It runs the same client, scope resolution and JQL builders as a diff, on a small sample (the 20 issues updated most recently), so a normal board costs about 20 to 30 requests; the last line says how many. The exit code is 1 when a check fails, else 0.

| Check | What it tests |
|---|---|
| `site` | The credentials and the site: who the API user is |
| `timezone` | The profile time zone is returned and known (JQL dates are written in it) |
| `metadata` | Fields and priorities (the priority rules need three or more) |
| `status-categories` | Every status's category key is `new`, `indeterminate` or `done`, and the category names the JQL uses |
| `scope` | The scope resolves: board type, its filter's JQL, columns and their statuses |
| `board-jql` | The board's JQL with its kanban sub-filter (or `sprint in openSprints()`) is accepted |
| `jql-window` | The window search (`updated >= "yyyy/MM/dd HH:mm"`) with the fields jiradiff asks for, the left-scope search, the page size |
| `jql-date-zone` | Jira reads JQL dates in the profile time zone: an issue is found by its own `updated` time |
| `jql-local` | jiradiff's own JQL reader agrees with Jira on the sample (used for joined and left) |
| `changelog-bulk` | The bulk changelog endpoint, entries per page; else the per-issue fallback and its cost |
| `changelog-complete` | Bulk and per-issue changelogs agree; status changes form an unbroken chain to the current status |
| `jql-stalled` | `statusCategory = "In Progress"` is accepted and matches the issues in that category, compared with the key form `statusCategory = indeterminate` |
| `jql-history` | The 12-week history JQL (`status CHANGED AFTER`, `statusCategory != "Done"`): accepted, card count against the cap, time per page |
| `updated-moves` | `updated` is at or after the newest comment and changelog entry (fields hidden by default, such as Rank, ignored); names the fields of newer entries |
| `dates` | Dates are readable; `duedate` is `YYYY-MM-DD` in fields and changelogs |
| `flagged` | How a change of the field named Flagged appears in the changelog, as the flagged rule reads it; look-alike fields are named, never their values |
| `links` | How a Link change appears, against the "is blocked by" detection; the site's link type names |
| `rate-limit` | 429 or 5xx answers during the run |

The output names issue keys, status, field and link type names only: no credentials, summaries, comments or other issue contents (a link's target key shows as `<key>`), and not the site's name (only whether it is an atlassian.net site; `site` in JSON). Of Jira's error messages it shows only the status, the request (`POST /rest/api/3/search/jql`) and the doctor's own words that occur in the message, such as `Jira names: statusCategory, In Progress`; all other text is dropped, since it may hold values from your data. A scope that cannot be resolved is described without names (for example "ambiguous: 2 matches"). `--raw-errors` shows Jira's error texts in full, for reading them yourself; the last line then says that the output may contain names from your Jira and should be read before it is shared. Paste it when you report a problem. An example, on a site that refuses the bulk changelog:

```text
jiradiff 0.3.0 doctor: read-only checks against your Jira

 PASS  site                Signed in to an atlassian.net site; Jira returned the API user's account  1 req · 182 ms
 PASS  timezone            Profile time zone Europe/Berlin; JQL dates are written in it
 PASS  metadata            412 fields; 5 priorities, highest first: Highest > High > Medium > Low > Lowest  2 reqs · 240 ms
 PASS  status-categories   38 statuses: 7 new, 24 indeterminate, 7 done; category names "In Progress" and "Done" as the JQL uses them  1 req · 130 ms
 PASS  scope               board 42: kanban, filter JQL read, 5 columns with 9 statuses, sub-filter  3 reqs · 410 ms
 ...
 WARN  changelog-bulk      Bulk changelog refused (404); the per-issue read worked: 21 requests for 20 issues, 311 entries  21 reqs · 1630 ms
                          affects: Every diff and the flow history: the changelogs of all issues read
                          do: Each issue then costs a request of its own: a diff of 300 issues about 300 requests, a 12-week history several hundred. Ask your Jira admin about POST /rest/api/3/changelog/bulkfetch, or use shorter windows and --history 0.
 ...
 SKIP  flagged             No Flagged change in the sample or on currently flagged issues
 PASS  links               Field "Link", text "This issue is blocked by <key>"; link types: is blocked by/blocks, clones/is cloned by, relates to/relates to  2 reqs · 380 ms
 PASS  rate-limit          No 429 or 5xx in 38 requests

18 checks: 15 pass, 1 warn, 0 fail, 2 skip · 38 requests (24 GET, 14 read-only POST) · 6.2 s · nothing was changed in Jira
Paste this output when you report a problem: it holds no credentials, summaries or comments.
```

Some assumptions cannot be tested without changing Jira, so the doctor only observes them on existing issues: that a comment or an edit moves `updated` (`updated-moves`), and how Flagged and links are written (`flagged` and `links` SKIP when the scope has no such change).

## How it works, and limits

1. Resolve each scope to JQL. A board uses its saved filter, without `ORDER BY`.
2. Search `(<scope JQL>) AND updated >= <since>`. Also search the scope's projects (from the board, or from `project = ...` in the JQL) for changed issues that no longer match.
3. Fetch the full changelog of those issues (`POST /rest/api/3/changelog/bulkfetch`, with a per-issue fallback), plus their comments.
   With the `stalled` rule on, one more search per scope reads the in-progress issues that did not change lately: `(<scope JQL, with a kanban board's sub-filter>) AND statusCategory = "In Progress" AND updated <= <until − N days> ORDER BY updated ASC`. Jira's `updated` moves on every change, comment and edit, so the search finds the issues quiet that long (but see the limits below: anything else that moves `updated` keeps an issue out); their changelog and comments, fetched with the others in the same bulk request, then decide exactly. The search is capped by `--max-issues` (oldest update first, with a warning), and skipped when the rule is off, not selected, or the window ends in the past.
   The flow history (the usual time per column, slow cards, quick passes) is one more search per scope, and one bulk changelog read for the cards the window read did not fetch; see [Flow history](#flow-history). The diff, `jiradiff explain` and `jiradiff flow` read it.
4. Per issue and field, take the changelog items inside the window. The start value is the "from" of the first item, and the end value is the "to" of the last item. Values shown "at the end of the window" (status, assignee, summary) undo any changes made after `--until`.

Limits:

- Only changes that Jira records in the change history are visible. Comments come from the comment API. Work log entries show only as time-tracking field changes.
- JQL dates have minute precision and use the API user's profile time zone. `jiradiff` handles this and searches one minute early.
- JQL functions that depend on the time (such as `openSprints()`) are evaluated now, not at the start of the window.
- Joined and left are exact only for the fields listed above; otherwise a fallback decides (see above).
- For a window far in the past, many issues outside the scope have changed since its start. Only the first `--max-issues` of them are checked for having left the scope, and a warning says so.
- Issues per scope are capped at 2000 by default (`--max-issues`). A warning says when the cap cuts results.
- Stalled work is checked only for windows that end now: `updated` is the last update today, so it cannot tell what was quiet at a past `--until`. A change that moves `updated` without a changelog entry or comment (a work log, for example) keeps an issue out of the stalled search even when its changelog is quiet.
- The stalled search names the category `statusCategory = "In Progress"`, Jira's English name, because Atlassian's JQL documentation does not say whether the category key (`indeterminate`) is accepted. On a site where that name does not match, the search finds nothing or fails with a warning; the other results are not affected.
- The changelog shows what the API user is allowed to see.

### Flow history

The flow verdicts ([Slow for its column](#slow-for-its-column)) and `jiradiff explain` compare a card's time in a column with the usual time there. That needs a history beyond the window: one more read per scope, on by default in the diff. The diff skips it with `--history 0` or when the pseudo-field `slow` is not selected; `jiradiff fields` never reads it.

- `--history <duration>` sets how far back it goes: `12w` by default, `84d` or `8w` also work; `--history 0` turns it off; from 1 hour to 10 years. Also `history` in the config file or a view, `history` in the `serve` query and in MCP arguments.
- `--history-max <n>` caps the cards per scope (default 3000); the cards updated most recently are kept, and a warning says when the cap cuts. Also `historyMax` in the `serve` query and `history_max` in MCP.
- The search is `(<scope JQL>) AND (status CHANGED AFTER "<until − history>" OR statusCategory = "In Progress" OR (duedate IS NOT EMPTY AND statusCategory != "Done")) ORDER BY updated DESC`, on the scope's JQL without a kanban board's sub-filter, which hides old done cards. The date is written `yyyy/MM/dd HH:mm`, in the API user's profile time zone, like the other JQL dates. It asks for fields only, without comments, and then the full changelogs through the bulk request. Cards the window read already fetched are not read again.
- Cost, an estimate not yet measured on a real site: on a 200-card board with about 15 cards done a week, 12 weeks are about 450 cards, so about 5 search pages and 2 to 15 changelog pages, about 7 to 20 requests. When Jira refuses the bulk changelog request, each card costs a request of its own (about 450); a warning gives the count.
- Nothing is written to disk. `jiradiff serve` (and `jiradiff mcp`) keep each scope's history in memory, for 8 scopes at most: for 6 hours it is reused as it is; after that only the cards updated since the last read are read and merged in; once a day the scope is read again in full, which drops the cards that left it. The command line reads it fresh each run.
- In the tests' fake Jira, the default diff of one scope makes 2 more requests than before (the history search and one changelog page); with an empty history, 1.
- Not yet checked on a real site: that Jira Cloud accepts `status CHANGED AFTER` with this date format and is fast on a 12-week range, and the English category names `"In Progress"` and `"Done"` (as in the stalled search). `jiradiff doctor` checks these on yours (`jql-history`, `jql-stalled`).

## Develop

```sh
nix develop        # Bun, Playwright's browsers and screenshot fonts, all from Nix
jiradiff --help     # run the Nix package built from this checkout; re-enter after source edits
bun install        # dev dependencies only (TypeScript, Bun types, Playwright, Hegel)
bun test           # unit tests and property tests, no network
bun run typecheck
bun run lint       # Biome lint; `bun run format` / `format:check` format with Biome
bun run check      # format check, lint, typecheck and unit tests: what the pre-commit hook runs
bun run build      # dist/jiradiff
bun run test:mobile  # the HTML report in Chromium at 8 widths
bun run shot board out.png  # a screenshot of the interactive viewer (board or diff)
nix flake check    # builds the Nix package; the build runs the unit tests (the pre-push hook)
nix fmt            # formats Nix (nixfmt) and TypeScript and JSON (Biome)
```

Property tests in `test/property/` use [Hegel](https://hegel.dev/) (`@hegeldev/hegel`, a dev dependency with a native library) and run in `bun test` with a fixed seed, in about 1.5 s; `JIRADIFF_PROPERTY=long bun run test:prop` runs 50 times as many random cases (about 1.5 minutes) and keeps failures in `.hegel/` to replay. The Nix build leaves them out because its sandbox has no `node_modules`, and on Linux the dev shell's `bun` is a wrapper that adds libstdc++ to Bun's library path for Hegel's native part.

The dev shell sets `core.hooksPath` to `.githooks`. The hooks run the tools directly when they are on PATH and through `nix develop -c` otherwise, so they also work from an editor or a plain terminal. Skip them with `--no-verify`.

`.git-blame-ignore-revs` lists whole-tree reformat commits: `git blame --ignore-revs-file .git-blame-ignore-revs <file>` skips them, and GitHub reads the file automatically.

Playwright's browsers come from Nix (`PLAYWRIGHT_BROWSERS_PATH`), so the `playwright` version in package.json must match nixpkgs' `playwright-driver`; the dev shell warns when they differ. Coding agents: see [AGENTS.md](AGENTS.md).

`bun run test:mobile` opens the HTML report at widths from 360 px (phone) to 1440 px (desktop), in light and dark mode, with touch input. It fails on horizontal scrolling, anything outside the screen, overlapping parts, tap targets under 44 px, or a function that does not work by touch: tabs, card to issue, the back button, the attention filter, the issue list. It also checks the tabs without JavaScript. Pass a file to check a real report: `bun run test:mobile -- today.html`. Add `--shots <dir>` for screenshots.

The source is plain TypeScript with erasable syntax only, so Node can run it without a build step.

| File | Role |
|---|---|
| `src/cli.ts` | Options, commands, wiring |
| `src/service.ts` | Shared by the CLI, the server and MCP: options to a report, and the lookups |
| `src/server.ts` | `jiradiff serve`: web view, JSON API, MCP over HTTP, access token |
| `src/mcp.ts` | MCP tools and the JSON-RPC handler; the stdio transport |
| `src/errors.ts`, `src/version.ts` | The error types (bad input, not found); the version |
| `src/tui.ts` | The interactive viewer (`jiradiff ui`) |
| `src/render/visual.ts` | Split and unified views: issues as files, fields as hunks |
| `src/render/board.ts` | Board view: columns and cards, with new, moved, changed and ghost cards |
| `src/render/html.ts` | The responsive HTML report (`--format html`) |
| `test/mobile-check.ts` | Browser check of the HTML report at phone, tablet and desktop widths |
| `test/terminal-shot.ts` | Screenshot of the interactive viewer on the sample report, or of `explain` on the sample card, of `flow` on the flow sample, of `blocked` on the blocked sample, of `epics` on the epics sample, or of `pace` on the pace sample (`bun run shot board\|diff\|explain\|flow\|blocked\|epics\|pace`) |
| `flake.nix`, `nix/` | Nix package (`nix run`), dev shell, fonts for screenshots, Doppler secrets |
| `biome.jsonc`, `.githooks/` | Formatter and lint settings; the git hooks |
| `src/render/ansi.ts` | Colour depth, themes, display width, wrapping, control-character removal |
| `src/jira.ts` | Read-only REST client (retries, paging, changelog fallback) |
| `src/scope.ts` | Boards, filters, projects and JQL to scopes, with name matching |
| `src/discover.ts` | Lookup commands (boards, filters, projects, versions, ...) |
| `src/suggest.ts` | "Did you mean" suggestions |
| `src/jql.ts` | Field values at a past time, and a small JQL evaluator for scope membership |
| `src/collect.ts` | Fetch candidate issues, changelogs and comments |
| `src/doctor.ts` | `jiradiff doctor`: read-only checks of jiradiff's assumptions against the user's Jira |
| `src/diff.ts` | Replay the changelog and compute the net change per field |
| `src/timeinstatus.ts` | Time in each status and board column, from the full changelog |
| `src/trend.ts` | Compared with before: per scope, the window against earlier windows of the same length, the verdict rule and its wording |
| `src/flowreport.ts` | The flow section of the diff report: per scope, the baseline table, slow cards and quick passes, and their wording |
| `src/flow.ts` | Column stays, each card's total time per column, what is usual there (median, percentiles), slow or fast verdicts |
| `src/forecast.ts` | When a card that is not done is likely done (look-alike cards: p50 and p85 dates, still-open cards counted as later), rough and not-started fallbacks, and the risk to its due date |
| `src/blocked.ts` | Blocked time by cause (`jiradiff blocked`): work time, blocking links, flags and waiting statuses rebuilt from the changelogs, the overlap, the unknowns; their words, text and JSON |
| `src/render/blockedview.ts`, `blockedhtml.ts` | The blocked table for a terminal, and its page on `jiradiff serve` (`/blocked`) |
| `src/epics.ts` | Risk per epic (`jiradiff epics`): membership, counts, findings, the pace range and the epic's due date; their words, text and JSON |
| `src/render/epicsview.ts`, `epicshtml.ts` | Risk per epic for a terminal, and its page on `jiradiff serve` (`/epics`) |
| `src/pacemath.ts` | The pace model risk per epic and the pace share: whole weeks counted back from now, and the negative binomial's weeks to finish N cards and counts by a time, exact |
| `src/pace.ts` | The scope's pace (`jiradiff pace`): the weekly counts, the questions and their ranges, the unknowns, `--by` and `--cards`; their words, text and JSON |
| `src/render/paceview.ts`, `pacehtml.ts` | The pace for a terminal, and its page on `jiradiff serve` (`/pace`) |
| `src/columnflow.ts` | Cards per column per day (`jiradiff flow`): the daily counts, arrivals and departures rebuilt from the history, the unknown days, the findings; their text and JSON |
| `src/render/flowchart.ts` | The flow chart for a terminal (`jiradiff flow -o visual`) |
| `src/render/flowhtml.ts`, `flowcss.ts` | The flow chart page of `jiradiff serve` (`/flow`): inline SVG, and its stylesheet (hashed in the CSP) |
| `src/explain.ts` | One card's cycle explained (`jiradiff explain`): columns against the baseline, conditions, moves back; its text and JSON |
| `src/render/timeline.ts` | The explanation drawn: the timeline model (visits and gaps in time order, heat steps) and the terminal picture (`-o visual`, the viewer's `e`) |
| `src/render/explainhtml.ts` | The explain page of `jiradiff serve` (`/explain`): heat map in HTML and inline SVG |
| `src/weekly.ts`, `src/render/weeklyhtml.ts` | The weekly summary (`jiradiff weekly`): composed from a 7-day report; its Markdown, text and JSON, and its page (`/weekly`) |
| `src/attention.ts` | "Needs attention" rules |
| `src/risksummary.ts` | The risk summary that opens every output: at risk, slow, changed; its wording and the empty cases |
| `src/briefing.ts` | The briefing (`jira_briefing`, `/api/briefing`): the risk summary, then the cards with a risk ranked and capped, with their evidence; its text and JSON |
| `src/unplanned.ts` | Unplanned work: per scope, the share of the cards started in the window that began within a day of their creation, against the earlier windows; each candidate's evidence and its clear or ambiguous mark |
| `src/unplannedtool.ts` | `jira_unplanned` and `/api/unplanned`: the candidates as text for agents and as JSON |
| `src/fields.ts` | Field groups, kinds and the selector |
| `src/report.ts` | Report model shared by all outputs |
| `src/render/text.ts`, `markdown.ts`, `json.ts` | Compact text, Markdown and JSON output |
