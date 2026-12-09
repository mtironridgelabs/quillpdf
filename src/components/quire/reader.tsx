import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  ChevronLeft,
  ChevronRight,
  Crop as CropIcon,
  Download,
  FileOutput,
  FolderOpen,
  Maximize,
  Minus,
  Plus,
  Printer,
  RotateCcw,
  RotateCw,
  Trash2,
  Type,
  Undo2,
  X,
} from "lucide-react";
import { Toaster, toast } from "sonner";
import * as Dialog from "@radix-ui/react-dialog";
import { ColumnSelectButton } from "@/components/quire/column-select";
import { InsertDialog } from "@/components/quire/insert-dialog";
import { LicensesDialog } from "@/components/quire/licenses-dialog";
import { LockedSaveDialog, type LockedChoice } from "@/components/quire/locked-save-dialog";
import { LockedPagesDialog } from "@/components/quire/locked-pages-dialog";
import { SettingsDialog } from "@/components/quire/settings-dialog";
import { Sidebar } from "@/components/quire/sidebar";
import { Stage, type InkStroke, type ViewMode } from "@/components/quire/stage";
import { appUrl } from "@/lib/app-url";
import { copyColumnSelection } from "@/lib/column-clipboard";
import { columnCopyMessage, type Box } from "@/lib/column-select";
import {
  extractPages,
  insertPages,
  movePages,
  pageListLabel,
  removePages,
  rotatePages,
} from "@/lib/pdf-ops";
import { cropPages } from "@/lib/pdf-crop";
import { cropKeyAction, keepCropNote, type CropBox } from "@/lib/crop-box";
import { pageMove } from "@/lib/page-move";
import { NOTE_HEIGHT, NOTE_SIZE, NOTE_WIDTH, type StampNote } from "@/lib/pdf-fill";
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
  type PageChange,
  type PageDestinations,
} from "@/lib/page-answers";
import { hasPartialFill, partialFillClause, saveFollowThrough } from "@/lib/fill-report";
import { invokeMessage } from "@/lib/invoke-message";
import { leaveAfterSave } from "@/lib/leave-prompt";
import {
  MAX_PDF_BYTES,
  PDF_TOO_LARGE,
  readCappedPdfFile,
  rejectOversizedPdf,
} from "@/lib/pdf-limit";
import { pushUndoSnapshot } from "@/lib/undo-stack";
import { fieldsFromValues } from "@/lib/raster-fill";
import { buildSavedCopy, type SavedCopy } from "@/lib/save-copy";
import {
  isOwnerLocked,
  LOCKED_FIELDS,
  LOCKED_FIELDS_BROWSER,
  LOCKED_PAGES,
  LOCKED_PAGES_BROWSER,
  releasedCopyName,
  savedCopyMessage,
  TEXT_BOX,
  TEXT_BOX_LOCKED,
} from "@/lib/save-plan";
import { referencePageIndex } from "@/lib/image-drop";
import { openPdfDocument } from "@/lib/pdfjs-client";
import type { EditorSnapshot } from "@/lib/tabs";
import {
  checkAndInstallUpdate,
  desktopShell,
  destroyWindow,
  dismissDefaultAppsPrompt,
  fillLockedForm,
  listenForOpenedPdfs,
  noteOpenPdf,
  openDefaultApps,
  releaseLockedForm,
  savePdfWithDialog,
  shouldPromptForDefaultApps,
} from "@/lib/desktop";

type Doc = { name: string; pdf: PDFDocumentProxy };
type Pending = { name: string; bytes: Uint8Array; sourcePath: string | null };
type HeldNote = StampNote & { id: string };
type PageSnapshot = {
  bytes: Uint8Array;
  values: Record<string, string>;
  notes: HeldNote[];
  anchors: FieldAnchor[];
  destinations: PageDestinations;
  dirty: boolean;
  rotation: number;
  sidelined: HeldNote[];
};

export type LeaveResult = "kept" | "discarded" | "saved" | "partial" | "busy";

export type ReaderHandle = {
  confirmLeave: (kind: "document" | "window" | "update") => Promise<LeaveResult>;
  isDirty: () => boolean;
  isBusy: () => boolean;
  isLocked: () => boolean;
  hasDocument: () => boolean;
  /** Size, in PDF points, of the page an image insert should match. */
  pageBox: (beforeIndex: number) => Promise<{ width: number; height: number } | null>;
  insertPdfPages: (bytes: Uint8Array, beforeIndex: number, count: number) => Promise<boolean>;
};

type ReaderProps = {
  ref?: Ref<ReaderHandle>;
  launch?: { name: string; bytes: Uint8Array; sourcePath: string | null; unsaved?: boolean };
  active?: boolean;
  hosted?: boolean;
  /** Insertion line for images dragged over this document's thumbnails. */
  imageInsertAt?: number | null;
  onOpenFile?: (name: string, bytes: Uint8Array, sourcePath: string | null) => void;
  onDirty?: (dirty: boolean) => void;
  onIdentity?: (name: string, sourcePath: string | null) => void | Promise<void>;
  onEditor?: (editor: EditorSnapshot) => void;
  onDragEnd?: () => void;
  onBusy?: (busy: boolean) => void;
  onClosed?: () => void;
  onChrome?: (visible: boolean) => void;
  onDialog?: (open: boolean) => void;
  onLoadFailed?: () => void;
};
type AnswerCarry = {
  values: Record<string, string>;
  notes: HeldNote[];
  remap?: { anchors: FieldAnchor[]; destinations: PageDestinations };
};
type AnswerDrop = { pages: number[]; indices: number[]; atPage: number; epoch: number };

const icon = { size: 18, strokeWidth: 1.75 } as const;

function announceSave(saved: SavedCopy) {
  const message = savedCopyMessage(saved.notice, saved.detail, saved.report);
  if (hasPartialFill(saved.report) || saved.notice === "picture-failed") toast.warning(message);
  else toast.success(message);
}

async function fieldAnchors(pdf: PDFDocumentProxy): Promise<FieldAnchor[]> {
  const anchors: FieldAnchor[] = [];
  for (let page = 1; page <= pdf.numPages; page++) {
    const sheet = await pdf.getPage(page);
    const annots = await sheet.getAnnotations();
    for (const annot of annots) {
      if (annot.subtype !== "Widget" || !annot.rect) continue;
      const rect = annot.rect as number[];
      anchors.push({
        id: String(annot.id ?? ""),
        name: typeof annot.fieldName === "string" ? annot.fieldName : "",
        page,
        rect: [rect[0] ?? 0, rect[1] ?? 0, rect[2] ?? 0, rect[3] ?? 0] as [
          number,
          number,
          number,
          number,
        ],
      });
    }
  }
  return anchors;
}

const PENS = [
  { id: "red", label: "Red", color: "#D7263D", width: 3.5, alpha: 1, highlighter: false },
  { id: "green", label: "Green", color: "#2E8B45", width: 3.5, alpha: 1, highlighter: false },
  { id: "blue", label: "Blue", color: "#2B6CB0", width: 3.5, alpha: 1, highlighter: false },
  { id: "black", label: "Black", color: "#1B2330", width: 3.5, alpha: 1, highlighter: false },
  {
    id: "highlight",
    label: "Yellow highlighter",
    color: "#F5D90A",
    width: 22,
    alpha: 0.45,
    highlighter: true,
  },
] as const;

