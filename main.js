"use strict";

const {
  Plugin,
  Modal,
  SuggestModal,
  AbstractInputSuggest,
  Notice,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  normalizePath,
  prepareFuzzySearch,
  moment,
} = require("obsidian");

const DEFAULT_SETTINGS = {
  contactsFolder: "Contacts",
  contactsRecursive: false,
  contactsExclude: "Deleted\nArchive",
  meetingsFolder: "Meetings",
  formalTemplate: "",
  informalTemplate: "",
  openInNewTab: true,
  lecturesFolder: "Lectures",
  // One semester per line: "Name | start | end | optional break dates, comma-separated".
  semesters: "",
  lectureTemplate: "",
  // Empty: slides go to <course>/slides/. Set: <slidesFolder>/<course>/.
  slidesFolder: "",
  createSlidesFolder: true,
  moveSlides: true,
  keepOriginalSlides: false,
};

// Built-in note bodies. Frontmatter is added by the plugin, so templates only need the body.
// Meetings: {{title}} {{type}} {{people}}
// Lectures: {{title}} {{course}} {{week}} {{semester}} {{lecturer}} {{slides}} {{previous}}
// Both: {{date}} {{date:FORMAT}} {{time}} {{time:FORMAT}}
const DEFAULT_BODIES = {
  lecture: [
    "{{slides}}",
    "",
    "## Key points",
    "- ",
    "## Questions",
    "- ",
    "## To review",
    "- [ ] ",
    "",
  ].join("\n"),
  formal: [
    "## Agenda",
    "- ",
    "## Minutes",
    "- ",
    "## Decisions",
    "- ",
    "## Action items",
    "- [ ] ",
    "",
  ].join("\n"),
  informal: ["## Discussed", "- ", "## Follow-ups", "- [ ] ", ""].join("\n"),
};

// ---------- helpers ----------

const toArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

// "[[Contacts/Jane Doe|Jane]]" -> "Contacts/Jane Doe"
const stripLink = (s) =>
  String(s).trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();

// "Contacts/Jane Doe" -> "Jane Doe"
const displayName = (link) => link.split("/").pop();

const sanitizeName = (s) =>
  s.replace(/[\\/:*?"<>|#^[\]]/g, "").replace(/\s+/g, " ").trim();

const formatList = (names) =>
  names.length <= 1
    ? names.join("")
    : names.slice(0, -1).join(", ") + " & " + names[names.length - 1];

// Opens the system file picker (Finder, or Files on iPad). Must be called straight from a click
// or key press. Resolves to the chosen File, or null if the picker was dismissed.
const pickDeviceFile = (accept) =>
  new Promise((resolve) => {
    const input = document.body.createEl("input", { type: "file", attr: { accept, style: "position:fixed;left:-9999px;opacity:0" } });
    let done = false;
    const finish = (file) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => finish(input.files?.[0] || null));
    input.addEventListener("cancel", () => finish(null));
    input.click();
  });

// A line that is only a PDF embed, e.g. ![[LA-04.pdf]] or ![[LA-04.pdf#page=3|400]].
const PDF_EMBED = /^!\[\[[^\]]+\.pdf(#[^\]|]*)?(\|[^\]]*)?\]\]\s*$/i;

const hasTag = (fm, tag) => toArray(fm?.tags).some((t) => String(t).replace(/^#/, "") === tag);

// ---------- semesters ----------
// Days are handled as UTC midnights so week maths isn't thrown off by daylight saving.

const DAY = 86400000;

// "2026-09-14" -> Date, or null if it isn't a real calendar date.
const parseDay = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return isNaN(d) || d.toISOString().slice(0, 10) !== s ? null : d;
};

const mondayOf = (d) => new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY);

const SEMESTER_FORMAT = "Name | YYYY-MM-DD | YYYY-MM-DD | optional break dates";

// Parses the semesters setting. Each break date takes out the whole week (Mon–Sun) it falls in.
function parseSemesters(text) {
  const semesters = [];
  const errors = [];
  String(text || "")
    .split("\n")
    .forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith("//")) return;
      const fail = (msg) => errors.push(`Line ${i + 1}: ${msg}`);
      const parts = line.split("|").map((p) => p.trim());
      if (parts.length < 3 || parts.length > 4) return fail(`expected "${SEMESTER_FORMAT}"`);
      const [name, s, e, breaks = ""] = parts;
      if (!name || sanitizeName(name) !== name) return fail(`"${name}" can't be used as a folder name`);
      const start = parseDay(s);
      const end = parseDay(e);
      if (!start) return fail(`"${s}" isn't a date like 2026-09-14`);
      if (!end) return fail(`"${e}" isn't a date like 2026-12-18`);
      if (end < start) return fail("the end date is before the start date");
      const breakWeeks = new Set();
      for (const b of breaks.split(",").map((x) => x.trim()).filter(Boolean)) {
        const d = parseDay(b);
        if (!d) return fail(`break "${b}" isn't a date like 2026-11-02`);
        breakWeeks.add(mondayOf(d).getTime());
      }
      if (semesters.some((x) => x.name === name)) return fail(`"${name}" is listed twice`);
      semesters.push({ name, start, end, breakWeeks: [...breakWeeks] });
    });
  return { semesters, errors };
}

// The semester a day belongs to and its teaching week, counted from the semester's first week
// with break weeks skipped. week is null in a break week or outside every semester; then the
// semester is the latest one that has started (exam period), else the next one to start.
function semesterWeek(semesters, day) {
  const sem = semesters.find((s) => day >= s.start && day <= s.end);
  if (!sem) {
    const started = semesters.filter((s) => s.start <= day).sort((a, b) => b.start - a.start);
    const upcoming = semesters.filter((s) => s.start > day).sort((a, b) => a.start - b.start);
    const fallback = started[0] || upcoming[0] || null;
    return { semester: fallback, week: null, reason: "outside" };
  }
  const first = mondayOf(sem.start).getTime();
  const monday = mondayOf(day).getTime();
  if (sem.breakWeeks.includes(monday)) return { semester: sem, week: null, reason: "break" };
  const skipped = sem.breakWeeks.filter((b) => b >= first && b < monday).length;
  return { semester: sem, week: Math.round((monday - first) / (7 * DAY)) + 1 - skipped, reason: null };
}

