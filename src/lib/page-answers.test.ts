import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  destinationsFor,
  dirtyAfterPageUndo,
  isPageUndo,
  pagesLosingAnswers,
  remapAnswers,
  remapNotes,
  restoreAnswers,
  restoreNotes,
  type FieldAnchor,
  type HeldNote,
} from "./page-answers.ts";

const box = (id: string, name: string, page: number, x = 72): FieldAnchor => ({
  id,
  name,
  page,
  rect: [x, 700, x + 160, 724],
});

function note(id: string, page: number, text: string): HeldNote {
  return { id, page, x: 72, y: 640, text, size: 11, width: 180, height: 14 };
}

describe("page answer map", () => {
  it("keeps answers and text boxes on the same page when that page rotates", () => {
    const before = [box("4R", "Client.Name", 1), box("9R", "Checking", 1, 72)];
    const after = [
      { ...box("15R", "Client.Name", 1), rect: [72.2, 700.1, 232.1, 724] as const },
      box("16R", "Checking", 1, 72),
    ];
    const destinations = destinationsFor(1, { kind: "rotate" });
    const values = { "4R": "Ada", "9R": "Yes" };
    const notes = [note("n1", 1, "Bank")];
    const mapped = remapAnswers(before, after, values, destinations);
    assert.deepEqual(mapped, { "15R": "Ada", "16R": "Yes" });
    assert.deepEqual(remapNotes(notes, destinations), notes);

    const restored = restoreAnswers(values, before, mapped, after, destinations, 1);
    assert.deepEqual(restored, values);
    assert.deepEqual(restoreNotes(notes, notes, destinations, 1), notes);
  });

  it("shifts answers and text boxes when pages are inserted ahead of them", () => {
    const before = [box("1R", "A", 1), box("2R", "A", 2)];
    const after = [box("1R", "A", 1), box("8R", "Incoming", 2, 20), box("2R", "A", 3)];
    const destinations = destinationsFor(2, { kind: "insert", beforeIndex: 1, count: 1 });
    assert.deepEqual(destinations, [1, 3]);
    const values = { "1R": "keep", "2R": "follow" };
    const mapped = remapAnswers(before, after, values, destinations);
    assert.deepEqual(mapped, { "1R": "keep", "2R": "follow" });
    const notes = remapNotes([note("n1", 1, "here"), note("n2", 2, "there")], destinations);
    assert.deepEqual(
      notes.map((item) => [item.id, item.page]),
      [
        ["n1", 1],
        ["n2", 3],
      ],
    );

    const withNew = { ...mapped, "8R": "typed on the new page" };
    const newNote = note("n3", 2, "on inserted");
    assert.deepEqual(restoreAnswers(values, before, withNew, after, destinations, 3), values);
    const back = restoreNotes([...notes, newNote], [note("n1", 1, "here"), note("n2", 2, "there")], destinations, 3);
    assert.deepEqual(
      back.map((item) => [item.id, item.page, item.text]),
      [
        ["n1", 1, "here"],
        ["n2", 2, "there"],
      ],
    );
  });

  it("drops answers on a removed page and brings them back on undo", () => {
    const before = [box("1R", "Page.A", 1), box("2R", "Page.B", 2), box("3R", "Page.C", 3)];
    const after = [box("1R", "Page.A", 1), box("3R", "Page.C", 2)];
    const destinations = destinationsFor(3, { kind: "remove", indices: [1] });
    assert.deepEqual(destinations, [1, null, 2]);
    const values = { "1R": "one", "2R": "two", "3R": "three" };
    const mapped = remapAnswers(before, after, values, destinations);
    assert.deepEqual(mapped, { "1R": "one", "3R": "three" });
    const notes = remapNotes([note("a", 1, "A"), note("b", 2, "B"), note("c", 3, "C")], destinations);
    assert.deepEqual(
      notes.map((item) => [item.id, item.page]),
      [
        ["a", 1],
        ["c", 2],
      ],
    );

    const edited = { ...mapped, "1R": "ONE" };
    const editedNotes = notes.map((item) => (item.id === "c" ? { ...item, text: "see" } : item));
    assert.deepEqual(restoreAnswers(values, before, edited, after, destinations, 2), {
      "1R": "ONE",
      "2R": "two",
      "3R": "three",
    });
    const back = restoreNotes(editedNotes, [note("a", 1, "A"), note("b", 2, "B"), note("c", 3, "C")], destinations, 2);
    assert.deepEqual(
      back.map((item) => [item.id, item.page, item.text]),
      [
        ["a", 1, "A"],
        ["b", 2, "B"],
        ["c", 3, "see"],
      ],
    );
  });

  it("keeps each answer with its field when pages move", () => {
    const before = [box("a", "First", 1, 10), box("b", "Second", 2, 10), box("c", "Third", 3, 10)];
    const destinations = destinationsFor(3, { kind: "move", indices: [0], dest: 2 });
    assert.deepEqual(destinations, [3, 1, 2]);
    const after = [box("b2", "Second", 1, 10), box("c2", "Third", 2, 10), box("a2", "First", 3, 10)];
    const values = { a: "left", c: "right" };
    const mapped = remapAnswers(before, after, values, destinations);
    assert.deepEqual(mapped, { a2: "left", c2: "right" });
    const notes = remapNotes([note("n", 1, "on first")], destinations);
    assert.equal(notes[0]?.page, 3);
    assert.equal(notes[0]?.x, 72);

    const later = { ...mapped, a2: "LEFT" };
    assert.deepEqual(restoreAnswers(values, before, later, after, destinations, 3), { a: "LEFT", c: "right" });
    const back = restoreNotes([{ ...notes[0]!, text: "still" }], [note("n", 1, "on first")], destinations, 3);
    assert.equal(back[0]?.page, 1);
    assert.equal(back[0]?.text, "still");
  });

  it("does not give one field's answer to a sibling with the same name", () => {
    const before = [box("left", "T", 1, 0), box("right", "T", 1, 200)];
    const after = [box("right2", "T", 1, 200), box("left2", "T", 1, 0)];
    const mapped = remapAnswers(before, after, { left: "L", right: "R" }, destinationsFor(1, { kind: "rotate" }));
    assert.deepEqual(mapped, { left2: "L", right2: "R" });
  });

  it("leaves an answer behind when the rectangle is a different field", () => {
    const before = [box("1R", "T", 1, 0)];
    const after = [box("9R", "T", 1, 80)];
    const mapped = remapAnswers(before, after, { "1R": "Ada" }, destinationsFor(1, { kind: "rotate" }));
    assert.deepEqual(mapped, {});
  });

  it("names the pages whose unsaved answers a removal would drop", () => {
    const anchors = [box("1R", "A", 1), box("2R", "B", 2), box("3R", "C", 3)];
    const values = { "2R": "typed" };
    const notes = [note("n", 3, ""), { ...note("m", 1, "kept"), page: 1 }];
    assert.deepEqual(pagesLosingAnswers([1, 2], anchors, values, notes), [2, 3]);
    assert.deepEqual(pagesLosingAnswers([0], anchors, values, notes), [1]);
    assert.deepEqual(pagesLosingAnswers([0], anchors, {}, []), []);
  });

  it("stays dirty after page undo when answers changed, and clean when they did not", () => {
    const values = { "1R": "Ada" };
    const notes = [note("n", 1, "Bank")];
    assert.equal(dirtyAfterPageUndo(values, values, notes, notes, false, false), false);
    assert.equal(dirtyAfterPageUndo(values, values, notes, notes, true, false), true);
    assert.equal(dirtyAfterPageUndo(values, values, notes, notes, false, true), true);
    assert.equal(dirtyAfterPageUndo({ "1R": "Bea" }, values, notes, notes, false, false), true);
    assert.equal(dirtyAfterPageUndo(values, values, [{ ...notes[0]!, text: "Later" }], notes, false, false), true);
  });

  it("lets Ctrl+Z inside a text control undo text, and undoes a page otherwise", () => {
    assert.equal(isPageUndo("z", true, false), true);
    assert.equal(isPageUndo("Z", true, false), true);
    assert.equal(isPageUndo("z", true, true), false);
    assert.equal(isPageUndo("z", false, false), false);
    assert.equal(isPageUndo("y", true, false), false);
  });
});
