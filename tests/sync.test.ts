import { describe, expect, it } from "vitest";
import { CanvasClient } from "../src/core/canvas";
import { isHidden, parseAliases, syncCanvas, vaultNameFor, type SyncSettings } from "../src/core/sync";
import { FakeHttp, MemoryStore } from "./fakes";

const now = new Date("2026-11-07T18:00:00Z");

const settings: SyncSettings = {
	coursesFolder: "Courses",
	thisWeekPath: "Courses/This week.md",
	announcementsToKeep: 5,
	includePastDue: true,
	icsEnabled: true,
	icsPath: "Courses/deadlines.ics",
	hiddenCourses: ["Orientation"],
	aliases: { "Fall 2026 CSCI-470-A Machine Learning": "CSCI 470" },
};

function canvas(): FakeHttp {
	return new FakeHttp()
		.on("/api/v1/courses", [
			{ id: 1, name: "Fall 2026 CSCI-470-A Machine Learning", course_code: "CSCI-470-A" },
			{ id: 2, name: "Linear Algebra", course_code: "MATH-332" },
			{ id: 3, name: "Orientation", course_code: "ORI" },
		])
		.on("/api/v1/announcements", [{ id: 5, context_code: "course_1", title: "Exam moved", message: "<p>To Friday</p>", posted_at: "2026-11-01T12:00:00Z", html_url: "https://c/d/5" }])
		.on("/api/v1/courses/1/assignments", [{ id: 10, name: "HW 4", due_at: "2026-11-10T06:59:00Z", points_possible: 10, html_url: "https://c/a/10", submission: { workflow_state: "unsubmitted" } }])
		.on("/api/v1/courses/2/assignments", { message: "unauthorized" }, { status: 403 })
		.on("/api/v1/courses/1/enrollments", [{ type: "StudentEnrollment", grades: { current_score: 90, current_grade: "A-" } }])
		.on("/api/v1/courses/2/enrollments", []);
}

describe("syncCanvas", () => {
	it("writes course notes, This week and the calendar; skips hidden courses; reports per-course errors", async () => {
		const http = canvas();
		const client = new CanvasClient(() => "https://school.instructure.com", () => "tok", http.request);
		const store = new MemoryStore({ "Courses/CSCI 470.md": "# CSCI 470\n\nMy own intro.\n" });
		const report = await syncCanvas(client, store, settings, now);
		expect(report.error).toBeUndefined();
		expect(report.courses.map((c) => [c.vaultName, c.assignments, c.error === undefined])).toEqual([
			["CSCI 470", 1, true],
			["Linear Algebra", 0, false],
		]);
		expect(report.written.sort()).toEqual(["Courses/CSCI 470.md", "Courses/Linear Algebra.md", "Courses/This week.md", "Courses/deadlines.ics"]);
		const ml = store.files.get("Courses/CSCI 470.md")!;
		expect(ml).toContain("My own intro.");
		expect(ml).toContain("- [ ] HW 4 📅");
		expect(ml).toContain("### Exam moved (2026-11-01)\n\nTo Friday");
		expect(ml).toContain("Current: **90% · A-**");
		expect(store.files.get("Courses/Linear Algebra.md")).toContain("> [!warning] Assignments could not be read: Canvas refused the request (403)");
		expect(store.files.get("Courses/This week.md")).toContain("CSCI 470: HW 4");
		expect(store.files.get("Courses/deadlines.ics")).toContain("SUMMARY:CSCI 470: HW 4");
		expect(store.files.has("Courses/Orientation.md")).toBe(false);

		// Second sync with identical data: nothing is rewritten.
		const again = await syncCanvas(client, store, settings, now);
		expect(again.written).toEqual([]);
	});

	it("fails cleanly without credentials or when the course list is refused", async () => {
		const store = new MemoryStore();
		const unconfigured = new CanvasClient(() => "", () => "", new FakeHttp().request);
		expect((await syncCanvas(unconfigured, store, settings, now)).error).toMatch(/set the Canvas URL and access token/i);
		const http = new FakeHttp().on("/api/v1/courses", { errors: [{ message: "Invalid access token." }] }, { status: 401 });
		const client = new CanvasClient(() => "https://x", () => "bad", http.request);
		const report = await syncCanvas(client, store, settings, now);
		expect(report.error).toMatch(/rejected the access token/);
		expect(store.writes).toEqual([]);
	});

	it("keeps assignments when announcements fail", async () => {
		const http = canvas().on("/api/v1/announcements", { message: "nope" }, { status: 500 });
		const client = new CanvasClient(() => "https://x", () => "tok", http.request);
		const store = new MemoryStore();
		const report = await syncCanvas(client, store, settings, now);
		expect(report.courses[0].assignments).toBe(1);
		expect(report.courses[0].error).toMatch(/Announcements could not be read/);
	});
});