// ---------- plugin ----------

module.exports = class PersonalMeetingNotes extends Plugin {
  async onload() {
    await this.loadSettings();

    this.addCommand({
      id: "create-formal-meeting",
      name: "Create formal meeting note",
      callback: () => this.createMeeting("formal"),
    });

    this.addCommand({
      id: "create-informal-meeting",
      name: "Create informal meeting note",
      callback: () => this.createMeeting("informal"),
    });

    this.addCommand({
      id: "add-person-to-meeting",
      name: "Add person to current meeting",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const ok = file && this.isMeeting(file);
        if (checking) return !!ok;
        if (ok) this.addPeopleTo(file);
        return true;
      },
    });

    this.addCommand({
      id: "create-lecture-note",
      name: "Create lecture note",
      callback: () => this.createLecture(),
    });

    this.addCommand({
      id: "add-slides-to-lecture",
      name: "Add slides to current lecture",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const ok = file && hasTag(this.frontmatter(file), "lecture");
        if (checking) return !!ok;
        if (ok) this.addSlidesTo(file);
        return true;
      },
    });

    this.addCommand({
      id: "show-missing-people",
      name: "Show people not yet in contacts",
      callback: () => this.showMissing(),
    });

    this.addSettingTab(new MeetingSettingTab(this.app, this));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // "" means the vault root.
  contactsRoot() {
    const p = normalizePath((this.settings.contactsFolder || "").trim() || "/");
    return p === "/" ? "" : p;
  }

  contactsFolderExists() {
    const root = this.contactsRoot();
    return !root || this.app.vault.getAbstractFileByPath(root) instanceof TFolder;
  }

  // One entry per line (commas also work). An entry with a "/" is a full folder path from the
  // vault root; a plain name (e.g. "Archive") excludes any subfolder with that name.
  getExcludes() {
    return (this.settings.contactsExclude || "")
      .split(/[\n,]/)
      .map((e) => e.trim().replace(/^\/+|\/+$/g, ""))
      .filter(Boolean);
  }

  isContactFile(file, root = this.contactsRoot(), excludes = this.getExcludes()) {
    if (file.extension !== "md" || !file.parent) return false;
    const parent = file.parent.path === "/" ? "" : file.parent.path;
    if (root && parent !== root && !parent.startsWith(root + "/")) return false;
    if (!this.settings.contactsRecursive && parent !== root) return false;
    if (parent === root && file.basename === "Errors") return false; // iCloud Contacts error log

    const inner = root ? parent.slice(root.length).replace(/^\//, "") : parent;
    const segments = inner ? inner.toLowerCase().split("/") : [];
    for (const ex of excludes) {
      if (ex.includes("/")) {
        const p = normalizePath(ex);
        if (parent === p || parent.startsWith(p + "/")) return false;
      } else if (segments.includes(ex.toLowerCase())) {
        return false;
      }
    }
    return true;
  }

  getContacts() {
    const root = this.contactsRoot();
    const excludes = this.getExcludes();
    return this.app.vault
      .getMarkdownFiles()
      .filter((f) => this.isContactFile(f, root, excludes))
      .map((f) => {
        const fm = this.app.metadataCache.getFileCache(f)?.frontmatter || {};
        const aliases = [...toArray(fm.aliases), ...toArray(fm.name)].filter(
          (a) => typeof a === "string" && a !== f.basename
        );
        return {
          file: f,
          name: f.basename,
          link: this.app.metadataCache.fileToLinktext(f, ""),
          aliases,
        };
      });
  }

  frontmatter(file) {
    return this.app.metadataCache.getFileCache(file)?.frontmatter;
  }

  isMeeting(file) {
    return hasTag(this.frontmatter(file), "meeting");
  }

  // Resolves to an array of link texts, or null if cancelled.
  pickPeople(initial = [], placeholder = "Who was part? Type a name…") {
    if (!this.contactsFolderExists()) {
      new Notice(
        `Contacts folder "${this.settings.contactsFolder}" not found. Set it in Settings → Meetings. You can still add people as stubs.`,
        8000
      );
    }
    return new Promise((resolve) => {
      const selected = [...initial];
      const open = () =>
        new PersonSuggestModal(this.app, this, selected, placeholder, (result) => {
          if (result.kind === "cancel") return resolve(null);
          if (result.kind === "done") return resolve(selected);
          const link = sanitizeName(result.link);
          if (link && !selected.includes(link)) selected.push(link);
          open();
        }).open();
      open();
    });
  }

  prompt(opts) {
    return new Promise((resolve) => new TextPromptModal(this.app, opts, resolve).open());
  }

  async createMeeting(type) {
    const people = await this.pickPeople();
    if (people === null) return;

    const names = people.map(displayName);
    const chatTitle = names.length ? `Chat with ${formatList(names)}` : "Chat";
    const title = await this.prompt({
      heading: type === "formal" ? "Formal meeting: title" : "Informal meeting: topic",
      placeholder: type === "formal" ? "Meeting title" : "Topic (optional)",
      value: type === "informal" ? chatTitle : "",
    });
    if (title === null) return;

    const now = moment();
    const finalTitle = sanitizeName(title) || (type === "formal" ? "Meeting" : chatTitle);

    const folder = normalizePath(this.settings.meetingsFolder);
    await this.ensureFolder(folder);
    const path = this.uniquePath(folder, sanitizeName(`${now.format("YYYY-MM-DD")} ${finalTitle}`));

    const body = await this.renderBody(type, { title: finalTitle, date: now, people });
    const file = await this.app.vault.create(path, body);

    await this.app.fileManager.processFrontMatter(file, (fm) => {
      const stamp = now.format("YYYY-MM-DDTHH:mm:ssZ");
      if (fm.created == null) fm.created = stamp;
      fm.modified = stamp;
      const tags = toArray(fm.tags).map(String);
      if (!tags.includes("meeting")) tags.push("meeting");
      fm.tags = tags;
      fm.type = type;
      fm.date = now.format("YYYY-MM-DD");
      fm.people = people.map((p) => `[[${p}]]`);
    });

    const leaf = this.app.workspace.getLeaf(this.settings.openInNewTab ? "tab" : false);
    await leaf.openFile(file);
    this.placeCursor(leaf);
  }

  async addPeopleTo(file) {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const existing = toArray(fm?.people).filter((p) => typeof p === "string").map(stripLink);
    const result = await this.pickPeople(existing);
    if (result === null) return;
    const added = result.slice(existing.length);
    if (!added.length) return;
    await this.app.fileManager.processFrontMatter(file, (f) => {
      f.people = [...toArray(f.people), ...added.map((p) => `[[${p}]]`)];
      f.modified = moment().format("YYYY-MM-DDTHH:mm:ssZ");
    });
    new Notice(`Added ${formatList(added.map(displayName))}`);
  }

  async showMissing() {
    const missing = new Map();
    for (const f of this.app.vault.getMarkdownFiles()) {
      const fm = this.frontmatter(f);
      // Meeting participants, and lecturers on course notes (lecture notes repeat those).
      const people = hasTag(fm, "meeting") ? fm.people : hasTag(fm, "course") ? fm.lecturer : null;
      for (const raw of toArray(people)) {
        if (typeof raw !== "string") continue;
        const link = stripLink(raw);
        if (!link || this.app.metadataCache.getFirstLinkpathDest(link, f.path)) continue;
        const entry = missing.get(link) || { name: link, files: [] };
        entry.files.push(f);
        missing.set(link, entry);
      }
    }
    if (!missing.size) {
      new Notice("Everyone in your meeting and course notes has a contact note.");
      return;
    }
    new MissingPeopleModal(this.app, [...missing.values()]).open();
  }

  async renderBody(type, ctx) {
    const peopleList = ctx.people.length ? ctx.people.map((p) => `- [[${p}]]`).join("\n") : "- ";
    const key = type === "formal" ? "formalTemplate" : "informalTemplate";
    return this.renderTemplate(key, type, ctx.date, { title: ctx.title, type, people: peopleList });
  }

  // Reads the template set under settings[key] (or the built-in body) and fills in the
  // placeholders. Unknown {{placeholders}} are left as they are.
  async renderTemplate(key, type, date, vars) {
    let tpl = DEFAULT_BODIES[type];
    const tplPath = (this.settings[key] || "").trim();
    if (tplPath) {
      const p = normalizePath(tplPath.endsWith(".md") ? tplPath : `${tplPath}.md`);
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFile) tpl = await this.app.vault.read(f);
      else new Notice(`Template not found: ${p}. Using the built-in one.`);
    }
    return tpl
      .replace(/{{date(?::([^}]+))?}}/g, (_, fmt) => date.format(fmt || "YYYY-MM-DD"))
      .replace(/{{time(?::([^}]+))?}}/g, (_, fmt) => date.format(fmt || "HH:mm"))
      .replace(/{{(\w+)}}/g, (m, k) => (k in vars ? vars[k] : m))
      .replace(/^\n+/, ""); // e.g. an empty {{slides}} on the first line
  }

  // ---------- lectures ----------

  lecturesRoot() {
    const p = normalizePath((this.settings.lecturesFolder || "").trim() || "/");
    return p === "/" ? "" : p;
  }

  semesterFolder(semester) {
    const root = this.lecturesRoot();
    return root ? `${root}/${semester.name}` : semester.name;
  }

  // Courses are the subfolders of the semester folder. The course note inside has the
  // course's name, e.g. Lectures/HS26/Linear Algebra/Linear Algebra.md.
  getCourses(semester) {
    const folder = this.app.vault.getAbstractFileByPath(this.semesterFolder(semester));
    if (!(folder instanceof TFolder)) return [];
    return folder.children
      .filter((c) => c instanceof TFolder)
      .map((c) => this.courseAt(c.path, c.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // One slides folder per course, shared by all its lectures.
  slidesFolderFor(course) {
    const root = normalizePath((this.settings.slidesFolder || "").trim() || "/");
    if (root === "/") return `${course.folder}/slides`;
    return `${root}/${course.name}`;
  }

  courseAt(folder, name) {
    const file = this.app.vault.getAbstractFileByPath(`${folder}/${name}.md`);
    return { name, folder, file: file instanceof TFile ? file : null };
  }

  pickCourse(semester) {
    return new Promise((resolve) =>
      new CourseSuggestModal(this.app, semester, this.getCourses(semester), (name) => {
        if (name === null) return resolve(null);
        const existing = this.getCourses(semester).find((c) => c.name === name);
        resolve(existing || this.courseAt(`${this.semesterFolder(semester)}/${name}`, name));
      }).open()
    );
  }

  // Creates the course note (and folder) if it's missing, asking for the lecturer.
  // Resolves to the course with its file, or null if cancelled.
  async ensureCourseNote(course, semester) {
    if (course.file) return course;
    const lecturers = await this.pickPeople([], `Lecturer of ${course.name}? Type a name, or esc to skip…`);
    await this.ensureFolder(course.folder);
    if (this.settings.createSlidesFolder) await this.ensureFolder(this.slidesFolderFor(course));
    const file = await this.app.vault.create(`${course.folder}/${course.name}.md`, "## Notes\n- \n");
    const stamp = moment().format("YYYY-MM-DDTHH:mm:ssZ");
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.created = stamp;
      fm.modified = stamp;
      fm.tags = ["course"];
      fm.semester = semester.name;
      fm.lecturer = (lecturers || []).map((p) => `[[${p}]]`);
    });
    return { ...course, file, lecturer: (lecturers || []).map((p) => `[[${p}]]`) };
  }

  // Lecture notes whose course property links to this course note, oldest first.
  lecturesOf(courseFile) {
    return this.app.vault
      .getMarkdownFiles()
      .map((f) => ({ f, fm: this.frontmatter(f) }))
      .filter(({ f, fm }) => {
        if (!hasTag(fm, "lecture") || typeof fm.course !== "string") return false;
        const dest = this.app.metadataCache.getFirstLinkpathDest(stripLink(fm.course), f.path);
        return dest === courseFile;
      })
      .sort(
        (a, b) =>
          String(a.fm.date || "").localeCompare(String(b.fm.date || "")) ||
          (Number(a.fm.week) || 0) - (Number(b.fm.week) || 0) ||
          a.f.stat.ctime - b.f.stat.ctime
      )
      .map(({ f }) => f);
  }

  // Resolves to a PDF in the vault, { upload: Promise<File|null> } for a file from the device,
  // or null for none.
  pickSlides(course, allowNone = true) {
    const folders = [course.folder, this.slidesFolderFor(course)];
    return new Promise((resolve) =>
      new SlidesSuggestModal(this.app, course, folders, allowNone, resolve).open()
    );
  }

  // Asks for the slides and files them: a vault PDF is moved to the slides folder (if that's
  // on), a PDF from the device is copied there. Resolves to the TFile, or null.
  async chooseSlides(course, allowNone = true) {
    const choice = await this.pickSlides(course, allowNone);
    if (!choice) return null;
    const pdf = choice instanceof TFile ? choice : await this.importSlides(await choice.upload, course);
    return pdf ? this.fileSlides(pdf, course) : null;
  }

  async importSlides(file, course) {
    if (!file) return null;
    const folder = this.slidesFolderFor(course);
    await this.ensureFolder(folder);
    const base = sanitizeName(file.name.replace(/\.pdf$/i, "")) || "Slides";
    const pdf = await this.app.vault.createBinary(this.uniquePath(folder, base, "pdf"), await file.arrayBuffer());
    new Notice(`Imported ${pdf.name} to ${folder}`);
    return pdf;
  }

  // The course a lecture note belongs to: its course link, else the folder it's in.
  courseOfLecture(file) {
    const fm = this.frontmatter(file) || {};
    const dest =
      typeof fm.course === "string"
        ? this.app.metadataCache.getFirstLinkpathDest(stripLink(fm.course), file.path)
        : null;
    if (dest instanceof TFile) return { name: dest.basename, folder: dest.parent.path, file: dest };
    const folder = file.parent?.path || "/";
    return { name: file.parent?.name || "Lectures", folder, file: null };
  }

  // Adds slides to an existing lecture note: a slides property (a list once there are several)
  // and an embed at the top, below any slides already embedded.
  async addSlidesTo(file) {
    const course = this.courseOfLecture(file);
    const pdf = await this.chooseSlides(course, false);
    if (!pdf) return;
    const linktext = this.app.metadataCache.fileToLinktext(pdf, file.path, false);
    const existing = toArray(this.frontmatter(file)?.slides).filter((s) => typeof s === "string");
    if (existing.some((s) => stripLink(s) === linktext)) {
      new Notice(`${pdf.name} is already attached to this lecture.`);
      return;
    }

    await this.app.vault.process(file, (text) => {
      const head = text.match(/^---\n[\s\S]*?\n---[ \t]*(\n|$)/)?.[0] || "";
      const lines = text.slice(head.length).split("\n");
      let i = 0;
      let lastEmbed = -1;
      while (i < lines.length && (lines[i].trim() === "" || PDF_EMBED.test(lines[i]))) {
        if (PDF_EMBED.test(lines[i])) lastEmbed = i;
        i++;
      }
      const embed = `![[${linktext}]]`;
      if (lastEmbed >= 0) lines.splice(lastEmbed + 1, 0, embed);
      else lines.splice(0, i, embed, "");
      return head + lines.join("\n");
    });

    await this.app.fileManager.processFrontMatter(file, (fm) => {
      const link = `[[${linktext}]]`;
      fm.slides = existing.length ? [...existing, link] : link;
      fm.modified = moment().format("YYYY-MM-DDTHH:mm:ssZ");
    });
    new Notice(`Added ${pdf.name}`);
  }

  // Moves the PDF into the course's slides folder (links to it are updated by Obsidian) and
  // optionally keeps an untouched copy next to it, for writing on the original.
  async fileSlides(pdf, course) {
    if (this.settings.moveSlides) {
      const folder = this.slidesFolderFor(course);
      if (pdf.parent?.path !== folder) {
        await this.ensureFolder(folder);
        await this.app.fileManager.renameFile(pdf, this.uniquePath(folder, pdf.basename, "pdf"));
      }
    }
    if (this.settings.keepOriginalSlides) {
      const prefix = pdf.parent && pdf.parent.path !== "/" ? `${pdf.parent.path}/` : "";
      const copy = normalizePath(`${prefix}${pdf.basename}.original.pdf`);
      if (!this.app.vault.getAbstractFileByPath(copy)) await this.app.vault.copy(pdf, copy);
    }
    return pdf;
  }

  async createLecture() {
    const { semesters, errors } = parseSemesters(this.settings.semesters);
    if (errors.length) new Notice(`Semesters setting: ${errors[0]}`, 8000);
    if (!semesters.length) {
      new Notice("Add a semester under Settings → Meetings → Lectures first.", 8000);
      return;
    }

    const now = moment();
    const info = semesterWeek(semesters, parseDay(now.format("YYYY-MM-DD")));
    const semester = info.semester;

    let course = await this.pickCourse(semester);
    if (!course) return;

    let week = info.week;
    if (week === null) {
      const why =
        info.reason === "break"
          ? `Today is in a break week of ${semester.name}.`
          : `Today is outside ${semester.name} (${semester.start.toISOString().slice(0, 10)} to ${semester.end
              .toISOString()
              .slice(0, 10)}).`;
      const answer = await this.prompt({
        heading: `${course.name}: which week?`,
        placeholder: "Week number",
        hint: `${why} Enter the week this lecture belongs to.`,
      });
      if (answer === null) return;
      week = parseInt(answer, 10);
      if (!(week > 0) || String(week) !== answer.trim()) {
        new Notice(`"${answer}" isn't a week number.`);
        return;
      }
    }

    course = await this.ensureCourseNote(course, semester);
    if (!course) return;

    const topic = await this.prompt({
      heading: `${course.name} · Week ${week}: topic`,
      placeholder: "Topic (optional)",
    });
    if (topic === null) return;

    const slides = await this.chooseSlides(course);

    const title = sanitizeName(topic) || course.name;
    const date = now.format("YYYY-MM-DD");
    const path = this.uniquePath(course.folder, sanitizeName(`${date} W${week} ${title}`));
    const previous = this.lecturesOf(course.file).filter((f) => f.path !== path).pop() || null;

    const link = (f, from) => `[[${this.app.metadataCache.fileToLinktext(f, from)}]]`;
    const courseFm = this.frontmatter(course.file) || {};
    const lecturer = course.lecturer || toArray(courseFm.lecturer).filter((l) => typeof l === "string");
    const slidesLink = slides ? this.app.metadataCache.fileToLinktext(slides, path, false) : null;

    const body = await this.renderTemplate("lectureTemplate", "lecture", now, {
      title,
      course: link(course.file, path),
      week: String(week),
      semester: semester.name,
      lecturer: lecturer.join(", "),
      slides: slidesLink ? `![[${slidesLink}]]` : "",
      previous: previous ? link(previous, path) : "",
    });
    const file = await this.app.vault.create(path, body);

    const stamp = now.format("YYYY-MM-DDTHH:mm:ssZ");
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      if (fm.created == null) fm.created = stamp;
      fm.modified = stamp;
      const tags = toArray(fm.tags).map(String);
      if (!tags.includes("lecture")) tags.push("lecture");
      fm.tags = tags;
      fm.course = link(course.file, path);
      fm.semester = semester.name;
      fm.week = week;
      fm.date = date;
      if (lecturer.length) fm.lecturer = lecturer;
      if (slidesLink) fm.slides = `[[${slidesLink}]]`;
      if (previous) fm.previous = link(previous, path);
    });

    if (previous) {
      await this.app.fileManager.processFrontMatter(previous, (fm) => {
        if (fm.next == null || fm.next === "") fm.next = link(file, previous.path);
      });
    }

    const leaf = this.app.workspace.getLeaf(this.settings.openInNewTab ? "tab" : false);
    await leaf.openFile(file);
    this.placeCursor(leaf);
  }

  async ensureFolder(folder) {
    if (folder === "/" || this.app.vault.getAbstractFileByPath(folder)) return;
    try {
      await this.app.vault.createFolder(folder);
    } catch (e) {
      // Folder may have been created in the meantime.
    }
  }

  uniquePath(folder, base, ext = "md") {
    const prefix = folder === "/" ? "" : `${folder}/`;
    let path = normalizePath(`${prefix}${base}.${ext}`);
    for (let i = 2; this.app.vault.getAbstractFileByPath(path); i++) {
      path = normalizePath(`${prefix}${base} ${i}.${ext}`);
    }
    return path;
  }

  // Put the cursor on the first empty bullet so you can start typing straight away.
  placeCursor(leaf) {
    const editor = leaf.view?.editor;
    if (!editor) return;
    for (let i = 0; i < editor.lineCount(); i++) {
      const line = editor.getLine(i);
      if (/^- (\[ \] )?$/.test(line)) {
        editor.setCursor({ line: i, ch: line.length });
        editor.focus();
        return;
      }
    }
  }
};