export function Reader({
  ref,
  launch,
  active = true,
  hosted = false,
  imageInsertAt = null,
  onOpenFile,
  onDirty,
  onIdentity,
  onEditor,
  onDragEnd,
  onBusy,
  onClosed,
  onChrome,
  onDialog,
  onLoadFailed,
}: ReaderProps = {}) {
  const openRef = useRef<HTMLInputElement>(null);
  const bytesRef = useRef<Uint8Array | null>(null);
  const nameRef = useRef("document.pdf");
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const genRef = useRef(0);
  const sessionRef = useRef(0);
  const openGeneration = useRef(0);
  const dropEpoch = useRef(0);
  const dialogRef = useRef(false);
  const past = useRef<PageSnapshot[]>([]);
  const pageRef = useRef(1);
  const anchor = useRef(0);
  const busyRef = useRef(false);
  const presentingRef = useRef(false);
  const fillingRef = useRef(false);
  const placingRef = useRef(false);
  const fieldValuesRef = useRef<Record<string, string>>({});
  const notesRef = useRef<Array<StampNote & { id: string }>>([]);
  const fillView = useRef<{ mode: ViewMode; zoom: number } | null>(null);
  const lockedRef = useRef(false);
  const lockedChoice = useRef<((choice: LockedChoice) => void) | null>(null);

  const [doc, setDoc] = useState<Doc | null>(null);
  const [page, setPage] = useState(1);
  const [pageText, setPageText] = useState("1");
  const [selected, setSelected] = useState<number[]>([]);
  const [dirty, setDirty] = useState(() => launch?.unsaved === true);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const leaveIntent = useRef<"document" | "window" | "update">("document");
  const [leaveKind, setLeaveKind] = useState<"document" | "window" | "update">("document");
  const leavingRef = useRef(false);
  const allowClose = useRef(false);
  const runUpdateRef = useRef<() => Promise<void>>(async () => {});
  const [canUndo, setCanUndo] = useState(false);
  const [undoCount, setUndoCount] = useState(0);
  const rotationRef = useRef(0);
  const [rotation, setRotation] = useState(0);
  const hostedRef = useRef(hosted);
  const onOpenFileRef = useRef(onOpenFile);
  const onIdentityRef = useRef(onIdentity);
  const onDragEndRef = useRef(onDragEnd);
  const onClosedRef = useRef(onClosed);
  const onLoadFailedRef = useRef(onLoadFailed);
  const printSlot = useRef<PrintSlot>({ frame: null, url: null });
  hostedRef.current = hosted;
  onOpenFileRef.current = onOpenFile;
  onIdentityRef.current = onIdentity;
  onDragEndRef.current = onDragEnd;
  onClosedRef.current = onClosed;
  onLoadFailedRef.current = onLoadFailed;
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<ViewMode>("fit-width");
  const [columnSelect, setColumnSelect] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [presenting, setPresenting] = useState(false);
  const [inking, setInking] = useState(false);
  const [penId, setPenId] = useState<(typeof PENS)[number]["id"]>("black");
  const [strokes, setStrokes] = useState<InkStroke[]>([]);
  const [scrollRequest, setScrollRequest] = useState(0);
  const [insertOpen, setInsertOpen] = useState(false);
  const [insertBefore, setInsertBefore] = useState(2);
  const [pending, setPending] = useState<Pending | null>(null);
  const [leaving, setLeaving] = useState(false);
  leavingRef.current = leaving;
  const [dragging, setDragging] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [askDefaultApps, setAskDefaultApps] = useState(false);
  const [fillable, setFillable] = useState(false);
  const [locked, setLocked] = useState(false);
  const [lockedPrompt, setLockedPrompt] = useState(false);
  const [pageLock, setPageLock] = useState(false);
  const [filling, setFilling] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [focusNote, setFocusNote] = useState("");
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<HeldNote[]>([]);
  const [answerDrop, setAnswerDrop] = useState<AnswerDrop | null>(null);
  const [licensesOpen, setLicensesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cropping, setCropping] = useState(false);
  const [cropAll, setCropAll] = useState(false);
  const [cropBox, setCropBox] = useState<CropBox | null>(null);
  const croppingRef = useRef(false);
  const cropAllRef = useRef(false);
  const cropBoxRef = useRef<CropBox | null>(null);
  croppingRef.current = cropping;
  cropAllRef.current = cropAll;
  cropBoxRef.current = cropBox;

  pageRef.current = page;
  presentingRef.current = presenting;
  fillingRef.current = filling;
  placingRef.current = placing;
  fieldValuesRef.current = fieldValues;
  notesRef.current = notes;
  dialogRef.current =
    answerDrop !== null ||
    leaving ||
    pending !== null ||
    askDefaultApps ||
    lockedPrompt ||
    pageLock ||
    insertOpen ||
    licensesOpen ||
    settingsOpen;
  const numPages = doc?.pdf.numPages ?? 0;

  const goTo = useCallback((next: number) => {
    setPage(next);
    setScrollRequest((value) => value + 1);
  }, []);

  const show = useCallback(
    async (name: string, bytes: Uint8Array, atPage: number, carry?: AnswerCarry) => {
      dropEpoch.current += 1;
      setAnswerDrop(null);
      const generation = ++genRef.current;
      const pdf = await openPdfDocument(bytes);
      let keep = false;
      try {
        if (generation !== genRef.current) return false;
        let fields = false;
        let ownerLocked = false;
        try {
          const objects = await pdf.getFieldObjects();
          fields = Boolean(objects && Object.keys(objects).length > 0);
        } catch {
          fields = false;
        }
        try {
          ownerLocked = isOwnerLocked(await pdf.getPermissions());
        } catch {
          ownerLocked = false;
        }
        if (generation !== genRef.current) return false;
        let carriedValues: Record<string, string> = {};
        let carriedNotes: HeldNote[] = [];
        if (carry?.remap) {
          const after = await fieldAnchors(pdf);
          if (generation !== genRef.current) return false;
          carriedValues = remapAnswers(
            carry.remap.anchors,
            after,
            carry.values,
            carry.remap.destinations,
          );
          carriedNotes = carry.notes;
        } else if (carry) {
          carriedValues = carry.values;
          carriedNotes = carry.notes;
        }
        const previous = pdfRef.current;
        pdfRef.current = pdf;
        keep = true;
        bytesRef.current = bytes;
        nameRef.current = name;
        setDoc({ name, pdf });
        lockedRef.current = ownerLocked;
        setLocked(ownerLocked);
        setFillable(fields);
        setFieldValues(carriedValues);
        setNotes(carriedNotes);
        if (!carry) {
          setFilling(false);
          setPlacing(false);
        }
        const clamped = Math.min(Math.max(1, atPage), pdf.numPages);
        setPage(clamped);
        setSelected([]);
        setScrollRequest((value) => value + 1);
        await previous?.destroy();
        return true;
      } finally {
        if (!keep) await pdf.destroy();
      }
    },
    [],
  );

  const syncUndo = useCallback(() => {
    const count = past.current.length;
    setUndoCount(count);
    setCanUndo(count > 0);
  }, []);

  const rememberOpen = useCallback((path: string | null) => {
    const generation = ++openGeneration.current;
    return noteOpenPdf(path ? [path] : [], generation);
  }, []);

  const loadBytes = useCallback(
    async (name: string, bytes: Uint8Array, sourcePath: string | null, unsaved = false) => {
      if (busyRef.current) return;
      const session = ++sessionRef.current;
      dropEpoch.current += 1;
      setAnswerDrop(null);
      busyRef.current = true;
      setBusy(true);
      try {
        past.current = [];
        syncUndo();
        rotationRef.current = 0;
        setRotation(0);
        setDirty(unsaved);
        setPresenting(false);
        setCropping(false);
        setCropBox(null);
        const shown = await show(name, bytes, 1);
        if (shown && session === sessionRef.current) {
          try {
            if (hostedRef.current) await onIdentityRef.current?.(name, sourcePath);
            else await rememberOpen(sourcePath);
          } catch (error) {
            toast.error(
              shownError(error, "Quill couldn't protect the original PDF from being overwritten."),
            );
          }
        }
      } catch (error) {
        if (session !== sessionRef.current) return;
        toast.error(error instanceof Error ? error.message : "Quill couldn't open that PDF.");
        if (hostedRef.current) {
          const previous = pdfRef.current;
          pdfRef.current = null;
          bytesRef.current = null;
          void previous?.destroy();
          onLoadFailedRef.current?.();
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [rememberOpen, show, syncUndo],
  );

  const requestOpen = useCallback(
    (name: string, bytes: Uint8Array, sourcePath: string | null) => {
      if (dirty) {
        setPending({ name, bytes, sourcePath });
        return;
      }
      void loadBytes(name, bytes, sourcePath);
    },
    [dirty, loadBytes],
  );

  const readFile = useCallback(
    async (file: File) => {
      if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
        toast.error("Choose a PDF.");
        return;
      }
      try {
        const bytes = await readCappedPdfFile(file);
        if (onOpenFileRef.current) {
          onOpenFileRef.current(file.name, bytes, null);
          return;
        }
        requestOpen(file.name, bytes, null);
      } catch (error) {
        toast.error(invokeMessage(error, "Quill couldn't open that PDF."));
      }
    },
    [requestOpen],
  );

  const edit = useCallback(
    async (
      run: (bytes: Uint8Array) => Promise<Uint8Array>,
      atPage: number | undefined,
      change: PageChange,
      rotationDelta = 0,
      adjustNotes?: (notes: HeldNote[]) => HeldNote[],
    ) => {
      const bytes = bytesRef.current;
      const pdf = pdfRef.current;
      if (!bytes || !pdf || busyRef.current) return false;
      if (lockedRef.current) {
        setPageLock(true);
        return false;
      }
      const session = sessionRef.current;
      setAnswerDrop(null);
      busyRef.current = true;
      setBusy(true);
      const dirtyBefore = dirtyRef.current;
      try {
        const anchors = await fieldAnchors(pdf);
        const destinations = destinationsFor(pdf.numPages, change);
        const values = { ...fieldValuesRef.current };
        const notes = notesRef.current.map((note) => ({ ...note }));
        const next = await run(bytes);
        if (session !== sessionRef.current) return false;
        rejectOversizedPdf(next.byteLength);
        const shownNotes = adjustNotes
          ? adjustNotes(remapNotes(notes, destinations))
          : remapNotes(notes, destinations);
        const shownIds = new Set(shownNotes.map((note) => note.id));
        const snapshot = {
          bytes,
          values,
          notes,
          anchors,
          destinations,
          dirty: dirtyBefore,
          rotation: rotationRef.current,
          sidelined: notes.filter((note) => !shownIds.has(note.id)),
        };
        const shown = await show(nameRef.current, next, atPage ?? pageRef.current, {
          values,
          notes: shownNotes,
          remap: { anchors, destinations },
        });
        if (session !== sessionRef.current || !shown) return false;
        past.current = pushUndoSnapshot(past.current, snapshot);
        if (rotationDelta !== 0) {
          rotationRef.current += rotationDelta;
          setRotation(rotationRef.current);
        }
        syncUndo();
        setDirty(true);
        return true;
      } catch (error) {
        if (session !== sessionRef.current) return false;
        toast.error(error instanceof Error ? error.message : "That change didn't apply.");
        return false;
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [show, syncUndo],
  );

  const chosen = useCallback(() => {
    return selected.length ? [...selected].sort((a, b) => a - b) : [pageRef.current - 1];
  }, [selected]);

  const requestRemove = useCallback(async () => {
    const pdf = pdfRef.current;
    if (!pdf || busyRef.current) return;
    if (lockedRef.current) {
      setPageLock(true);
      return;
    }
    const generation = genRef.current;
    const indices = chosen();
    const removedBefore = indices.filter((index) => index < pageRef.current - 1).length;
    const atPage = pageRef.current - removedBefore;
    if (new Set(indices).size >= pdf.numPages) {
      void edit((bytes) => removePages(bytes, indices), atPage, { kind: "remove", indices });
      return;
    }
    let losing: number[] = [];
    try {
      const anchors = await fieldAnchors(pdf);
      if (generation !== genRef.current || busyRef.current || pdfRef.current !== pdf) return;
      losing = pagesLosingAnswers(indices, anchors, fieldValuesRef.current, notesRef.current);
    } catch {
      if (generation !== genRef.current || busyRef.current || pdfRef.current !== pdf) return;
      losing = [];
    }
    if (losing.length > 0) {
      setAnswerDrop({ pages: losing, indices, atPage, epoch: dropEpoch.current });
      return;
    }
    void edit((bytes) => removePages(bytes, indices), atPage, { kind: "remove", indices });
  }, [chosen, edit]);

  const undo = useCallback(async () => {
    if (busyRef.current) return;
    const session = sessionRef.current;
    const entry = past.current.pop();
    syncUndo();
    if (!entry) return;
    setAnswerDrop(null);
    const pdf = pdfRef.current;
    busyRef.current = true;
    setBusy(true);
    try {
      if (session !== sessionRef.current) return;
      const currentCount = pdf?.numPages ?? 0;
      const currentAnchors = pdf ? await fieldAnchors(pdf) : [];
      if (session !== sessionRef.current) return;
      const values = restoreAnswers(
        entry.values,
        entry.anchors,
        fieldValuesRef.current,
        currentAnchors,
        entry.destinations,
        currentCount,
      );
      const notes = restoreNotes(notesRef.current, entry.notes, entry.destinations, currentCount);
      const have = new Set(notes.map((note) => note.id));
      for (const note of entry.sidelined) {
        if (!have.has(note.id)) notes.push(note);
      }
      if (session !== sessionRef.current) return;
      const shown = await show(nameRef.current, entry.bytes, pageRef.current, { values, notes });
      if (session !== sessionRef.current || !shown) return;
      rotationRef.current = entry.rotation;
      setRotation(entry.rotation);
      setDirty(
        dirtyAfterPageUndo(
          values,
          entry.values,
          notes,
          entry.notes,
          entry.dirty,
          past.current.length > 0,
        ),
      );
    } catch (error) {
      if (session !== sessionRef.current) return;
      past.current.push(entry);
      syncUndo();
      toast.error(error instanceof Error ? error.message : "Couldn't undo that.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [show, syncUndo]);

  const finishLockedChoice = useCallback((choice: LockedChoice) => {
    const resolve = lockedChoice.current;
    if (!resolve) return;
    lockedChoice.current = null;
    setLockedPrompt(false);
    resolve(choice);
  }, []);

  const saveCopy = useCallback(async () => {
    const bytes = bytesRef.current;
    const pdf = pdfRef.current;
    if (!bytes || !pdf || busyRef.current) return "no";
    busyRef.current = true;
    setBusy(true);
    try {
      const answers = await fieldsFromValues(pdf, fieldValuesRef.current);
      const written = notesRef.current.filter((note) => note.text);
      const saved = await buildSavedCopy({
        bytes,
        pdf,
        answers,
        notes: written,
        locked: lockedRef.current,
        canPdfium: desktopShell,
        ask: () =>
          new Promise((resolve) => {
            lockedChoice.current = resolve;
            setLockedPrompt(true);
          }),
        fillLocked: desktopShell ? fillLockedForm : undefined,
      });
      if (!saved) return "no";
      const wrote = await deliverBytes(saved.bytes, nameRef.current);
      if (!wrote) return "no";
      const follow = saveFollowThrough({ notice: saved.notice, report: saved.report });
      dropEpoch.current += 1;
      setAnswerDrop(null);
      if (follow.markClean) {
        past.current = [];
        syncUndo();
      }
      if (follow.reload && saved.bytes !== bytes)
        await show(nameRef.current, saved.bytes, pageRef.current);
      if (follow.markClean) setDirty(false);
      announceSave(saved);
      return follow.allowClose ? "saved" : "partial";
    } catch (error) {
      toast.error(shownError(error, "Couldn't save a copy."));
      return "no";
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [show, syncUndo]);

  const printCurrent = useCallback(async () => {
    const bytes = bytesRef.current;
    const pdf = pdfRef.current;
    if (!bytes) return;
    const warn = () => {
      printPdfInto(printSlot.current, bytes);
      toast("Printed the original file. The answers are only on screen until you save a copy.");
    };
    if (!pdf || busyRef.current) {
      printPdfInto(printSlot.current, bytes);
      return;
    }
    let answers: Awaited<ReturnType<typeof fieldsFromValues>> = [];
    const written = notesRef.current.filter((note) => note.text);
    try {
      answers = await fieldsFromValues(pdf, fieldValuesRef.current);
    } catch {
      if (written.length > 0 || Object.keys(fieldValuesRef.current).length > 0) warn();
      else printPdfInto(printSlot.current, bytes);
      return;
    }
    if (answers.length === 0 && written.length === 0) {
      printPdfInto(printSlot.current, bytes);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const saved = await buildSavedCopy({
        bytes,
        pdf,
        answers,
        notes: written,
        locked: lockedRef.current,
        canPdfium: desktopShell,
        ask: async () => "picture",
        fillLocked: desktopShell ? fillLockedForm : undefined,
      });
      if (!saved) {
        warn();
        return;
      }
      printPdfInto(printSlot.current, saved.bytes);
    } catch {
      warn();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const extract = useCallback(async () => {
    const bytes = bytesRef.current;
    if (!bytes || busyRef.current) return;
    if (lockedRef.current) {
      setPageLock(true);
      return;
    }
    const indices = chosen();
    busyRef.current = true;
    setBusy(true);
    try {
      const out = await extractPages(bytes, indices);
      const label = pageListLabel(indices.map((index) => index + 1));
      const saved = await deliverBytes(
        out,
        `${nameRef.current.replace(/\.pdf$/i, "")} (pages ${label}).pdf`,
      );
      if (!saved) return;
      toast.success(
        desktopShell
          ? "Extracted pages saved. This document was not changed."
          : "Extracted pages downloaded. This document was not changed.",
      );
    } catch (error) {
      toast.error(shownError(error, "Couldn't extract those pages."));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [chosen]);

  const releaseLocked = useCallback(
    async (flatten: boolean) => {
      const bytes = bytesRef.current;
      const pdf = pdfRef.current;
      if (!bytes || !pdf || busyRef.current || !desktopShell) return;
      busyRef.current = true;
      setBusy(true);
      try {
        const answers = await fieldsFromValues(pdf, fieldValuesRef.current);
        const released = await releaseLockedForm(
          bytes,
          answers.map((field) => ({ name: field.name, kind: field.kind, value: field.value })),
          flatten,
        );
        const suggested = releasedCopyName(nameRef.current, flatten);
        const path = await savePdfWithDialog(released.bytes, suggested);
        if (!path) return;
        const savedName = path.split(/[/\\]/).pop() || suggested;
        const follow = saveFollowThrough({ notice: "locked-fields", report: released.report });
        if (follow.markClean) {
          past.current = [];
          syncUndo();
        }
        setPageLock(false);
        if (follow.reload) {
          const shown = await show(savedName, released.bytes, pageRef.current);
          if (shown) {
            try {
              if (hostedRef.current) await onIdentityRef.current?.(savedName, path);
              else await rememberOpen(path);
            } catch (error) {
              toast.error(
                shownError(
                  error,
                  "Quill couldn't protect the original PDF from being overwritten.",
                ),
              );
            }
          }
          if (lockedRef.current) {
            toast.error("Quill saved the copy, but the lock is still on it.");
            return;
          }
        }
        if (follow.markClean) setDirty(false);
        const base = flatten
          ? "Saved a flattened copy. The form is gone, and you can change the pages now."
          : "Saved an unlocked copy. The fields stay fillable, and you can change the pages now.";
        const partial = partialFillClause(released.report);
        if (partial) toast.warning(`${base} ${partial}`);
        else toast.success(base);
      } catch (error) {
        toast.error(shownError(error, "Quill couldn't save that copy."));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [rememberOpen, show, syncUndo],
  );

  const onZoom = useCallback((factor: number) => {
    setZoom((value) => Math.min(3, Math.max(0.5, value * factor)));
  }, []);

  const copyColumn = useCallback(async (pageNumber: number, box: Box) => {
    const bytes = bytesRef.current;
    if (!bytes) return;
    try {
      const result = await copyColumnSelection(bytes, pageNumber - 1, box);
      if (result.status === "stale") return;
      if (result.status === "empty") {
        toast("No text in that box.");
        return;
      }
      toast.success(columnCopyMessage(result.rows, result.columns));
    } catch (error) {
      toast.error(invokeMessage(error, "Couldn't copy that column."));
    }
  }, []);

  const onSpyPage = useCallback((next: number) => {
    setPage((current) => (current === next ? current : next));
  }, []);

  const enterPresent = useCallback(() => {
    setCropping(false);
    setCropBox(null);
    setPresenting(true);
    setScrollRequest((value) => value + 1);
  }, []);

  const leavePresent = useCallback(() => {
    setPresenting(false);
    setScrollRequest((value) => value + 1);
  }, []);

  const enterFill = useCallback(() => {
    setCropping(false);
    setCropBox(null);
    if (presentingRef.current) setPresenting(false);
    fillView.current = { mode, zoom };
    setMode("fit-page");
    setZoom(1);
    setFilling(true);
    setScrollRequest((value) => value + 1);
  }, [mode, zoom]);

  const leaveFill = useCallback(() => {
    const prior = fillView.current;
    fillView.current = null;
    if (prior) {
      setMode(prior.mode);
      setZoom(prior.zoom);
    }
    setFilling(false);
    setPlacing(false);
    setScrollRequest((value) => value + 1);
  }, []);

  const placeNote = useCallback((pageNumber: number, x: number, y: number) => {
    const id = crypto.randomUUID();
    setNotes((current) => [
      ...current,
      {
        id,
        page: pageNumber,
        x,
        y,
        text: "",
        size: NOTE_SIZE,
        width: NOTE_WIDTH,
        height: NOTE_HEIGHT,
      },
    ]);
    setFocusNote(id);
    setPlacing(false);
    setDirty(true);
  }, []);

  const leaveWait = useRef<((result: LeaveResult) => void) | null>(null);
  const leaveEpoch = useRef(0);

  const releasePrint = useCallback(() => {
    releasePrintSlot(printSlot.current);
  }, []);

  const closeDoc = useCallback(() => {
    releasePrint();
    sessionRef.current += 1;
    dropEpoch.current += 1;
    setAnswerDrop(null);
    genRef.current += 1;
    const previous = pdfRef.current;
    pdfRef.current = null;
    bytesRef.current = null;
    past.current = [];
    rotationRef.current = 0;
    setRotation(0);
    setDoc(null);
    lockedRef.current = false;
    setLocked(false);
    setFillable(false);
    setFilling(false);
    setPlacing(false);
    setFieldValues({});
    setNotes([]);
    setSelected([]);
    setDirty(false);
    setUndoCount(0);
    setCanUndo(false);
    setPresenting(false);
    setPage(1);
    setPending(null);
    leavingRef.current = false;
    setLeaving(false);
    setPageLock(false);
    void previous?.destroy();
    if (hostedRef.current) onClosedRef.current?.();
    else if (!busyRef.current) void rememberOpen(null);
  }, [releasePrint, rememberOpen]);

  const settleLeave = useCallback((result: LeaveResult) => {
    leaveEpoch.current += 1;
    const resolve = leaveWait.current;
    leaveWait.current = null;
    leavingRef.current = false;
    setLeaving(false);
    resolve?.(result);
  }, []);

  const confirmLeave = useCallback(
    (kind: "document" | "window" | "update") => {
      if (busyRef.current || leavingRef.current) return Promise.resolve<LeaveResult>("busy");
      if (!doc) return Promise.resolve<LeaveResult>("discarded");
      if (!dirtyRef.current) {
        if (kind === "document") closeDoc();
        return Promise.resolve<LeaveResult>("discarded");
      }
      leaveIntent.current = kind;
      setLeaveKind(kind);
      leavingRef.current = true;
      setLeaving(true);
      return new Promise<LeaveResult>((resolve) => {
        leaveWait.current = resolve;
      });
    },
    [closeDoc, doc],
  );

  useImperativeHandle(
    ref,
    () => ({
      confirmLeave,
      isDirty: () => dirtyRef.current,
      isBusy: () => busyRef.current,
      isLocked: () => lockedRef.current,
      hasDocument: () => pdfRef.current != null,
      pageBox: async (beforeIndex: number) => {
        const pdf = pdfRef.current;
        if (!pdf || pdf.numPages < 1) return null;
        const index = referencePageIndex(beforeIndex, pdf.numPages);
        const sheet = await pdf.getPage(index + 1);
        const view = sheet.getViewport({ scale: 1 });
        if (
          !Number.isFinite(view.width) ||
          !Number.isFinite(view.height) ||
          view.width <= 0 ||
          view.height <= 0
        ) {
          return null;
        }
        return { width: view.width, height: view.height };
      },
      insertPdfPages: (bytes: Uint8Array, beforeIndex: number, count: number) => {
        if (count < 1) return Promise.resolve(false);
        const indices = Array.from({ length: count }, (_, index) => index);
        return edit(
          (current) => insertPages(current, bytes, indices, beforeIndex),
          beforeIndex + 1,
          { kind: "insert", beforeIndex, count },
        );
      },
    }),
    [confirmLeave, edit],
  );

  const requestClose = useCallback(() => {
    void confirmLeave("document");
  }, [confirmLeave]);

  const finishLeave = useCallback(
    (action: "keep" | "discard" | "save") => {
      if (busyRef.current) {
        if (action === "keep") settleLeave("kept");
        return;
      }
      const intent = leaveIntent.current;
      if (action === "keep") {
        settleLeave("kept");
        return;
      }
      const done = (result: LeaveResult) => {
        if (!hostedRef.current && intent === "window") {
          settleLeave(result);
          allowClose.current = true;
          void destroyWindow();
          return;
        }
        if (!hostedRef.current && intent === "update") {
          settleLeave(result);
          allowClose.current = true;
          void runUpdateRef.current().finally(() => {
            allowClose.current = false;
          });
          return;
        }
        if (intent === "document") {
          settleLeave(result);
          closeDoc();
          return;
        }
        settleLeave(result);
      };
      if (action === "discard") {
        sessionRef.current += 1;
        dropEpoch.current += 1;
        setAnswerDrop(null);
        done("discarded");
        return;
      }
      const epoch = leaveEpoch.current;
      void saveCopy().then((saved) => {
        const follow = leaveAfterSave(epoch, leaveEpoch.current, saved);
        if (follow === "ignore") return;
        if (follow === "close") done("saved");
        else if (follow === "partial") settleLeave("partial");
        else settleLeave("kept");
      });
    },
    [closeDoc, saveCopy, settleLeave],
  );

  const pen = PENS.find((item) => item.id === penId) ?? PENS[3];

  const addStroke = useCallback((stroke: InkStroke) => {
    setStrokes((current) => [...current, stroke]);
  }, []);

  useEffect(() => {
    if (presenting) return;
    setInking(false);
    setStrokes([]);
  }, [presenting]);

  useEffect(() => {
    setPageText(String(page));
  }, [page]);

  useEffect(() => {
    if (hosted && !active) return;
    document.title = doc ? `${dirty ? "• " : ""}${doc.name} — Quill` : "Quill";
  }, [doc, dirty, hosted, active]);

  useEffect(() => {
    onDirty?.(dirty);
  }, [onDirty, dirty]);

  useEffect(() => {
    if (!onEditor) return;
    const formEdits: Record<string, string> = {};
    for (const [key, value] of Object.entries(fieldValues)) formEdits[key] = value;
    for (const note of notes) {
      if (note.text) formEdits[`note:${note.id}`] = note.text;
    }
    onEditor({ page, mode, zoom, undo: undoCount, formEdits, rotation });
  }, [onEditor, page, mode, zoom, undoCount, fieldValues, notes, rotation]);

  useEffect(() => {
    if (hosted && !active) return;
    onChrome?.(!presenting && !filling);
  }, [hosted, active, presenting, filling, onChrome]);

  useEffect(() => {
    if (hosted && !active) return;
    onDialog?.(dialogRef.current);
  }, [
    hosted,
    active,
    onDialog,
    leaving,
    pending,
    answerDrop,
    askDefaultApps,
    lockedPrompt,
    pageLock,
    insertOpen,
    licensesOpen,
    settingsOpen,
  ]);

  const launchStarted = useRef(false);
  useEffect(() => {
    if (!launch || launchStarted.current) return;
    launchStarted.current = true;
    void loadBytes(launch.name, launch.bytes, launch.sourcePath, launch.unsaved === true);
  }, [launch, loadBytes]);

  const finishLeaveRef = useRef(finishLeave);
  finishLeaveRef.current = finishLeave;
  useEffect(() => {
    if (active || !hosted) return;
    setInsertOpen(false);
    setPending(null);
    setAnswerDrop(null);
    setPageLock(false);
    setLicensesOpen(false);
    setSettingsOpen(false);
    if (lockedChoice.current) {
      const resolve = lockedChoice.current;
      lockedChoice.current = null;
      setLockedPrompt(false);
      resolve("cancel");
    }
    if (leavingRef.current) finishLeaveRef.current("keep");
  }, [active, hosted]);

  useEffect(() => {
    if (hosted && !active) return;
    onBusy?.(busy);
  }, [hosted, active, busy, onBusy]);

  useEffect(() => {
    const slot = printSlot.current;
    return () => {
      releasePrintSlot(slot);
      const previous = pdfRef.current;
      pdfRef.current = null;
      void previous?.destroy();
    };
  }, []);

  const requestOpenRef = useRef(requestOpen);
  requestOpenRef.current = requestOpen;

  useEffect(() => {
    if (!desktopShell || hosted) return;
    let stop = () => {};
    let cancelled = false;
    void listenForOpenedPdfs(
      (name, bytes, path) => {
        if (bytes.byteLength > MAX_PDF_BYTES) {
          toast.error(PDF_TOO_LARGE);
          return;
        }
        requestOpenRef.current(name, bytes, path);
      },
      (error) => {
        toast.error(invokeMessage(error, "Couldn't open that PDF."));
      },
    )
      .then((unlisten) => {
        if (cancelled) unlisten();
        else stop = unlisten;
      })
      .catch((error) => {
        toast.error(invokeMessage(error, "Couldn't open that PDF."));
      });
    return () => {
      cancelled = true;
      stop();
    };
  }, [hosted]);

  useEffect(() => {
    if (!desktopShell || hosted) return;
    let stop = () => {};
    let cancelled = false;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested((event) => {
          if (allowClose.current) return;
          if (busyRef.current) {
            event.preventDefault();
            return;
          }
          if (!dirtyRef.current && !leavingRef.current) return;
          event.preventDefault();
          if (leavingRef.current) return;
          leaveIntent.current = "window";
          setLeaveKind("window");
          leavingRef.current = true;
          setLeaving(true);
        }),
      )
      .then((unlisten) => {
        if (cancelled) unlisten();
        else stop = unlisten;
      })
      .catch(() => {
        // The browser preview has no window to hold.
      });
    return () => {
      cancelled = true;
      stop();
    };
  }, [hosted]);

  useEffect(() => {
    if (hosted) return;
    if (shouldPromptForDefaultApps()) setAskDefaultApps(true);
  }, [hosted]);

  const runUpdate = useCallback(async () => {
    if (updating) return;
    setUpdating(true);
    try {
      const result = await checkAndInstallUpdate();
      if (result === "none") toast.success("Quill is up to date.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn't check for an update.");
    } finally {
      setUpdating(false);
    }
  }, [updating]);
  runUpdateRef.current = runUpdate;

  const onUpdate = useCallback(() => {
    if (!desktopShell || updating) return;
    if (dirtyRef.current) {
      leaveIntent.current = "update";
      setLeaveKind("update");
      leavingRef.current = true;
      setLeaving(true);
      return;
    }
    void runUpdate();
  }, [runUpdate, updating]);

  const finishDefaultApps = useCallback((openSettings: boolean) => {
    dismissDefaultAppsPrompt();
    setAskDefaultApps(false);
    if (!openSettings) return;
    void openDefaultApps().catch((error) => {
      toast.error(
        error instanceof Error ? error.message : "Couldn't open Windows default app settings.",
      );
    });
  }, []);

  useEffect(() => {
    if (hosted) return;
    const onBefore = (event: BeforeUnloadEvent) => {
      if (!dirty) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBefore);
    return () => window.removeEventListener("beforeunload", onBefore);
  }, [dirty, hosted]);

  const cancelCrop = useCallback(() => {
    setCropping(false);
    setCropBox(null);
  }, []);

  const applyCrop = useCallback(async () => {
    const box = cropBoxRef.current;
    const pdf = pdfRef.current;
    if (!pdf || busyRef.current) return;
    if (!box) {
      toast("Drag a box on the page first.");
      return;
    }
    if (lockedRef.current) {
      setPageLock(true);
      return;
    }
    if (box.width < 4 || box.height < 4) {
      toast("Drag a larger box.");
      return;
    }
    const indices = cropAllRef.current
      ? Array.from({ length: pdf.numPages }, (_, index) => index)
      : [pageRef.current - 1];
    let skipped: number[] = [];
    const ok = await edit(
      async (bytes) => {
        const result = await cropPages(bytes, indices, box);
        skipped = result.skipped;
        return result.bytes;
      },
      undefined,
      { kind: "crop" },
      0,
      (notes) => notes.filter((note) => keepCropNote(note, box, indices, skipped)),
    );
    if (!ok) return;
    setCropping(false);
    setCropBox(null);
    if (skipped.length === 0) return;
    const label = pageListLabel(skipped);
    const one = skipped.length === 1;
    toast(
      `Skipped ${one ? "page" : "pages"} ${label}. ${one ? "It is" : "They are"} smaller than the crop box.`,
    );
  }, [edit]);

  useEffect(() => {
    if (hosted && !active) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = Boolean(target?.closest("input, textarea, select, [contenteditable='true']"));
      const meta = event.metaKey || event.ctrlKey;
      const cropAction = cropKeyAction({
        key: event.key,
        typing: typing && (target as HTMLInputElement | null)?.type !== "checkbox",
        cropping: croppingRef.current,
      });
      if (cropAction && !dialogRef.current && !fillingRef.current && !presentingRef.current) {
        // Alt+drag is a column select. Escape ends that drag and leaves crop mode on.
        if (cropAction === "cancel" && document.querySelector(".q-stage[data-column-drag='true']")) {
          return;
        }
        event.preventDefault();
        if (cropAction === "cancel") cancelCrop();
        else void applyCrop();
        return;
      }
      if (event.key === "Escape" && fillingRef.current) {
        event.preventDefault();
        if (typing) {
          (target as HTMLElement | null)?.blur();
          return;
        }
        if (placingRef.current) {
          setPlacing(false);
          return;
        }
        leaveFill();
        return;
      }
      if (event.key === "Escape" && presentingRef.current) {
        event.preventDefault();
        leavePresent();
        return;
      }
      if (presentingRef.current && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
        event.preventDefault();
        const delta = event.key === "ArrowRight" ? 1 : -1;
        goTo(Math.min(numPages, Math.max(1, pageRef.current + delta)));
        return;
      }
      if (meta && event.key.toLowerCase() === "p") {
        event.preventDefault();
        printCurrent();
        return;
      }
      if (meta && event.key.toLowerCase() === "s") {
        event.preventDefault();
        saveCopy();
        return;
      }
      if (
        isPageUndo({
          key: event.key,
          meta,
          shift: event.shiftKey,
          typing,
          forms: fillingRef.current,
          presenting: presentingRef.current,
          dialog: dialogRef.current,
        })
      ) {
        event.preventDefault();
        void undo();
        return;
      }
      if (typing || !doc || presentingRef.current || fillingRef.current) return;
      if (event.key === "f") {
        setMode("fit-page");
        setZoom(1);
      } else if (event.key === "w" && !meta) {
        setMode("fit-width");
        setZoom(1);
      } else if (event.key === "r" && event.shiftKey) {
        void edit((bytes) => rotatePages(bytes, chosen(), -90), undefined, { kind: "rotate" }, -90);
      } else if (event.key === "r") {
        void edit((bytes) => rotatePages(bytes, chosen(), 90), undefined, { kind: "rotate" }, 90);
      } else if (event.key === "ArrowRight" || event.key === "PageDown") {
        if (mode === "fit-page") goTo(Math.min(numPages, pageRef.current + 1));
      } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
        if (mode === "fit-page") goTo(Math.max(1, pageRef.current - 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    active,
    chosen,
    doc,
    edit,
    goTo,
    hosted,
    leaveFill,
    leavePresent,
    mode,
    numPages,
    applyCrop,
    cancelCrop,
    printCurrent,
    saveCopy,
    undo,
  ]);

  const showDialogs = !hosted || active;
  const confirmCopy = answerDrop
    ? removeConfirmCopy(
        answerDrop.indices.length,
        pageListLabel(answerDrop.pages),
        answerDrop.pages.length,
      )
    : null;

  return (
    <div
      className="quire"
      data-drag={dragging || undefined}
      data-present={presenting || undefined}
      data-fill={filling || undefined}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragging(false);
        onDragEndRef.current?.();
        for (const file of event.dataTransfer.files) void readFile(file);
      }}
    >
      {filling ? (
        <>
          <div className="q-markers">
            <button
              type="button"
              className="q-float"
              aria-label="Add a text box"
              aria-pressed={placing}
              data-on={placing || undefined}
              title={locked ? TEXT_BOX_LOCKED : TEXT_BOX}
              onClick={() => setPlacing((value) => !value)}
            >
              <Type size={22} strokeWidth={1.5} />
            </button>
          </div>
          <button
            type="button"
            className="q-fill-save"
            disabled={busy}
            title={
              locked
                ? desktopShell
                  ? LOCKED_FIELDS
                  : LOCKED_FIELDS_BROWSER
                : "Save a copy. The fields stay editable."
            }
            onClick={() => void saveCopy()}
          >
            Save a copy
          </button>
          <button type="button" className="q-exit" aria-label="Leave forms" onClick={leaveFill}>
            <X size={22} strokeWidth={1.5} />
          </button>
        </>
      ) : presenting ? (
        <>
          <div className="q-markers">
            <button
              type="button"
              className="q-float"
              aria-label="Mark up"
              aria-pressed={inking}
              data-on={inking || undefined}
              style={{ color: pen.color }}
              onClick={() => setInking((value) => !value)}
            >
              <MarkerIcon color={pen.color} highlighter={pen.highlighter} />
            </button>
            <div className="q-marker-colors">
              {PENS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="q-float"
                  aria-label={item.label}
                  data-on={penId === item.id || undefined}
                  style={{ color: item.color }}
                  onClick={() => {
                    setPenId(item.id);
                    setInking(true);
                  }}
                >
                  <MarkerIcon color={item.color} highlighter={item.highlighter} />
                </button>
              ))}
              <button
                type="button"
                className="q-float"
                aria-label="Erase all markups"
                onClick={() => setStrokes([])}
              >
                <EraserIcon />
              </button>
            </div>
          </div>
          <button
            type="button"
            className="q-exit"
            aria-label="Leave presentation"
            onClick={leavePresent}
          >
            <X size={22} strokeWidth={1.5} />
          </button>
        </>
      ) : hosted && !doc ? null : (
        <header className="q-bar">
          {hosted ? null : (
            <div className="q-brand">
              {doc ? (
                <button
                  type="button"
                  className="q-brand-hit"
                  onClick={requestClose}
                  aria-label="Close this PDF"
                  disabled={busy}
                >
                  <img className="q-logo" src={appUrl("/quill-logo.png")} alt="" />
                </button>
              ) : (
                <img className="q-logo" src={appUrl("/quill-logo.png")} alt="Quill" />
              )}
            </div>
          )}
          {doc && !hosted ? (
            <div className="q-file">
              <strong title={doc.name}>{doc.name}</strong>
              {dirty ? <span className="q-muted">Unsaved</span> : null}
            </div>
          ) : null}
          <div className="q-actions">
            <button
              type="button"
              className="q-btn"
              disabled={busy}
              onClick={() => openRef.current?.click()}
            >
              <FolderOpen {...icon} />
              Open
            </button>
            {desktopShell && !doc ? (
              <button
                type="button"
                className="q-btn"
                disabled={updating}
                onClick={() => void onUpdate()}
              >
                {updating ? "Checking…" : "Update"}
              </button>
            ) : null}
            {!doc ? (
              <button type="button" className="q-btn" onClick={() => setLicensesOpen(true)}>
                Licenses
              </button>
            ) : null}
            {!doc ? (
              <button type="button" className="q-btn" onClick={() => setSettingsOpen(true)}>
                Settings
              </button>
            ) : null}
            {doc ? (
              <>
                <span className="q-group">
                  <button
                    type="button"
                    className="q-btn"
                    disabled={busy}
                    title={
                      locked
                        ? desktopShell
                          ? LOCKED_PAGES
                          : LOCKED_PAGES_BROWSER
                        : "Insert pages from another PDF. Fillable fields come with the pages."
                    }
                    onClick={() => {
                      if (locked) {
                        setPageLock(true);
                        return;
                      }
                      setInsertBefore(Math.min(numPages + 1, page + 1));
                      setInsertOpen(true);
                    }}
                  >
                    Insert
                  </button>
                  <button
                    type="button"
                    className="q-btn"
                    disabled={busy}
                    title={
                      locked
                        ? desktopShell
                          ? LOCKED_PAGES
                          : LOCKED_PAGES_BROWSER
                        : "Extract selected pages. Fillable fields come with the pages."
                    }
                    onClick={() => void extract()}
                  >
                    <FileOutput {...icon} />
                    Extract
                  </button>
                  <button
                    type="button"
                    className="q-btn icon"
                    disabled={busy || numPages < 2}
                    title={
                      locked
                        ? desktopShell
                          ? LOCKED_PAGES
                          : LOCKED_PAGES_BROWSER
                        : "Remove selected pages"
                    }
                    aria-label="Remove selected pages"
                    onClick={() => void requestRemove()}
                  >
                    <Trash2 {...icon} />
                  </button>
                </span>
                <span className="q-group">
                  <button
                    type="button"
                    className="q-btn icon"
                    disabled={busy}
                    title={
                      locked ? (desktopShell ? LOCKED_PAGES : LOCKED_PAGES_BROWSER) : "Rotate left"
                    }
                    aria-label="Rotate left"
                    onClick={() =>
                      void edit(
                        (bytes) => rotatePages(bytes, chosen(), -90),
                        undefined,
                        { kind: "rotate" },
                        -90,
                      )
                    }
                  >
                    <RotateCcw {...icon} />
                  </button>
                  <button
                    type="button"
                    className="q-btn icon"
                    disabled={busy}
                    title={
                      locked ? (desktopShell ? LOCKED_PAGES : LOCKED_PAGES_BROWSER) : "Rotate right"
                    }
                    aria-label="Rotate right"
                    onClick={() =>
                      void edit(
                        (bytes) => rotatePages(bytes, chosen(), 90),
                        undefined,
                        { kind: "rotate" },
                        90,
                      )
                    }
                  >
                    <RotateCw {...icon} />
                  </button>
                  <button
                    type="button"
                    className="q-btn icon"
                    disabled={!canUndo || busy}
                    title="Undo"
                    aria-label="Undo"
                    onClick={() => void undo()}
                  >
                    <Undo2 {...icon} />
                  </button>
                  <button
                    type="button"
                    className="q-btn"
                    data-on={cropping || undefined}
                    aria-pressed={cropping}
                    disabled={busy}
                    title={
                      locked
                        ? desktopShell
                          ? LOCKED_PAGES
                          : LOCKED_PAGES_BROWSER
                        : "Crop. Drag a box on the page, then apply."
                    }
                    onClick={() => {
                      if (locked) {
                        setPageLock(true);
                        return;
                      }
                      setCropping((value) => {
                        if (value) setCropBox(null);
                        else setColumnSelect(false);
                        return !value;
                      });
                    }}
                  >
                    <CropIcon {...icon} />
                    Crop
                  </button>
                </span>
                <span className="q-group">
                  <button
                    type="button"
                    className="q-btn"
                    data-on={mode === "fit-page" || undefined}
                    title="Fit page (F)"
                    onClick={() => {
                      setMode("fit-page");
                      setZoom(1);
                    }}
                  >
                    <Maximize {...icon} />
                    Fit page
                  </button>
                  <button
                    type="button"
                    className="q-btn"
                    data-on={mode === "fit-width" && zoom === 1 && !presenting ? true : undefined}
                    title="Fit width (W)"
                    onClick={() => {
                      setMode("fit-width");
                      setZoom(1);
                    }}
                  >
                    Fit width
                  </button>
                  <button
                    type="button"
                    className="q-btn icon"
                    aria-label="Zoom out"
                    onClick={() => onZoom(1 / 1.1)}
                  >
                    <Minus {...icon} />
                  </button>
                  <button
                    type="button"
                    className="q-btn icon"
                    aria-label="Zoom in"
                    onClick={() => onZoom(1.1)}
                  >
                    <Plus {...icon} />
                  </button>
                </span>
                <ColumnSelectButton
                  pressed={columnSelect}
                  onToggle={() =>
                    setColumnSelect((value) => {
                      if (!value) {
                        setCropping(false);
                        setCropBox(null);
                      }
                      return !value;
                    })
                  }
                />
                <span className="q-group">
                  <span className="q-page-field">
                    <button
                      type="button"
                      className="q-btn icon"
                      aria-label="Previous page"
                      disabled={page <= 1}
                      onClick={() => goTo(page - 1)}
                    >
                      <ChevronLeft {...icon} />
                    </button>
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        const next = Number(pageText);
                        if (Number.isFinite(next)) goTo(Math.min(numPages, Math.max(1, next)));
                        else setPageText(String(page));
                      }}
                    >
                      <input
                        className="q-page-input"
                        inputMode="numeric"
                        aria-label="Page number"
                        value={pageText}
                        onChange={(event) => setPageText(event.target.value.replace(/\D/g, ""))}
                      />
                    </form>
                    <span>of {numPages}</span>
                    <button
                      type="button"
                      className="q-btn icon"
                      aria-label="Next page"
                      disabled={page >= numPages}
                      onClick={() => goTo(page + 1)}
                    >
                      <ChevronRight {...icon} />
                    </button>
                  </span>
                  <button
                    type="button"
                    className="q-btn"
                    title={
                      locked
                        ? desktopShell
                          ? LOCKED_FIELDS
                          : LOCKED_FIELDS_BROWSER
                        : "Fill the fields. Save a copy keeps them editable."
                    }
                    onClick={enterFill}
                  >
                    Forms
                  </button>
                  <button type="button" className="q-btn" onClick={enterPresent}>
                    Present
                  </button>
                  <button
                    type="button"
                    className="q-btn"
                    disabled={busy}
                    title="Print (Ctrl+P)"
                    onClick={printCurrent}
                  >
                    <Printer {...icon} />
                    Print
                  </button>
                  <button
                    type="button"
                    className="q-btn primary"
                    disabled={busy}
                    title={
                      locked
                        ? desktopShell
                          ? LOCKED_FIELDS
                          : LOCKED_FIELDS_BROWSER
                        : "Save a copy. The fields stay editable."
                    }
                    onClick={saveCopy}
                  >
                    <Download {...icon} />
                    Save a copy
                  </button>
                </span>
                <button type="button" className="q-btn" onClick={() => setSettingsOpen(true)}>
                  Settings
                </button>
              </>
            ) : null}
          </div>
          {cropping ? (
            <div className="q-crop-bar">
              <label className="q-crop-all">
                <input
                  type="checkbox"
                  checked={cropAll}
                  onChange={(event) => setCropAll(event.target.checked)}
                />
                Apply to all pages
              </label>
              <button
                type="button"
                className="q-btn primary"
                disabled={busy}
                onClick={() => void applyCrop()}
              >
                Apply
              </button>
              <button type="button" className="q-btn" onClick={cancelCrop}>
                Cancel
              </button>
            </div>
          ) : null}
          {locked ? (
            <p className="q-form-note">
              {desktopShell
                ? "This PDF is locked. You can still fill the existing fields, and Save a copy keeps them editable. A new text box can only be saved as a picture."
                : "This PDF is locked. This browser can only save a picture of it. The Windows app can fill the existing fields and keep them editable. A new text box can only be saved as a picture."}
            </p>
          ) : fillable ? (
            <p className="q-form-note">
              This PDF has fillable fields. Use Forms to type on the page. Save a copy keeps the
              fields editable.
            </p>
          ) : null}
        </header>
      )}

      {doc ? (
        <div className="q-body">
          {presenting || filling ? null : (
            <Sidebar
              pdf={doc.pdf}
              numPages={numPages}
              page={page}
              selected={selected}
              fileInsertAt={imageInsertAt}
              onSelect={(index, event) => {
                goTo(index + 1);
                setSelected((current) => {
                  if (event.shiftKey) {
                    const start = Math.min(anchor.current, index);
                    const end = Math.max(anchor.current, index);
                    return Array.from({ length: end - start + 1 }, (_, offset) => start + offset);
                  }
                  if (event.metaKey || event.ctrlKey) {
                    return current.includes(index)
                      ? current.filter((value) => value !== index)
                      : [...current, index].sort((a, b) => a - b);
                  }
                  anchor.current = index;
                  return [index];
                });
                if (!event.shiftKey && !event.metaKey && !event.ctrlKey) anchor.current = index;
              }}
              onReorder={(moving, insertAt) => {
                const plan = pageMove(numPages, moving, insertAt);
                if (!plan) return;
                void edit((bytes) => movePages(bytes, plan.indices, plan.dest), plan.dest + 1, {
                  kind: "move",
                  indices: plan.indices,
                  dest: plan.dest,
                });
              }}
            />
          )}
          <Stage
            pdf={doc.pdf}
            page={page}
            mode={mode}
            zoom={zoom}
            scrollRequest={scrollRequest}
            scrollBlock={presenting ? "start" : "nearest"}
            ink={
              presenting
                ? {
                    active: inking,
                    pen: { color: pen.color, width: pen.width, alpha: pen.alpha },
                    strokes,
                    onCommit: addStroke,
                  }
                : null
            }
            fill={
              doc
                ? {
                    editing: filling,
                    placing,
                    focusId: focusNote,
                    values: fieldValues,
                    notes,
                    onValue: (id, value) => {
                      setFieldValues((current) => ({ ...current, [id]: value }));
                      setDirty(true);
                    },
                    onPlace: placeNote,
                    onNoteText: (id, text) => {
                      setNotes((current) =>
                        current.map((note) => (note.id === id ? { ...note, text } : note)),
                      );
                      setDirty(true);
                    },
                    onNoteMove: (id, x, y) => {
                      setNotes((current) =>
                        current.map((note) => (note.id === id ? { ...note, x, y } : note)),
                      );
                      setDirty(true);
                    },
                    onNoteResize: (id, width, height) => {
                      setNotes((current) =>
                        current.map((note) => (note.id === id ? { ...note, width, height } : note)),
                      );
                      setDirty(true);
                    },
                    onNoteRemove: (id) => {
                      setNotes((current) => current.filter((note) => note.id !== id));
                      setDirty(true);
                    },
                  }
                : null
            }
            crop={cropping ? { box: cropBox, onBox: setCropBox } : null}
            column={
              presenting || filling
                ? null
                : {
                    armed: columnSelect,
                    onSelect: (pageNumber, box) => {
                      void copyColumn(pageNumber, box);
                    },
                    onDisarm: () => setColumnSelect(false),
                  }
            }
            onPage={onSpyPage}
            onZoom={onZoom}
          />
        </div>
      ) : hosted ? (
        <main className="q-welcome">
          <p className="q-status">Opening…</p>
        </main>
      ) : (
        <main className="q-welcome">
          <div className="q-welcome-row">
            <img className="q-logo q-logo-hero" src={appUrl("/quill-logo.png")} alt="" />
            <button
              type="button"
              className="q-btn primary"
              onClick={() => openRef.current?.click()}
            >
              <FolderOpen {...icon} />
              Open a PDF
            </button>
          </div>
        </main>
      )}

      <input
        ref={openRef}
        type="file"
        accept="application/pdf,.pdf"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void readFile(file);
        }}
      />

      <InsertDialog
        open={insertOpen && showDialogs}
        numPages={numPages}
        defaultBefore={insertBefore}
        busy={busy}
        onClose={() => setInsertOpen(false)}
        onInsert={(bytes, indices, beforeIndex) => {
          void edit(
            (current) => insertPages(current, bytes, indices, beforeIndex),
            beforeIndex + 1,
            {
              kind: "insert",
              beforeIndex,
              count: indices.length,
            },
          ).then((ok) => {
            if (ok) {
              toast.success(
                `Inserted ${indices.length} ${indices.length === 1 ? "page" : "pages"}.`,
              );
              setInsertOpen(false);
            }
          });
        }}
      />

      <Dialog.Root
        open={leaving && showDialogs}
        onOpenChange={(next) => {
          if (next || !leavingRef.current) return;
          finishLeave("keep");
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="q-overlay" />
          <Dialog.Content className="q-dialog">
            <Dialog.Title asChild>
              <h2>Save a copy first?</h2>
            </Dialog.Title>
            <Dialog.Description>
              {doc
                ? `${doc.name} has changes that are not in a saved copy.`
                : "This PDF has changes that are not in a saved copy."}
            </Dialog.Description>
            <div className="q-dialog-actions">
              <button type="button" className="q-btn" onClick={() => finishLeave("keep")}>
                Keep editing
              </button>
              <button type="button" className="q-btn" onClick={() => finishLeave("discard")}>
                {leaveKind === "update" ? "Update without saving" : "Close without saving"}
              </button>
              <button type="button" className="q-btn primary" onClick={() => finishLeave("save")}>
                Save a copy
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root
        open={pending !== null && showDialogs}
        onOpenChange={(next) => !next && setPending(null)}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="q-overlay" />
          <Dialog.Content className="q-dialog">
            <Dialog.Title asChild>
              <h2>Discard unsaved changes?</h2>
            </Dialog.Title>
            <Dialog.Description>
              The PDF you have open has edits that are not in a saved copy.
            </Dialog.Description>
            <div className="q-dialog-actions">
              <button type="button" className="q-btn" onClick={() => setPending(null)}>
                Keep editing
              </button>
              <button
                type="button"
                className="q-btn"
                data-on="true"
                onClick={() => {
                  const next = pending;
                  setPending(null);
                  if (next) void loadBytes(next.name, next.bytes, next.sourcePath);
                }}
              >
                Discard
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root
        open={askDefaultApps && showDialogs}
        onOpenChange={(next) => !next && finishDefaultApps(false)}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="q-overlay" />
          <Dialog.Content className="q-dialog">
            <Dialog.Title asChild>
              <h2>Choose how PDFs open</h2>
            </Dialog.Title>
            <Dialog.Description>
              Quill is in the Open with list. It does not change your default PDF app. If you want
              PDFs to open in Quill, choose it in Windows default apps.
            </Dialog.Description>
            <div className="q-dialog-actions">
              <button type="button" className="q-btn" onClick={() => finishDefaultApps(false)}>
                Not now
              </button>
              <button
                type="button"
                className="q-btn primary"
                onClick={() => finishDefaultApps(true)}
              >
                Open default app settings
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root
        open={answerDrop !== null && showDialogs}
        onOpenChange={(next) => !next && setAnswerDrop(null)}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="q-overlay" />
          <Dialog.Content className="q-dialog">
            <Dialog.Title asChild>
              <h2>{confirmCopy ? confirmCopy.title : "Remove a page that has answers?"}</h2>
            </Dialog.Title>
            <Dialog.Description>{confirmCopy ? confirmCopy.body : ""}</Dialog.Description>
            <div className="q-dialog-actions">
              <button type="button" className="q-btn" onClick={() => setAnswerDrop(null)}>
                {confirmCopy ? confirmCopy.keep : "Keep the page"}
              </button>
              <button
                type="button"
                className="q-btn"
                data-on="true"
                onClick={() => {
                  const drop = answerDrop;
                  setAnswerDrop(null);
                  const pdf = pdfRef.current;
                  if (
                    !drop ||
                    !pdf ||
                    !confirmStillApplies(drop.epoch, dropEpoch.current, drop.indices, pdf.numPages)
                  )
                    return;
                  void edit((bytes) => removePages(bytes, drop.indices), drop.atPage, {
                    kind: "remove",
                    indices: drop.indices,
                  });
                }}
              >
                {confirmCopy ? confirmCopy.remove : "Remove the page"}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <LockedSaveDialog
        open={lockedPrompt && showDialogs}
        canKeepFields={desktopShell}
        onChoose={finishLockedChoice}
      />
      <LockedPagesDialog
        open={pageLock && showDialogs}
        canRelease={desktopShell}
        hasNotes={notes.some((note) => note.text.trim().length > 0)}
        busy={busy}
        onChoose={(choice) => {
          if (choice === "cancel") {
            setPageLock(false);
            return;
          }
          void releaseLocked(choice === "flatten");
        }}
      />
      <LicensesDialog open={licensesOpen && showDialogs} onClose={() => setLicensesOpen(false)} />
      <SettingsDialog open={settingsOpen && showDialogs} onClose={() => setSettingsOpen(false)} />
      {hosted ? null : <Toaster position="bottom-center" toastOptions={{ className: "q-toast" }} />}
    </div>
  );
}

function MarkerIcon({ color, highlighter }: { color: string; highlighter: boolean }) {
  if (highlighter) {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
        <g transform="rotate(-42 12 12)">
          <rect
            x="4.5"
            y="3"
            width="15"
            height="11"
            rx="1.2"
            fill={color}
            stroke="#1B2330"
            strokeWidth="1"
          />
          <rect x="4.5" y="11.2" width="15" height="2.2" fill="#1B2330" opacity="0.35" />
          <path d="M6 13.4h12l-1.4 5.2h-9.2z" fill={color} stroke="#1B2330" strokeWidth="1" />
        </g>
      </svg>
    );
  }
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <g transform="rotate(-42 12 12)">
        <rect x="8" y="2.2" width="8" height="12.4" rx="1.5" fill={color} />
        <rect x="8" y="11.4" width="8" height="2" fill="#1B2330" opacity="0.3" />
        <path d="M9.1 13.4h5.8L12 21z" fill={color} />
      </g>
    </svg>
  );
}

function EraserIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <g transform="rotate(-42 12 12)">
        <rect
          x="5"
          y="8"
          width="14"
          height="8"
          rx="1.2"
          fill="#F3C1BC"
          stroke="#1B2330"
          strokeWidth="1.2"
        />
        <path d="M5 12.2h14" stroke="#1B2330" strokeWidth="1" />
      </g>
    </svg>
  );
}

function pdfBlob(bytes: Uint8Array) {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return new Blob([copy], { type: "application/pdf" });
}

function shownError(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return fallback;
}

async function deliverBytes(bytes: Uint8Array, filename: string): Promise<boolean> {
  if (!desktopShell) {
    downloadBytes(bytes, filename);
    return true;
  }
  return (await savePdfWithDialog(bytes, filename)) != null;
}

function downloadBytes(bytes: Uint8Array, filename: string) {
  const url = URL.createObjectURL(pdfBlob(bytes));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename.toLowerCase().endsWith(".pdf") ? filename : `${filename}.pdf`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

type PrintSlot = { frame: HTMLIFrameElement | null; url: string | null };

function releasePrintSlot(slot: PrintSlot) {
  if (slot.frame) {
    slot.frame.onload = null;
    slot.frame.remove();
    slot.frame = null;
  }
  if (slot.url) {
    URL.revokeObjectURL(slot.url);
    slot.url = null;
  }
}

function printPdfInto(slot: PrintSlot, bytes: Uint8Array) {
  releasePrintSlot(slot);
  const url = URL.createObjectURL(pdfBlob(bytes));
  slot.url = url;
  const frame = document.createElement("iframe");
  frame.className = "q-print-frame";
  frame.title = "Print";
  frame.src = url;
  slot.frame = frame;
  document.body.appendChild(frame);
  frame.onload = () => {
    const win = frame.contentWindow;
    if (!win) {
      const popup = window.open(url, "_blank", "noopener");
      frame.remove();
      if (slot.frame === frame) slot.frame = null;
      // Leave the blob URL until the popup closes, the next print, or the document closes.
      popup?.addEventListener(
        "pagehide",
        () => {
          if (slot.url === url) {
            URL.revokeObjectURL(url);
            slot.url = null;
          }
        },
        { once: true },
      );
      return;
    }
    win.addEventListener(
      "afterprint",
      () => {
        frame.remove();
        if (slot.frame === frame) slot.frame = null;
        if (slot.url === url) {
          URL.revokeObjectURL(url);
          slot.url = null;
        }
      },
      { once: true },
    );
    win.focus();
    win.print();
  };
}