describe("an announcement with a broken character reference", () => {
	it("does not stop the whole sync", async () => {
		const http = canvas().on("/api/v1/announcements", [{ id: 5, context_code: "course_1", title: "Exam moved", message: "<p>To Friday &#99999999;</p>", posted_at: "2026-11-01T12:00:00Z", html_url: "https://c/d/5" }]);
		const client = new CanvasClient(() => "https://school.instructure.com", () => "tok", http.request);
		const store = new MemoryStore();
		const report = await syncCanvas(client, store, settings, now);
		expect(report.error).toBeUndefined();
		expect(store.files.get("Courses/CSCI 470.md")).toContain("To Friday &#99999999;");
		expect(store.files.get("Courses/This week.md")).toContain("CSCI 470: HW 4");
	});
});

describe("idempotent sync", () => {
	const url = () => "https://school.instructure.com";

	it("writes identical notes on two runs with identical data and touches no file the second time", async () => {
		const http = canvas();
		const client = new CanvasClient(url, () => "tok", http.request);
		const store = new MemoryStore();
		await syncCanvas(client, store, settings, now);
		const first = new Map(store.files);
		expect(store.writes.length).toBe(4);
		store.writes = [];
		// An hour later, same day: DTSTAMP would differ, nothing a reader cares about has changed.
		const again = await syncCanvas(client, store, settings, new Date(now.getTime() + 3_600_000));
		expect(again.error).toBeUndefined();
		expect(store.writes).toEqual([]);
		expect(again.written).toEqual([]);
		expect(store.files).toEqual(first);
	});

	it("keeps the user's own text outside the managed blocks when assignments change, and rewrites only what changed", async () => {
		const http = canvas();
		const client = new CanvasClient(url, () => "tok", http.request);
		const store = new MemoryStore({
			"Courses/CSCI 470.md": "---\ntags: [course]\n---\n# CSCI 470\n\nProfessor: Dr. X. Office hours Tue 2pm.\n\n## My notes\n\n- Exam covers chapters 1–5.\n",
		});
		await syncCanvas(client, store, settings, now);
		const afterFirst = store.files.get("Courses/CSCI 470.md")!;
		expect(afterFirst.startsWith("---\ntags: [course]\n---\n# CSCI 470\n\nProfessor: Dr. X. Office hours Tue 2pm.\n")).toBe(true);
		expect(afterFirst).toContain("- [ ] HW 4 📅");
		expect(afterFirst.endsWith("## My notes\n\n- Exam covers chapters 1–5.\n")).toBe(true);
		// The user adds a line in their area; Canvas marks HW 4 submitted and adds HW 5.
		store.files.set("Courses/CSCI 470.md", afterFirst + "- Ask about the curve.\n");
		http.on("/api/v1/courses/1/assignments", [
			{ id: 10, name: "HW 4", due_at: "2026-11-10T06:59:00Z", points_possible: 10, html_url: "https://c/a/10", submission: { workflow_state: "graded", score: 10, submitted_at: "2026-11-08T00:00:00Z" } },
			{ id: 11, name: "HW 5", due_at: "2026-11-17T06:59:00Z", points_possible: 10, html_url: "https://c/a/11", submission: { workflow_state: "unsubmitted" } },
		]);
		store.writes = [];
		const report = await syncCanvas(client, store, settings, now);
		const afterSecond = store.files.get("Courses/CSCI 470.md")!;
		expect(afterSecond.startsWith("---\ntags: [course]\n---\n# CSCI 470\n\nProfessor: Dr. X. Office hours Tue 2pm.\n")).toBe(true);
		expect(afterSecond.endsWith("## My notes\n\n- Exam covers chapters 1–5.\n- Ask about the curve.\n")).toBe(true);
		expect(afterSecond).toContain("- [x] HW 4 📅");
		expect(afterSecond).toContain("- [ ] HW 5 📅");
		expect(afterSecond.match(/<!-- canvas-companion:assignments -->/g)).toHaveLength(1);
		// Linear Algebra did not change, so it was not rewritten.
		expect(report.written.sort()).toEqual(["Courses/CSCI 470.md", "Courses/This week.md", "Courses/deadlines.ics"]);
		expect(store.writes).not.toContain("Courses/Linear Algebra.md");
	});

	it("keeps a note's CRLF line endings instead of rewriting it to LF on every sync", async () => {
		const http = canvas();
		const client = new CanvasClient(url, () => "tok", http.request);
		const crlf = "# CSCI 470\r\n\r\nWritten on Windows.\r\n\r\n## My notes\r\n\r\nKeep me.\r\n";
		const store = new MemoryStore({ "Courses/CSCI 470.md": crlf });
		await syncCanvas(client, store, settings, now);
		const note = store.files.get("Courses/CSCI 470.md")!;
		expect(note).not.toMatch(/[^\r]\n/);
		expect(note).toContain("Written on Windows.\r\n");
		expect(note).toContain("- [ ] HW 4 📅");
		store.writes = [];
		await syncCanvas(client, store, settings, now);
		expect(store.writes).toEqual([]);
	});
});