// ---------- modals ----------

class PersonSuggestModal extends SuggestModal {
  constructor(app, plugin, selected, placeholder, onResult) {
    super(app);
    this.selected = selected;
    this.onResult = onResult;
    this.chosen = false;
    this.contacts = plugin.getContacts();
    this.limit = 50;
    this.emptyStateText = "No matches";
    this.setPlaceholder(
      selected.length ? `Added: ${formatList(selected.map(displayName))}. Add another…` : placeholder
    );
    this.setInstructions([
      { command: "↑↓", purpose: "navigate" },
      { command: "↵", purpose: "add" },
      { command: "esc", purpose: selected.length ? "done" : "cancel" },
    ]);
  }

  getSuggestions(query) {
    const q = query.trim();
    const available = this.contacts.filter((c) => !this.selected.includes(c.link));

    if (!q) {
      return [
        { kind: "done" },
        ...available
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => ({ kind: "contact", contact: c })),
      ];
    }

    const fuzzy = prepareFuzzySearch(q);
    const matches = [];
    for (const c of available) {
      let best = null;
      for (const text of [c.name, ...c.aliases]) {
        const m = fuzzy(text);
        if (m && (!best || m.score > best.score)) best = m;
      }
      if (best) matches.push({ kind: "contact", contact: c, score: best.score });
    }
    matches.sort((a, b) => b.score - a.score);

