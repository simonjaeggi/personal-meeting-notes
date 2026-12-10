# Meetings (Obsidian plugin)

Create formal and informal meeting notes from the command palette, and pick the participants from your [iCloud Contacts](https://github.com/trulsaa/obsidian-icloud-contacts) notes. Create lecture notes numbered by semester week, with the slides attached.

## Features

- **Create formal meeting note** / **Create informal meeting note**: fuzzy-search your contacts folder to add participants, then set a title. The note gets `created`, `modified`, `tags: meeting`, `type`, `date` and `people` properties.
- **Stub links** for people who aren't in your contacts yet. They're written as plain `[[Name]]` links without creating a file, so they resolve once the contact syncs from iCloud.
- **Add person to current meeting**: add participants to an existing meeting note.
- **Show people not yet in contacts**: list every stub that hasn't resolved yet, in meeting participants and course lecturers.
- **Contacts scope** in the settings: contacts folder (with autocomplete), an *Include subfolders* toggle, and excluded folders such as `Archive` or iCloud Contacts' `Deleted`. The settings show how many contacts were found.
- Optional custom templates with `{{title}}`, `{{type}}`, `{{people}}`, `{{date}}`, `{{date:FORMAT}}`, `{{time}}` placeholders.

## Lecture notes

**Create lecture note** asks for the course, the topic and the slides, then creates
`Lectures/<semester>/<course>/<date> W<week> <topic>.md`:

```
Lectures/
  HS26/
    Linear Algebra/
      Linear Algebra.md                 course note: tags: course, semester, lecturer
      2026-10-14 W5 Eigenvalues.md
      2026-10-28 W7 Linear Algebra.md   (no topic given)
      slides/
        LA-04.pdf
```

- **Week numbers come from the semester calendar**, not from counting notes, so a missed lecture doesn't shift the numbering. Set your semesters in the settings, one per line:

  ```
  HS26 | 2026-09-14 | 2026-12-18 | 2026-11-02
  FS27 | 2027-02-15 | 2027-05-28 | 2027-04-06, 2027-04-13
  ```

  Name, first day, last day, then any break dates. Week 1 is the week the semester starts in; each break date takes out the whole week (Mon–Sun) it falls in, so later weeks keep matching the official schedule. In a break week or outside every semester (e.g. exam prep) you're asked for the week number. The settings show today's semester and week.
- **Courses** are the folders in the semester folder. Typing a new name creates the folder and a course note, asks for the lecturer from your contacts (esc skips), and creates an empty slides folder for the course (can be turned off).
- **Slides folder**: by default each course keeps its slides in `<course>/slides/`. Set a separate *Slides folder* to keep them apart from your notes instead, as `<slides folder>/<course>/`, one folder per course. The settings show an example of where a note and its slides end up.
- **Slides**: pick any PDF in the vault (the course's own PDFs come first, then the newest). It's moved to the course's slides folder (links are updated; can be turned off), linked as `slides` and embedded at the top of the note. Optionally an untouched `<name>.original.pdf` copy is kept, so you can write on the slides and still have a clean version, e.g. for flashcards.
- **Import from the device**: the slides picker also offers *Import a PDF from this device…*, which opens Finder (or Files on the iPad) and copies the chosen PDF straight into the course's slides folder.
- **Add slides later**: *Add slides to current lecture* (on an open lecture note) picks or imports a PDF the same way, files it, and embeds it at the top of the note. A second deck is embedded below the first, and `slides` becomes a list.
- **Previous / next**: the new note gets `previous` (the course's latest lecture note) and that note gets `next`.
- Properties: `tags: lecture`, `course`, `semester`, `week`, `date`, `lecturer` (copied from the course note), `slides`, `previous`.
- Optional template with `{{title}}`, `{{course}}`, `{{week}}`, `{{semester}}`, `{{lecturer}}`, `{{slides}}` (the embed), `{{previous}}`, `{{date}}`, `{{time}}`.

### Writing on the slides with Apple Pencil

Obsidian can't take handwriting on PDFs, but it shows annotations saved inside the PDF. Open the slides in an app that edits the file in place, e.g. Markup from the Files app or the Etch plugin, and the embed in the lecture note shows your writing. Apps that import a copy (GoodNotes, Notability) or plugins that save ink to a separate file won't show up in the embed.

## What counts as a contact

A note is offered in the participant search when:

- it's a Markdown (`.md`) note in the contacts folder set in the plugin settings (directly inside it, or in a subfolder if *Include subfolders* is on),
- it isn't inside an excluded folder (default: `Deleted`, `Archive`), and
- it isn't `Errors.md` at the top of the contacts folder (the iCloud Contacts error log).

No particular properties are required, so notes you write by hand work as well as notes synced by iCloud Contacts. The search matches:

- the **file name**, e.g. `Jane Doe.md`,
- any **`aliases`** in the frontmatter, e.g. `aliases: [Jane, JD]`,
- a **`name`** property, if it's plain text.

Meeting notes link to the file name (`[[Jane Doe]]`), so a stub like `[[Max Muster]]` resolves as soon as a contact note named `Max Muster.md` exists.

## Install

Copy `main.js`, `manifest.json` and `styles.css` to `<vault>/.obsidian/plugins/personal-meeting-notes/`, then enable **Meetings** under Settings → Community plugins. Set the contacts and meetings folders in the plugin settings, and add a semester to use lecture notes. Requires Obsidian 1.4.10 or later.

---

Created with [Claude](https://claude.ai).
