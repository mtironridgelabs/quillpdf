import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  confirmStillApplies,
  destinationsFor,
  dirtyAfterPageUndo,
  isPageUndo,
  pagesLosingAnswers,
  remapAnswers,
  remapNotes,
  removeConfirmCopy,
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
    assert.deepEqual(destinationsFor(2, { kind: "crop" }), [1, 2]);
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
    const toolbar = { key: "z", meta: true, shift: false, typing: false, forms: false, presenting: false, dialog: false };
    assert.equal(isPageUndo(toolbar), true);
    assert.equal(isPageUndo({ ...toolbar, key: "Z" }), true);
    assert.equal(isPageUndo({ ...toolbar, typing: true }), false);
    assert.equal(isPageUndo({ ...toolbar, shift: true }), false);
    assert.equal(isPageUndo({ ...toolbar, forms: true }), false);
    assert.equal(isPageUndo({ ...toolbar, presenting: true }), false);
    assert.equal(isPageUndo({ ...toolbar, dialog: true }), false);
    assert.equal(isPageUndo({ ...toolbar, meta: false }), false);
    assert.equal(isPageUndo({ ...toolbar, key: "y" }), false);
  });

  it("drops a remove confirmation that belongs to an older document or a missing page", () => {
    assert.equal(confirmStillApplies(3, 3, [0, 2], 4), true);
    assert.equal(confirmStillApplies(3, 4, [0], 4), false);
    assert.equal(confirmStillApplies(3, 3, [0, 4], 4), false);
    assert.equal(confirmStillApplies(3, 3, [0], 0), false);
  });

  it("names every selected page in the remove prompt when only one of them has answers", () => {
    const copy = removeConfirmCopy(3, "2", 1);
    assert.equal(copy.title, "Remove pages that have answers?");
    assert.equal(copy.keep, "Keep the pages");
    assert.equal(copy.remove, "Remove the pages");
    assert.match(copy.body, /Page 2 has/);
    assert.match(copy.body, /selected pages/);
    const one = removeConfirmCopy(1, "2", 1);
    assert.equal(one.remove, "Remove the page");
    assert.match(one.body, /Removing the page drops/);
  });

  it("drops answers on every removed page and brings the whole set back", () => {
    const before = [box("a", "A", 1), box("b", "B", 2), box("c", "C", 3), box("d", "D", 4)];
    const destinations = destinationsFor(4, { kind: "remove", indices: [0, 2] });
    assert.deepEqual(destinations, [null, 1, null, 2]);
    const after = [box("b2", "B", 1), box("d2", "D", 2)];
    const values = { a: "1", b: "2", c: "3", d: "4" };
    const mapped = remapAnswers(before, after, values, destinations);
    assert.deepEqual(mapped, { b2: "2", d2: "4" });
    const notes = remapNotes(
      [note("na", 1, "A"), note("nb", 2, "B"), note("nc", 3, "C"), note("nd", 4, "D")],
      destinations,
    );
    assert.deepEqual(
      notes.map((item) => [item.id, item.page]),
      [
        ["nb", 1],
        ["nd", 2],
      ],
    );
    const restored = restoreAnswers(values, before, { ...mapped, b2: "2b" }, after, destinations, 2);
    assert.deepEqual(restored, { a: "1", b: "2b", c: "3", d: "4" });
    const back = restoreNotes(notes, [note("na", 1, "A"), note("nb", 2, "B"), note("nc", 3, "C"), note("nd", 4, "D")], destinations, 2);
    assert.deepEqual(
      back.map((item) => item.id),
      ["na", "nb", "nc", "nd"],
    );
  });

  it("keeps a moved block of pages in order", () => {
    const destinations = destinationsFor(5, { kind: "move", indices: [1, 3], dest: 1 });
    assert.deepEqual(destinations, [1, 2, 4, 3, 5]);
    const before = [box("a", "A", 1), box("b", "B", 2), box("c", "C", 3), box("d", "D", 4), box("e", "E", 5)];
    const after = [box("a2", "A", 1), box("b2", "B", 2), box("d2", "D", 3), box("c2", "C", 4), box("e2", "E", 5)];
    const mapped = remapAnswers(before, after, { b: "bee", d: "dee" }, destinations);
    assert.deepEqual(mapped, { b2: "bee", d2: "dee" });
    assert.deepEqual(destinationsFor(3, { kind: "insert", beforeIndex: 0, count: 2 }), [3, 4, 5]);
  });

  it("walks undo back through a move that followed an insert", () => {
    const startAnchors = [box("a", "A", 1, 10), box("b", "B", 2, 10), box("c", "C", 3, 10)];
    const startValues = { a: "one", b: "two", c: "three" };
    const startNotes = [note("n1", 1, "first"), note("n3", 3, "third")];
    const insertDest = destinationsFor(3, { kind: "insert", beforeIndex: 1, count: 2 });
    assert.deepEqual(insertDest, [1, 4, 5]);
    const insertedAnchors = [
      box("a2", "A", 1, 10),
      box("x", "X", 2, 40),
      box("y", "Y", 3, 40),
      box("b2", "B", 4, 10),
      box("c2", "C", 5, 10),
    ];
    const insertedValues = remapAnswers(startAnchors, insertedAnchors, startValues, insertDest);
    const insertedNotes = remapNotes(startNotes, insertDest);
    assert.equal(insertedValues.x, undefined);
    assert.deepEqual(
      insertedNotes.map((item) => item.page),
      [1, 5],
    );

    const editedValues = { ...insertedValues, b2: "TWO" };
    const editedNotes = insertedNotes.map((item) => (item.id === "n3" ? { ...item, text: "THIRD" } : item));
    const moveDest = destinationsFor(5, { kind: "move", indices: [3, 4], dest: 0 });
    assert.deepEqual(moveDest, [3, 4, 5, 1, 2]);
    const movedAnchors = [
      box("b3", "B", 1, 10),
      box("c3", "C", 2, 10),
      box("a3", "A", 3, 10),
      box("x3", "X", 4, 40),
      box("y3", "Y", 5, 40),
    ];
    const movedValues = remapAnswers(insertedAnchors, movedAnchors, editedValues, moveDest);
    const movedNotes = remapNotes(editedNotes, moveDest);
    assert.equal(movedValues.b3, "TWO");
    assert.equal(movedNotes.find((item) => item.id === "n3")?.page, 2);

    const laterValues = { ...movedValues, a3: "ONE" };
    const afterMoveValues = restoreAnswers(editedValues, insertedAnchors, laterValues, movedAnchors, moveDest, 5);
    const afterMoveNotes = restoreNotes(movedNotes, editedNotes, moveDest, 5);
    assert.equal(afterMoveValues.a2, "ONE");
    assert.equal(afterMoveValues.b2, "TWO");
    assert.equal(afterMoveNotes.find((item) => item.id === "n3")?.page, 5);
    assert.equal(afterMoveNotes.find((item) => item.id === "n3")?.text, "THIRD");

    const afterInsertValues = restoreAnswers(startValues, startAnchors, afterMoveValues, insertedAnchors, insertDest, 5);
    const afterInsertNotes = restoreNotes(afterMoveNotes, startNotes, insertDest, 5);
    assert.equal(afterInsertValues.a, "ONE");
    assert.equal(afterInsertValues.b, "TWO");
    assert.equal(afterInsertValues.c, "three");
    assert.equal(afterInsertNotes.find((item) => item.id === "n1")?.page, 1);
    assert.equal(afterInsertNotes.find((item) => item.id === "n3")?.page, 3);
    assert.equal(afterInsertNotes.find((item) => item.id === "n3")?.text, "THIRD");
  });

  it("matches overlapping same-name widgets by the nearer rectangle", () => {
    const before = [
      { id: "a", name: "T", page: 1, rect: [0, 0, 80, 20] },
      { id: "b", name: "T", page: 1, rect: [30, 0, 110, 20] },
    ];
    const after = [
      { id: "b2", name: "T", page: 1, rect: [30.4, 0.1, 110.2, 20] },
      { id: "a2", name: "T", page: 1, rect: [0.2, 0, 80.1, 20.1] },
    ];
    const mapped = remapAnswers(before, after, { a: "left", b: "right" }, destinationsFor(1, { kind: "rotate" }));
    assert.deepEqual(mapped, { a2: "left", b2: "right" });

    const near = [
      { id: "a", name: "T", page: 1, rect: [0, 0, 40, 12] },
      { id: "b", name: "T", page: 1, rect: [1, 0, 41, 12] },
    ];
    const nearAfter = [
      { id: "b2", name: "T", page: 1, rect: [1, 0, 41, 12] },
      { id: "a2", name: "T", page: 1, rect: [0, 0, 40, 12] },
    ];
    assert.deepEqual(
      remapAnswers(near, nearAfter, { a: "left", b: "right" }, destinationsFor(1, { kind: "rotate" })),
      { a2: "left", b2: "right" },
    );
  });

  it("keeps the chosen radio when the page is remapped", () => {
    const before = [box("4R", "Plan", 1), box("5R", "Plan", 1, 120)];
    const after = [box("8R", "Plan", 1), box("9R", "Plan", 1, 120)];
    const mapped = remapAnswers(
      before,
      after,
      { "4R": "Off", "5R": "1", "\0radio:Plan": "1" },
      destinationsFor(1, { kind: "rotate" }),
    );
    assert.equal(mapped["8R"], "Off");
    assert.equal(mapped["9R"], "1");
    assert.equal(mapped["\0radio:Plan"], "1");
  });
});