    const lower = q.toLowerCase();
    const exact = this.contacts.some((c) =>
      [c.name, ...c.aliases].some((t) => t.toLowerCase() === lower)
    );
    if (!exact && !this.selected.includes(sanitizeName(q))) {
      matches.push({ kind: "stub", name: q });
    }
    return matches;
  }

  renderSuggestion(item, el) {
    if (item.kind === "done") {
      el.addClass("pmn-done");
      el.setText(
        this.selected.length
          ? `✓ Done (${this.selected.length} ${this.selected.length === 1 ? "person" : "people"})`
          : "Continue without people"
      );
    } else if (item.kind === "contact") {
      el.createDiv({ text: item.contact.name });
      if (item.contact.aliases.length) {
        el.createEl("small", { text: item.contact.aliases.join(", "), cls: "pmn-muted" });
      }
    } else {
      el.addClass("pmn-stub");
      el.createDiv({ text: `+ Add “${sanitizeName(item.name)}” as stub` });
      el.createEl("small", { text: "Not in contacts yet. Links up once the contact syncs.", cls: "pmn-muted" });
    }
  }

  selectSuggestion(value, evt) {
    this.chosen = true;
    super.selectSuggestion(value, evt);
  }

  onChooseSuggestion(item) {
    if (item.kind === "done") this.onResult({ kind: "done" });
    else if (item.kind === "contact") this.onResult({ kind: "add", link: item.contact.link });
    else this.onResult({ kind: "add", link: item.name });
  }

  onClose() {
    if (!this.chosen) this.onResult({ kind: this.selected.length ? "done" : "cancel" });
  }
}