describe("two courses with one note name", () => {
	const hw = (id: number, name: string) => [{ id, name, due_at: "2026-11-10T06:59:00Z", points_possible: 10, html_url: `https://c/a/${id}`, submission: { workflow_state: "unsubmitted" } }];

	it("gives each course its own note instead of writing both into one file", async () => {
		// A lecture and a lab that Canvas lists under one name, plus one that differs only in case.
		const http = new FakeHttp()
			.on("/api/v1/courses", [
				{ id: 7, name: "Physics II", course_code: "PHGN-200-L" },
				{ id: 4, name: "Physics II", course_code: "PHGN-200-A" },
				{ id: 9, name: "physics ii", course_code: "PHGN-200-L" },
			])
			.on("/api/v1/announcements", [])
			.on("/api/v1/courses/4/assignments", hw(40, "HW 1"))
			.on("/api/v1/courses/7/assignments", hw(70, "Lab report"))
			.on("/api/v1/courses/9/assignments", hw(90, "Recitation quiz"))
			.on("/api/v1/courses/4/enrollments", [])
			.on("/api/v1/courses/7/enrollments", [])
			.on("/api/v1/courses/9/enrollments", []);
		const client = new CanvasClient(() => "https://school.instructure.com", () => "tok", http.request);
		const store = new MemoryStore();
		const plain = { ...settings, hiddenCourses: [], aliases: {} };
		const report = await syncCanvas(client, store, plain, now);
		const courseNotes = [...store.files].filter(([p]) => p !== plain.thisWeekPath && p !== plain.icsPath);
		// Every course's assignment is in some course note, and no note is written twice.
		const text = courseNotes.map(([, v]) => v).join("\n");
		expect(text).toContain("- [ ] HW 1 📅");
		expect(text).toContain("- [ ] Lab report 📅");
		expect(text).toContain("- [ ] Recitation quiz 📅");
		expect(new Set(report.written).size).toBe(report.written.length);
		// The course with the lowest Canvas id keeps the plain name; the others get their code, or their id when the code is taken too.
		expect(courseNotes.map(([p]) => p).sort()).toEqual(["Courses/Physics II (PHGN-200-L).md", "Courses/Physics II.md", "Courses/physics ii (9).md"]);
		expect(store.files.get("Courses/Physics II.md")).toContain("HW 1");
		expect(store.files.get("Courses/Physics II (PHGN-200-L).md")).toContain("Lab report");
		expect(store.files.get("Courses/This week.md")).toContain("Physics II (PHGN-200-L): Lab report");
		store.writes = [];
		expect((await syncCanvas(client, store, plain, now)).written).toEqual([]);
		expect(store.writes).toEqual([]);
	});

	it("does not write a course called like the This week note into that note", async () => {
		const http = new FakeHttp()
			.on("/api/v1/courses", [{ id: 4, name: "This week", course_code: "TW-1" }])
			.on("/api/v1/announcements", [])
			.on("/api/v1/courses/4/assignments", hw(40, "HW 1"))
			.on("/api/v1/courses/4/enrollments", []);
		const client = new CanvasClient(() => "https://school.instructure.com", () => "tok", http.request);
		const store = new MemoryStore();
		await syncCanvas(client, store, { ...settings, hiddenCourses: [], aliases: {} }, now);
		expect(store.files.get("Courses/This week (TW-1).md")).toContain("<!-- canvas-companion:assignments -->");
		expect(store.files.get("Courses/This week.md")).not.toContain("canvas-companion");
	});
});

