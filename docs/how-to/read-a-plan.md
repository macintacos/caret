# Read a plan

*Audience: anyone reading a plan on caret's review page.*

## Switch between the preview and the source view

caret shows each [version](../reference/glossary.md#version) of a plan on the
[review page](../reference/glossary.md#review-page) in one of two views:

- The [preview](../reference/glossary.md#preview) renders the plan as a document:
    headings, lists, tables, and links as they would appear on a page. Code blocks are
    highlighted and keep the source view's copy and wrap buttons.
- The [source view](../reference/glossary.md#source-view) shows the plan's Markdown as
    stored, with a line number on every row.

A plan opens in the preview. To switch, press `s` or click **Source** beside **Versions**.
The button shows as pressed while the source view is on screen. Your browser remembers the
choice across reviews and restarts.

Switching keeps your place: the other view opens at the part of the plan you were reading.
A link to a heading opens at that heading in either view, and the address bar follows the
heading you are reading in both.

These also work in the preview:

- Cited files open, and the outline and breadcrumbs work.
- The keyboard cursor, which `j` and `k` move, steps one wrapped line at a time.
- Search, opened with `/`, runs over the text as rendered, so a phrase wrapped across
    source lines matches, while link addresses and Markdown markers do not.

When you compare two versions to see what changed, caret shows the source view and hides
the **Source** button. Leaving compare mode returns to the view you chose.

## Show or hide the working detail

A plan can mark where its [working detail](../reference/glossary.md#working-detail)
starts. caret opens that plan on the part before it, with the rest folded under a
**Show detail** button. The button says:

- how many sections and lines are folded;
- how many comments and unsent drafts the detail holds, when there are any;
- that the detail is new or edited, when it changed since the previous version.

Press `f`, or click the button, to show the detail, and again to hide it. Your browser
remembers whether the detail is open for that review, however it was opened, across
reloads and new versions. The next review opens folded. If you hide the detail while
writing a comment in it, caret keeps your text as an unsent draft.

While the detail is folded:

- You can approve the plan or request changes.
- The outline still lists the folded headings, and peeking at one shows its section.
- Going to something in the detail shows it: a heading you pick, a link to a heading, a
    comment you jump to, or a search match you go to with `enter` or `n`.
- The keys for the next heading (`]]`) and for the next and previous comment (`]c` and
    `[c`) can land in the detail, which shows it. Motions that step or scroll, such as `j`
    and `G`, stop at the line above the button.
- caret's search, opened with `/`, counts the matches in the detail. Your browser's own
    find does not look there.

The detail is never folded while you compare two versions. To fold the detail in plans you
write, see [Mark the working detail](review-tool.md#mark-the-working-detail).

## Move between comments

In both views, `j` and `k` also stop on each [comment](../reference/glossary.md#comment)
and each unsent draft's **Resume** marker. The other motions, such as `G`, `gg`, `}`,
`]]`, and search's `n`, pass over them. Press `]c` and `[c` to jump to the next and
previous comment; both wrap at the ends and skip **Resume** markers.

Press `shift+c` to open the comment navigator, a list of the plan's comments. Picking one
puts the cursor on it.

## Change the text size

Set **Base font size** in **Settings → Appearance** to size the preview's body text. The
default is 15px, and the preview's headings and code scale with it.

In a window wide enough for the preview's column, each wrapped line keeps its words at any
zoom. In a narrower window, or beside a
[file preview](../reference/glossary.md#file-preview), the preview rewraps to the space it
has and keeps your place while it does.

## Find your way with the outline

The [outline](../reference/glossary.md#outline) down the left of the plan lists its
headings and marks the one you are reading. Click a heading to go to it.

- Press `\` to filter the outline.
- Press `shift+\` to hide or show it. Your browser remembers a hidden outline.
- Drag the outline's right edge to resize it, or tab to the edge and use the left and
    right arrow keys. Double-click the edge to restore the default width. Your browser
    remembers the width.

With a file open beside the plan, neither a drag nor a double-click widens the outline
past the width that keeps it beside the plan.

The outline folds into a button at the left of the plan's header when:

- the window is under 960px wide;
- a file opened beside the plan would leave the plan too narrow to read at the outline's
    current width;
- you compare versions, so the comparison has the width.

Click the button to open the outline over the plan. While you compare, it lists only the
sections that changed, each with its line count, and clicking one takes you to the change.
Leaving compare mode restores the outline.

On an iPhone Duo, tap the button to open the outline, and tap **Filter headings** to type.
With the phone open and held sideways, the outline stands beside the plan, unless you have
hidden it, until you open a file. The file then takes the right half of the screen, and
closing it brings the outline back.

## Peek at a section

To see a section without leaving your place, rest the pointer on its heading in the
outline, or move to the heading with the arrow keys in the outline's filter. A peek of the
section opens beside the outline. It shows the section as the plan's current view draws
it, cut short with a fade where the section runs on. A heading with only subheadings under
it shows its subheadings' sections.

Once open, the peek follows the pointer or the arrow keys from heading to heading. Press
`s` to flip it to the other view along with the plan. If that view has not drawn the
section yet, the peek closes.

The peek closes when:

- the pointer leaves the outline, or the outline loses focus;
- you turn the mouse wheel, or click;
- you press a key other than the arrow keys, `tab`, `home`, `end`, or `s`;
- you change the filter or pick a heading.

There is no peek while you compare versions.

## Open a file the plan cites

Click the small icon beside a file the agent cited, in either view. A file preview of that
file opens beside the plan, at the head of the file or at the lines the reference names:
`src/mail/send.ts:127-141` opens on line 127. A folder opens its tree instead.

caret recognizes a path in backticks, such as `` `src/mail/send.ts` ``, and a path written
straight into the text, such as `edit src/mail/send.ts next` or
``the retry lives in `attempt_send` (src/mail/send.ts:127-141)``. A link's label belongs
to the link, so it opens the link's target. Outside backticks a path needs a `/` or a `.`,
so `Makefile` gets an icon only in backticks.

caret checks each path against the project folder the agent was working in. A path that
does not exist there stays plain text, with no icon, so an ordinary word or a filename the
agent invented never looks like one you can open. A path that does exist shows exactly as
written, even when its name spells markdown: `app/__init__.py` keeps its underscores
rather than turning bold, and `docs/~draft~.md` keeps its tildes. Text that names no file
renders as markdown as usual.

The preview sets a cited file in the same type as inline code, on a chip of its own
colour, whether or not the agent put it in backticks. A link whose label is prose keeps
the sentence's type.

## Next steps

- Comment on what you read with [Write feedback](write-feedback.md).
- Walk through a whole review in [Review your first plan](../tutorial/first-plan.md).