class TextPromptModal extends Modal {
  constructor(app, { heading, placeholder = "", value = "", hint = "" }, onResult) {
    super(app);
    this.heading = heading;
    this.placeholder = placeholder;
    this.value = value;
    this.hint = hint;
    this.onResult = onResult;
    this.submitted = false;
  }

  onOpen() {
    this.titleEl.setText(this.heading);
    if (this.hint) this.contentEl.createEl("p", { text: this.hint, cls: "pmn-muted pmn-hint" });
    const input = this.contentEl.createEl("input", {
      type: "text",
      cls: "pmn-input",
      attr: { placeholder: this.placeholder },
    });
    input.value = this.value;
    this.contentEl.createEl("small", { text: "↵ create · esc cancel", cls: "pmn-muted" });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        this.submitted = true;
        const v = input.value.trim();
        this.close();
        this.onResult(v);
      }
    });
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }

  onClose() {
    this.contentEl.empty();
    if (!this.submitted) this.onResult(null);
  }
}

class MissingPeopleModal extends SuggestModal {
  constructor(app, entries) {
    super(app);
    this.entries = entries.sort((a, b) => a.name.localeCompare(b.name));
    this.setPlaceholder("People in meeting and course notes without a contact note");
    this.setInstructions([{ command: "↵", purpose: "open latest meeting with them" }]);
  }