describe("files the plugin did not write", () => {
	it("leaves a note of the user's at the This week path or the calendar path alone and says so", async () => {
		const mine = "# Week plan\n\nMon: gym. Tue: call home.\n";
		const notACalendar = "Deadlines I typed myself.\n";
		const store = new MemoryStore({ "Courses/This week.md": mine, "Courses/deadlines.ics": notACalendar });
		const client = new CanvasClient(() => "https://school.instructure.com", () => "tok", canvas().request);
		const report = await syncCanvas(client, store, settings, now);
		expect(store.files.get("Courses/This week.md")).toBe(mine);
		expect(store.files.get("Courses/deadlines.ics")).toBe(notACalendar);
		expect(report.skipped.map((s) => s.path)).toEqual(["Courses/This week.md", "Courses/deadlines.ics"]);
		expect(report.skipped[0].reason).toMatch(/text that Canvas Companion did not write/);
		expect(report.skipped[1].reason).toMatch(/not written by Canvas Companion/);
		expect(report.written.sort()).toEqual(["Courses/CSCI 470.md", "Courses/Linear Algebra.md"]);
	});

	it("leaves a This week note the user has typed into, and updates it again once their lines are gone", async () => {
		const http = canvas();
		const client = new CanvasClient(() => "https://school.instructure.com", () => "tok", http.request);
		const store = new MemoryStore();
		await syncCanvas(client, store, settings, now);
		const generated = store.files.get("Courses/This week.md")!;
		// The user plans the week under the list the plugin wrote; an hour later the timer syncs again, and Canvas has a new assignment.
		const typed = generated + "\n## My plan\n\nCall the advisor before Friday.\n";
		store.files.set("Courses/This week.md", typed);
		http.on("/api/v1/courses/1/assignments", [
			{ id: 10, name: "HW 4", due_at: "2026-11-10T06:59:00Z", points_possible: 10, html_url: "https://c/a/10", submission: { workflow_state: "unsubmitted" } },
			{ id: 11, name: "HW 5", due_at: "2026-11-12T06:59:00Z", points_possible: 10, html_url: "https://c/a/11", submission: { workflow_state: "unsubmitted" } },
		]);
		const report = await syncCanvas(client, store, settings, now);
		expect(store.files.get("Courses/This week.md")).toBe(typed);
		expect(report.skipped.map((s) => s.path)).toEqual(["Courses/This week.md"]);
		expect(report.skipped[0].reason).toMatch(/text that Canvas Companion did not write/);
		// Everything else is still synced.
		expect(store.files.get("Courses/CSCI 470.md")).toContain("- [ ] HW 5 📅");
		expect(store.files.get("Courses/deadlines.ics")).toContain("SUMMARY:CSCI 470: HW 5");
		// The user moves the plan to another note: the file is the plugin's again.
		store.files.set("Courses/This week.md", generated);
		expect((await syncCanvas(client, store, settings, now)).skipped).toEqual([]);
		expect(store.files.get("Courses/This week.md")).toContain("CSCI 470: HW 5");
	});

	it("still replaces an empty file and the files it wrote itself, 0.1.1's included", async () => {
		const store = new MemoryStore({
			"Courses/This week.md": "# This week\r\n\r\nNothing due in the next 7 days.\r\n",
			"Courses/deadlines.ics": "",
		});
		const client = new CanvasClient(() => "https://school.instructure.com", () => "tok", canvas().request);
		const report = await syncCanvas(client, store, settings, now);
		expect(report.skipped).toEqual([]);
		expect(store.files.get("Courses/This week.md")).toContain("CSCI 470: HW 4");
		expect(store.files.get("Courses/deadlines.ics")).toContain("SUMMARY:CSCI 470: HW 4");
	});
});