  getSuggestions(query) {
    const q = query.toLowerCase();
    return this.entries.filter((e) => e.name.toLowerCase().includes(q));
  }

  renderSuggestion(entry, el) {
    el.createDiv({ text: entry.name });
    const n = entry.files.length;
    el.createEl("small", { text: `${n} note${n === 1 ? "" : "s"}`, cls: "pmn-muted" });
  }

  onChooseSuggestion(entry) {
    const latest = [...entry.files].sort((a, b) => b.stat.ctime - a.stat.ctime)[0];
    this.app.workspace.getLeaf(false).openFile(latest);
  }
}

// Picks a course from the semester folder, or names a new one. Resolves to a name or null.
class CourseSuggestModal extends SuggestModal {
  constructor(app, semester, courses, onResult) {
    super(app);
    this.courses = courses;
    this.onResult = onResult;
    this.chosen = false;
    this.emptyStateText = "Type a course name";
    this.setPlaceholder(
      courses.length ? `Which course? (${semester.name})` : `First course of ${semester.name}? Type its name…`
    );
    this.setInstructions([
      { command: "↑↓", purpose: "navigate" },
      { command: "↵", purpose: "choose" },
      { command: "esc", purpose: "cancel" },
    ]);
  }

  getSuggestions(query) {
    const q = query.trim();
    if (!q) return this.courses.map((c) => ({ kind: "course", course: c }));
    const fuzzy = prepareFuzzySearch(q);
    const matches = this.courses
      .map((c) => ({ kind: "course", course: c, m: fuzzy(c.name) }))
      .filter((x) => x.m)
      .sort((a, b) => b.m.score - a.m.score);
    const name = sanitizeName(q);
    if (name && !this.courses.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      matches.push({ kind: "new", name });
    }
    return matches;
  }

  renderSuggestion(item, el) {
    if (item.kind === "course") {
      el.createDiv({ text: item.course.name });
      if (!item.course.file) el.createEl("small", { text: "No course note yet", cls: "pmn-muted" });
    } else {
      el.addClass("pmn-stub");
      el.createDiv({ text: `+ New course “${item.name}”` });
      el.createEl("small", { text: "Creates its folder and course note", cls: "pmn-muted" });
    }
  }

  selectSuggestion(value, evt) {
    this.chosen = true;
    super.selectSuggestion(value, evt);
  }

  onChooseSuggestion(item) {
    this.onResult(item.kind === "course" ? item.course.name : item.name);
  }

  onClose() {
    if (!this.chosen) this.onResult(null);
  }
}