describe("Canvas failing for one course in the middle of a sync", () => {
	it("says so in This week instead of 'Nothing due', and keeps the last calendar", async () => {
		const http = canvas();
		const client = new CanvasClient(() => "https://school.instructure.com", () => "tok", http.request);
		const store = new MemoryStore();
		await syncCanvas(client, store, settings, now);
		const calendar = store.files.get("Courses/deadlines.ics")!;
		expect(calendar).toContain("SUMMARY:CSCI 470: HW 4");
		// The next sync reaches Canvas for the course list, then the assignments of CSCI 470 fail.
		http.on("/api/v1/courses/1/assignments", "<html>Bad gateway</html>", { status: 502 });
		const report = await syncCanvas(client, store, settings, now);
		expect(report.courses[0].error).toMatch(/Assignments could not be read/);
		const week = store.files.get("Courses/This week.md")!;
		expect(week).not.toBe("# This week\n\nNothing due in the next 7 days.\n");
		expect(week).toContain("> [!warning] Assignments could not be read for CSCI 470 at the last sync, so its deadlines are missing below.");
		// Linear Algebra's assignments are refused (403) on every sync; that is not news and stays out of the warning.
		expect(week).not.toMatch(/warning.*Linear Algebra/);
		expect(store.files.get("Courses/deadlines.ics")).toBe(calendar);
		// When Canvas answers again the warning goes away.
		http.on("/api/v1/courses/1/assignments", [{ id: 10, name: "HW 4", due_at: "2026-11-10T06:59:00Z", points_possible: 10, html_url: "https://c/a/10", submission: { workflow_state: "unsubmitted" } }]);
		await syncCanvas(client, store, settings, now);
		expect(store.files.get("Courses/This week.md")).not.toContain("[!warning]");
		expect(store.files.get("Courses/This week.md")).toContain("CSCI 470: HW 4");
	});
});

describe("aliases and hidden courses", () => {
	it("maps by name or code, case-insensitively, and parses the settings text", () => {
		const aliases = parseAliases("Fall 2026 CSCI-470-A Machine Learning = CSCI 470\nmath-332=Linear Algebra\nno equals here\n = empty");
		expect(aliases).toEqual({ "Fall 2026 CSCI-470-A Machine Learning": "CSCI 470", "math-332": "Linear Algebra" });
		expect(vaultNameFor({ name: "fall 2026 csci-470-a machine learning", courseCode: "" }, aliases)).toBe("CSCI 470");
		expect(vaultNameFor({ name: "Whatever", courseCode: "MATH-332" }, aliases)).toBe("Linear Algebra");
		expect(vaultNameFor({ name: "Physics II", courseCode: "PHGN-200" }, aliases)).toBe("Physics II");
		expect(isHidden({ name: "Orientation", courseCode: "ORI" }, ["orientation"])).toBe(true);
		expect(isHidden({ name: "Physics", courseCode: "PHGN" }, ["phgn", ""])).toBe(true);
		expect(isHidden({ name: "Physics", courseCode: "PHGN" }, ["Chem"])).toBe(false);
	});
});