// Picks the slides PDF: the course's own PDFs (course or slides folder) first, then the rest of the vault, newest first.
// Resolves to a TFile, or null for no slides (esc also means no slides).
class SlidesSuggestModal extends SuggestModal {
  constructor(app, course, folders, allowNone, onResult) {
    super(app);
    this.allowNone = allowNone;
    this.onResult = onResult;
    this.chosen = false;
    this.limit = 50;
    const inCourse = (f) => folders.some((d) => f.path.startsWith(d + "/"));
    this.pdfs = app.vault
      .getFiles()
      .filter((f) => f.extension === "pdf" && !f.basename.endsWith(".original"))
      .sort((a, b) => Number(inCourse(b)) - Number(inCourse(a)) || b.stat.mtime - a.stat.mtime);
    this.setPlaceholder(`Slides for ${course.name}? Type to search PDFs…`);
    this.setInstructions([
      { command: "↵", purpose: "choose" },
      { command: "esc", purpose: allowNone ? "no slides" : "cancel" },
    ]);
  }

  getSuggestions(query) {
    const q = query.trim();
    const upload = { kind: "upload" };
    if (!q) {
      return [
        ...(this.allowNone ? [{ kind: "none" }] : []),
        upload,
        ...this.pdfs.map((f) => ({ kind: "pdf", file: f })),
      ];
    }
    const fuzzy = prepareFuzzySearch(q);
    const matches = this.pdfs
      .map((f) => ({ kind: "pdf", file: f, m: fuzzy(f.path) }))
      .filter((x) => x.m)
      .sort((a, b) => b.m.score - a.m.score);
    return [...matches, upload];
  }

  renderSuggestion(item, el) {
    if (item.kind === "none") {
      el.addClass("pmn-done");
      el.setText("No slides");
      return;
    }
    if (item.kind === "upload") {
      el.addClass("pmn-stub");
      el.createDiv({ text: "+ Import a PDF from this device…" });
      el.createEl("small", { text: "Copies it into the course's slides folder", cls: "pmn-muted" });
      return;
    }
    el.createDiv({ text: item.file.basename });
    el.createEl("small", { text: item.file.parent?.path || "/", cls: "pmn-muted" });
  }

  selectSuggestion(value, evt) {
    this.chosen = true;
    super.selectSuggestion(value, evt);
  }

  onChooseSuggestion(item) {
    if (item.kind === "pdf") this.onResult(item.file);
    // The file picker has to open within this key press or tap, so it's opened here.
    else if (item.kind === "upload") this.onResult({ upload: pickDeviceFile(".pdf,application/pdf") });
    else this.onResult(null);
  }

  onClose() {
    if (!this.chosen) this.onResult(null);
  }
}

// ---------- settings ----------

class FolderInputSuggest extends AbstractInputSuggest {
  constructor(app, inputEl, onPick) {
    super(app, inputEl);
    this.el = inputEl;
    this.onPick = onPick;
  }

  getSuggestions(query) {
    const q = query.toLowerCase();
    return this.app.vault
      .getAllLoadedFiles()
      .filter((f) => f instanceof TFolder && f.path.toLowerCase().includes(q))
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, 50);
  }

  renderSuggestion(folder, el) {
    el.setText(folder.isRoot() ? "/ (whole vault)" : folder.path);
  }

  selectSuggestion(folder) {
    this.el.value = folder.isRoot() ? "" : folder.path;
    this.el.dispatchEvent(new Event("input"));
    this.close();
    this.onPick?.();
  }
}

class MeetingSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const plugin = this.plugin;
    containerEl.empty();

    const statusUpdaters = [];
    const save = async (key, value) => {
      plugin.settings[key] = value;
      await plugin.saveSettings();
      statusUpdaters.forEach((f) => f());
    };

    const folderSetting = (name, desc, key, placeholder) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .setClass("pmn-path")
        .addText((t) => {
          t.setPlaceholder(placeholder)
            .setValue(plugin.settings[key])
            .onChange((v) => save(key, v.trim()));
          new FolderInputSuggest(this.app, t.inputEl);
        });

    // ----- Contacts -----
    new Setting(containerEl).setName("Contacts").setHeading();

    const help = containerEl.createDiv({ cls: "setting-item-description pmn-help" });
    help.createEl("p", { text: "A note shows up in the \"Who was part?\" search when:" });
    const ul = help.createEl("ul");
    [
      "it's a Markdown (.md) note in the contacts folder (or a subfolder, if Include subfolders is on),",
      "it isn't in an excluded folder, and",
      "it isn't the iCloud Contacts error log (Errors.md).",
    ].forEach((t) => ul.createEl("li", { text: t }));
    help.createEl("p", {
      text: "No special properties are needed. The search matches the file name, plus any aliases and a text name property in the frontmatter. Meeting notes link to the file name.",
    });

    const contactsSetting = folderSetting(
      "Contacts folder",
      "Full path from the vault root, e.g. \"People/Contacts\". Leave empty for the whole vault.",
      "contactsFolder",
      "Contacts"
    );

    new Setting(containerEl)
      .setName("Include subfolders")
      .setDesc(
        "Also offer notes in subfolders. iCloud Contacts only syncs notes directly in its folder, so leave this off if you only use synced contacts."
      )
      .addToggle((t) =>
        t.setValue(plugin.settings.contactsRecursive).onChange((v) => save("contactsRecursive", v))
      );

    new Setting(containerEl)
      .setName("Excluded folders")
      .setDesc(
        "One per line. A plain name (e.g. Archive) skips any subfolder with that name; a path with a slash (e.g. People/Old) skips that exact folder."
      )
      .addTextArea((t) => {
        t.setPlaceholder("Deleted\nArchive")
          .setValue(plugin.settings.contactsExclude)
          .onChange((v) => save("contactsExclude", v));
        t.inputEl.rows = 4;
      });

    const status = contactsSetting.descEl.createDiv({ cls: "pmn-status" });
    const updateStatus = () => {
      status.empty();
      if (!plugin.contactsFolderExists()) {
        status.addClass("pmn-warning");
        status.setText(`⚠ Folder "${plugin.settings.contactsFolder}" not found in this vault.`);
        return;
      }
      status.removeClass("pmn-warning");
      const contacts = plugin.getContacts();
      const sample = contacts.slice(0, 5).map((c) => c.name).join(", ");
      status.setText(
        `${contacts.length} contact${contacts.length === 1 ? "" : "s"} found` +
          (sample ? `: ${sample}${contacts.length > 5 ? ", …" : ""}` : ".")
      );
    };
    statusUpdaters.push(updateStatus);
    updateStatus();

    // ----- Meetings -----
    new Setting(containerEl).setName("Meetings").setHeading();

    folderSetting("Meetings folder", "Where new meeting notes are created.", "meetingsFolder", "Meetings");

    const template = (name, key, placeholder) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc("Optional note to use as the body. Leave empty for the built-in one.")
        .setClass("pmn-path")
        .addText((t) =>
          t
            .setPlaceholder(placeholder)
            .setValue(plugin.settings[key])
            .onChange((v) => save(key, v.trim()))
        );
    template("Formal template", "formalTemplate", "Templates/Formal meeting");
    template("Informal template", "informalTemplate", "Templates/Informal meeting");

    new Setting(containerEl)
      .setName("Open in new tab")
      .setDesc("Applies to meeting and lecture notes.")
      .addToggle((t) =>
        t.setValue(plugin.settings.openInNewTab).onChange((v) => save("openInNewTab", v))
      );

    // ----- Lectures -----
    new Setting(containerEl).setName("Lectures").setHeading();

    const lecturesSetting = folderSetting(
      "Lectures folder",
      "Lecture notes go to <folder>/<semester>/<course>/, next to a course note named after the course.",
      "lecturesFolder",
      "Lectures"
    );
    folderSetting(
      "Slides folder",
      "Where slide PDFs are kept: one folder per course, <folder>/<course>/. Leave empty for a slides folder inside each course folder.",
      "slidesFolder",
      "Inside the course folder"
    );

    // Shows where a note and its slides would end up with the current settings.
    const preview = lecturesSetting.descEl.createDiv({ cls: "pmn-status pmn-preview" });
    const updatePreview = () => {
      preview.empty();
      const { semesters } = parseSemesters(plugin.settings.semesters);
      const sem = semesters.length
        ? semesterWeek(semesters, parseDay(moment().format("YYYY-MM-DD"))).semester
        : { name: "HS26" };
      const course = plugin.courseAt(`${plugin.semesterFolder(sem)}/Linear Algebra`, "Linear Algebra");
      preview.createDiv({ text: "e.g." });
      preview.createEl("code", { text: `${course.folder}/${moment().format("YYYY-MM-DD")} W5 Eigenvalues.md` });
      preview.createEl("code", { text: `${plugin.slidesFolderFor(course)}/LA-04.pdf` });
    };
    statusUpdaters.push(updatePreview);
    updatePreview();

    new Setting(containerEl)
      .setName("Create the slides folder for new courses")
      .setDesc("Creates the course's empty slides folder right away, so you can drop PDFs into it.")
      .addToggle((t) =>
        t.setValue(plugin.settings.createSlidesFolder).onChange((v) => save("createSlidesFolder", v))
      );

    const semSetting = new Setting(containerEl)
      .setName("Semesters")
      .setDesc(
        createFragment((f) => {
          f.appendText("One per line: ");
          f.createEl("code", { text: SEMESTER_FORMAT });
          f.appendText(
            ". Notes are numbered by teaching week; each break date skips the whole week it falls in."
          );
        })
      )
      .setClass("pmn-stacked")
      .addTextArea((t) => {
        t.setPlaceholder("HS26 | 2026-09-14 | 2026-12-19\nFS27 | 2027-02-22 | 2027-06-04 | 2027-03-29")
          .setValue(plugin.settings.semesters)
          .onChange((v) => save("semesters", v));
        t.inputEl.rows = 5;
        t.inputEl.addClass("pmn-semesters");
        t.inputEl.spellcheck = false;
      });

    const semStatus = semSetting.descEl.createDiv({ cls: "pmn-status" });
    const updateSemStatus = () => {
      semStatus.empty();
      const { semesters, errors } = parseSemesters(plugin.settings.semesters);
      semStatus.toggleClass("pmn-warning", errors.length > 0);
      if (errors.length) {
        errors.forEach((e) => semStatus.createDiv({ text: `⚠ ${e}` }));
        return;
      }
      if (!semesters.length) {
        semStatus.setText("No semesters yet. Add one to create lecture notes.");
        return;
      }
      const { semester, week, reason } = semesterWeek(semesters, parseDay(moment().format("YYYY-MM-DD")));
      semStatus.setText(
        week !== null
          ? `Today: ${semester.name}, week ${week}.`
          : reason === "break"
          ? `Today: break week in ${semester.name}. You'll be asked for the week.`
          : `Today is outside every semester. New notes go to ${semester.name} and you'll be asked for the week.`
      );
    };
    statusUpdaters.push(updateSemStatus);
    updateSemStatus();

    template("Lecture template", "lectureTemplate", "Templates/Lecture");

    new Setting(containerEl)
      .setName("Move picked slides into the slides folder")
      .setDesc("Links to the PDF are updated. Turn off to leave PDFs where they are.")
      .addToggle((t) => t.setValue(plugin.settings.moveSlides).onChange((v) => save("moveSlides", v)));

    new Setting(containerEl)
      .setName("Keep an untouched copy of the slides")
      .setDesc(
        "Saves <name>.original.pdf next to the slides, so you can write on the PDF and still have a clean version (e.g. for flashcards)."
      )
      .addToggle((t) =>
        t.setValue(plugin.settings.keepOriginalSlides).onChange((v) => save("keepOriginalSlides", v))
      );
  }
}
