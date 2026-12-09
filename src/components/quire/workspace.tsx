import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { Toaster, toast } from "sonner";
import * as Dialog from "@radix-ui/react-dialog";
import { ImagePageDialog } from "@/components/quire/image-page-dialog";
import { LicensesDialog } from "@/components/quire/licenses-dialog";
import { Reader, type ReaderHandle } from "@/components/quire/reader";
import { SettingsDialog } from "@/components/quire/settings-dialog";
import { TabBar } from "@/components/quire/tab-bar";
import { appUrl } from "@/lib/app-url";
import {
  checkAndInstallUpdate,
  claimImageDrop,
  composeImagePdf,
  desktopShell,
  destroyWindow,
  discardImageDrop,
  dismissDefaultAppsPrompt,
  listenForFileDropHover,
  listenForImageDrops,
  listenForOpenedPdfs,
  noteOpenPdf,
  openDefaultApps,
  shouldPromptForDefaultApps,
  type ImageDropNotice,
} from "@/lib/desktop";
import {
  choiceForDrop,
  dropClientPoint,
  measureImageDrop,
  type ImagePageChoice,
  untitledPdfName,
} from "@/lib/image-drop";
import { readImagePageChoice, writeImagePageChoice } from "@/lib/image-page-pref";
import { LOCKED_PAGES } from "@/lib/save-plan";
import { invokeMessage } from "@/lib/invoke-message";
import { MAX_PDF_BYTES, PDF_TOO_LARGE, readCappedPdfFile } from "@/lib/pdf-limit";
import {
  type EditorSnapshot,
  type TabSession,
  activateTab,
  closeNeedsConfirm,
  cycleTab,
  dialogAfterTabs,
  drainHeldOpens,
  emptySession,
  holdIncomingOpen,
  markDirty,
  openFile,
  openPaths,
  patchEditor,
  removeTab,
  renameTab,
  tabShortcut,
} from "@/lib/tabs";

type LaunchFile = {
  name: string;
  bytes: Uint8Array;
  sourcePath: string | null;
  unsaved?: boolean;
};

const icon = { size: 18, strokeWidth: 1.75 } as const;

export function Workspace() {
  const [session, setSession] = useState<TabSession>(emptySession);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const launches = useRef(new Map<string, LaunchFile>());
  const handles = useRef(new Map<string, ReaderHandle>());
  const openRef = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const allowClose = useRef(false);
  const closingWindow = useRef(false);
  const pendingClose = useRef<string | null>(null);
  const activeWaiters = useRef(new Set<(id: string | null) => void>());
  const [chrome, setChrome] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const dialogRef = useRef(false);
  dialogRef.current = dialogOpen;
  const [dragging, setDragging] = useState(false);
  const [askDefaultApps, setAskDefaultApps] = useState(false);
  const [licensesOpen, setLicensesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [imagePrompt, setImagePrompt] = useState<{ inserting: boolean } | null>(null);
  const [imageInsertAt, setImageInsertAt] = useState<number | null>(null);
  const imageQueue = useRef<ImageDropNotice[]>([]);
  const imageBusy = useRef(false);
  const askImageRef = useRef<((choice: ImagePageChoice | null, remember: boolean) => void) | null>(
    null,
  );
  const workspaceModal = useRef(false);
  workspaceModal.current =
    askDefaultApps || licensesOpen || settingsOpen || imagePrompt != null;
  const [updating, setUpdating] = useState(false);
  const heldOpens = useRef<LaunchFile[]>([]);
  const protectChain = useRef(Promise.resolve());

  const protect = useCallback((paths: readonly (string | null)[]) => {
    const note = ++generation.current;
    const task = protectChain.current.then(() => noteOpenPdf(paths, note));
    protectChain.current = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }, []);

  const commitOpen = useCallback(
    (name: string, bytes: Uint8Array, sourcePath: string | null, unsaved = false) => {
      const id = crypto.randomUUID();
      setSession((current) => {
        const result = openFile(current, { name, sourcePath, unsaved }, id);
        if (result.action === "open") {
          launches.current.set(result.tabId, { name, bytes, sourcePath, unsaved });
        }
        return result.session;
      });
    },
    [],
  );

  const flushHeld = useCallback(() => {
    const active = handles.current.get(sessionRef.current.activeId ?? "");
    const blocked = holdIncomingOpen({
      busy: Boolean(active?.isBusy()) || imageBusy.current,
      dialog: dialogRef.current || workspaceModal.current,
      closing: closingWindow.current,
    });
    const drained = drainHeldOpens(sessionRef.current, heldOpens.current, blocked, () =>
      crypto.randomUUID(),
    );
    heldOpens.current = drained.held;
    if (drained.opened) launches.current.set(drained.opened.tabId, drained.opened.file);
    if (drained.session !== sessionRef.current) {
      sessionRef.current = drained.session;
      setSession(drained.session);
    }
  }, []);
  const flushHeldRef = useRef(flushHeld);
  flushHeldRef.current = flushHeld;

  const ingest = useCallback(
    (name: string, bytes: Uint8Array, sourcePath: string | null, unsaved = false) => {
      const active = handles.current.get(sessionRef.current.activeId ?? "");
      if (
        holdIncomingOpen({
          busy: Boolean(active?.isBusy()) || imageBusy.current,
          dialog: dialogRef.current || workspaceModal.current,
          closing: closingWindow.current,
        })
      ) {
        heldOpens.current.push({ name, bytes, sourcePath, unsaved });
        toast("Quill will open that PDF when this one finishes.");
        return;
      }
      commitOpen(name, bytes, sourcePath, unsaved);
    },
    [commitOpen],
  );

  const ingestFile = useCallback(
    async (file: File) => {
      if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
        toast.error("Choose a PDF.");
        return;
      }
      try {
        const bytes = await readCappedPdfFile(file);
        ingest(file.name, bytes, null);
      } catch (error) {
        toast.error(invokeMessage(error, "Quill couldn't open that PDF."));
      }
    },
    [ingest],
  );

  const askImagePage = useCallback((inserting: boolean) => {
    const remembered = choiceForDrop(readImagePageChoice(), inserting);
    if (remembered) return Promise.resolve({ choice: remembered, remember: false });
    return new Promise<{ choice: ImagePageChoice | null; remember: boolean }>((resolve) => {
      askImageRef.current = (choice, remember) => resolve({ choice, remember });
      setImagePrompt({ inserting });
    });
  }, []);

  const openMadePdf = useCallback(
    (bytes: Uint8Array) => {
      const name = untitledPdfName(sessionRef.current.tabs.map((tab) => tab.name));
      const active = handles.current.get(sessionRef.current.activeId ?? "");
      if (
        holdIncomingOpen({
          busy: Boolean(active?.isBusy()),
          dialog: dialogRef.current,
          closing: closingWindow.current,
        })
      ) {
        heldOpens.current.push({ name, bytes, sourcePath: null, unsaved: true });
        toast("Quill will open that PDF when this one finishes.");
        return;
      }
      commitOpen(name, bytes, null, true);
    },
    [commitOpen],
  );

  const runImageDrop = useCallback(
    async (notice: ImageDropNotice) => {
      let claimed;
      try {
        claimed = await claimImageDrop(notice.id);
      } catch (error) {
        toast.error(invokeMessage(error, "Quill couldn't read those images."));
        await discardImageDrop(notice.id);
        return;
      }
      if (claimed.count < 1) {
        toast.error(claimed.message || "Quill couldn't read those images.");
        await discardImageDrop(notice.id);
        return;
      }
      if (claimed.skipped > 0) {
        const count = claimed.skipped;
        toast(
          claimed.message ||
            `Quill skipped ${count} ${count === 1 ? "image" : "images"} it couldn't read.`,
        );
      }
      const point = dropClientPoint(
        { x: notice.x, y: notice.y },
        window.devicePixelRatio || 1,
      );
      const target = point ? measureImageDrop(point, document) : { kind: "create" as const };
      const tabId = sessionRef.current.activeId;
      const handle = tabId ? handles.current.get(tabId) : undefined;
      const inserting = target.kind === "insert" && Boolean(handle?.hasDocument());
      if (inserting && handle?.isLocked()) {
        toast.error(LOCKED_PAGES);
        await discardImageDrop(notice.id);
        return;
      }
      const asked = await askImagePage(inserting);
      if (!asked.choice) {
        await discardImageDrop(notice.id);
        return;
      }
      if (asked.remember) writeImagePageChoice(asked.choice);
      let pageWidth: number | undefined;
      let pageHeight: number | undefined;
      if (asked.choice === "match") {
        const current = tabId ? handles.current.get(tabId) : undefined;
        const box =
          current && target.kind === "insert" ? await current.pageBox(target.index) : null;
        if (!box) {
          toast.error("Quill couldn't read the page size.");
          await discardImageDrop(notice.id);
          return;
        }
        pageWidth = box.width;
        pageHeight = box.height;
      }
      let bytes: Uint8Array;
      try {
        bytes = await composeImagePdf({
          id: notice.id,
          mode: asked.choice,
          pageWidth,
          pageHeight,
        });
      } catch (error) {
        toast.error(invokeMessage(error, "Quill couldn't make a PDF from those images."));
        return;
      }
      if (inserting && target.kind === "insert") {
        const current = tabId ? handles.current.get(tabId) : undefined;
        if (!current?.hasDocument()) {
          openMadePdf(bytes);
          return;
        }
        const ok = await current.insertPdfPages(bytes, target.index, claimed.count);
        if (ok) {
          toast.success(`Inserted ${claimed.count} ${claimed.count === 1 ? "page" : "pages"}.`);
        }
        return;
      }
      openMadePdf(bytes);
    },
    [askImagePage, openMadePdf],
  );

  const flushImages = useCallback(() => {
    if (imageBusy.current) return;
    const active = handles.current.get(sessionRef.current.activeId ?? "");
    if (
      holdIncomingOpen({
        busy: Boolean(active?.isBusy()),
        dialog: dialogRef.current || workspaceModal.current,
        closing: closingWindow.current,
      })
    ) {
      return;
    }
    const next = imageQueue.current.shift();
    if (!next) return;
    imageBusy.current = true;
    void runImageDrop(next).finally(() => {
      imageBusy.current = false;
      flushImagesRef.current();
      flushHeldRef.current();
    });
  }, [runImageDrop]);
  const flushImagesRef = useRef(flushImages);
  flushImagesRef.current = flushImages;

  const closeTab = useCallback((id: string) => {
    const activeHandle = handles.current.get(sessionRef.current.activeId ?? "");
    const target = handles.current.get(id);
    if (activeHandle?.isBusy() || target?.isBusy()) return;
    const dirty = target?.isDirty() || closeNeedsConfirm(sessionRef.current, id);
    if (dirty && sessionRef.current.activeId !== id) {
      pendingClose.current = id;
      setSession((current) => activateTab(current, id));
      return;
    }
    void target?.confirmLeave("document");
  }, []);

  const closeTabRef = useRef(closeTab);
  closeTabRef.current = closeTab;

  useEffect(() => {
    const id = pendingClose.current;
    if (id) {
      pendingClose.current = null;
      if (session.activeId === id) void handles.current.get(id)?.confirmLeave("document");
    }
    for (const waiter of [...activeWaiters.current]) waiter(session.activeId);
  }, [session.activeId]);

  const tabCount = session.tabs.length;
  const prevTabCount = useRef(tabCount);
  useEffect(() => {
    const removed = tabCount < prevTabCount.current;
    prevTabCount.current = tabCount;
    if (tabCount === 0) {
      document.title = "Quill";
      setChrome(true);
      const dialog = dialogAfterTabs(tabCount, dialogRef.current);
      if (dialog !== dialogRef.current) {
        dialogRef.current = dialog;
        setDialogOpen(dialog);
      }
    }
    if (removed) {
      flushHeld();
      flushImagesRef.current();
    }
  }, [tabCount, flushHeld]);

  const prevDialog = useRef(dialogOpen);
  useEffect(() => {
    const wasOpen = prevDialog.current;
    prevDialog.current = dialogOpen;
    if (wasOpen && !dialogOpen) {
      flushHeld();
      flushImagesRef.current();
    }
  }, [dialogOpen, flushHeld]);

  const pathKey = openPaths(session).join("\n");
  useEffect(() => {
    void protect(openPaths(sessionRef.current)).catch((error) => {
      toast.error(
        invokeMessage(error, "Quill couldn't protect the original PDF from being overwritten."),
      );
    });
  }, [pathKey, protect]);

  useEffect(() => {
    if (shouldPromptForDefaultApps()) setAskDefaultApps(true);
  }, []);

  useEffect(() => {
    if (imagePrompt || settingsOpen || licensesOpen || askDefaultApps) return;
    flushImagesRef.current();
    flushHeld();
  }, [imagePrompt, settingsOpen, licensesOpen, askDefaultApps, flushHeld]);

  useEffect(() => {
    if (!desktopShell) return;
    let stop = () => {};
    let cancelled = false;
    void listenForOpenedPdfs(
      (name, bytes, path) => {
        if (bytes.byteLength > MAX_PDF_BYTES) {
          toast.error(PDF_TOO_LARGE);
          return;
        }
        ingest(name, bytes, path);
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
  }, [ingest]);

  useEffect(() => {
    if (!desktopShell) return;
    let stop = () => {};
    let cancelled = false;
    void listenForFileDropHover((hovering, point) => {
      setDragging(hovering);
      if (!hovering || !point) {
        setImageInsertAt(null);
        return;
      }
      const target = measureImageDrop(point, document);
      setImageInsertAt(target.kind === "insert" ? target.index : null);
    })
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
  }, []);

  useEffect(() => {
    if (!desktopShell) return;
    let stop = () => {};
    let cancelled = false;
    void listenForImageDrops((drop) => {
      imageQueue.current.push(drop);
      flushImagesRef.current();
    })
      .then((unlisten) => {
        if (cancelled) unlisten();
        else stop = unlisten;
      })
      .catch((error) => {
        toast.error(invokeMessage(error, "Quill couldn't read those images."));
      });
    return () => {
      cancelled = true;
      stop();
    };
  }, []);

  useEffect(() => {
    const onBefore = (event: BeforeUnloadEvent) => {
      if (!sessionRef.current.tabs.some((tab) => handles.current.get(tab.id)?.isDirty())) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBefore);
    return () => window.removeEventListener("beforeunload", onBefore);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = tabShortcut({
        key: event.key,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
      });
      if (!command || dialogRef.current || workspaceModal.current) return;
      const active = handles.current.get(sessionRef.current.activeId ?? "");
      if (active?.isBusy()) return;
      if (command === "close" && !sessionRef.current.activeId) return;
      if (command !== "close" && sessionRef.current.tabs.length < 2) return;
      event.preventDefault();
      event.stopPropagation();
      if (command === "next") setSession((current) => cycleTab(current, 1));
      else if (command === "previous") setSession((current) => cycleTab(current, -1));
      else if (sessionRef.current.activeId) closeTabRef.current(sessionRef.current.activeId);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    if (!desktopShell) return;
    let stop = () => {};
    let cancelled = false;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested((event) => {
          if (allowClose.current) return;
          const tabs = sessionRef.current.tabs;
          const busy = tabs.some((tab) => handles.current.get(tab.id)?.isBusy());
          const dirty = tabs.some((tab) => handles.current.get(tab.id)?.isDirty());
          if (!busy && !dirty && !closingWindow.current) return;
          event.preventDefault();
          if (busy || closingWindow.current || dialogRef.current) return;
          closingWindow.current = true;
          void (async () => {
            try {
              const activeId = sessionRef.current.activeId;
              const dirtyTabs = [
                ...tabs.filter(
                  (tab) => tab.id === activeId && handles.current.get(tab.id)?.isDirty(),
                ),
                ...tabs.filter(
                  (tab) => tab.id !== activeId && handles.current.get(tab.id)?.isDirty(),
                ),
              ];
              for (const tab of dirtyTabs) {
                setSession((current) => activateTab(current, tab.id));
                if (sessionRef.current.activeId !== tab.id) {
                  await new Promise<void>((resolve) => {
                    const waiter = (activeId: string | null) => {
                      if (activeId !== tab.id) return;
                      activeWaiters.current.delete(waiter);
                      resolve();
                    };
                    activeWaiters.current.add(waiter);
                  });
                }
                const result = await handles.current.get(tab.id)?.confirmLeave("window");
                if (result !== "discarded" && result !== "saved") return;
              }
              allowClose.current = true;
              try {
                await destroyWindow();
              } catch (error) {
                allowClose.current = false;
                toast.error(error instanceof Error ? error.message : "Couldn't close Quill.");
              }
            } finally {
              closingWindow.current = false;
              flushHeldRef.current();
            }
          })();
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
  }, []);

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

  const showTabs = chrome && session.tabs.length > 0;

  return (
    <div
      className="quire-app"
      data-chrome={showTabs || undefined}
      data-drag={dragging || undefined}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        for (const file of event.dataTransfer.files) void ingestFile(file);
      }}
    >
      {showTabs ? (
        <TabBar
          tabs={session.tabs}
          activeId={session.activeId}
          onActivate={(id) => {
            const current = handles.current.get(sessionRef.current.activeId ?? "");
            if (current?.isBusy()) return;
            setSession((currentSession) => activateTab(currentSession, id));
          }}
          onClose={closeTab}
        />
      ) : null}
      <div className="quire-stage">
        {session.tabs.length === 0 ? (
          <div className="quire">
            <header className="q-bar">
              <div className="q-brand">
                <img className="q-logo" src={appUrl("/quill-logo.png")} alt="Quill" />
              </div>
              <div className="q-actions">
                <button type="button" className="q-btn" onClick={() => openRef.current?.click()}>
                  <FolderOpen {...icon} />
                  Open
                </button>
                {desktopShell ? (
                  <button
                    type="button"
                    className="q-btn"
                    disabled={updating}
                    onClick={() => void runUpdate()}
                  >
                    {updating ? "Checking…" : "Update"}
                  </button>
                ) : null}
                <button type="button" className="q-btn" onClick={() => setLicensesOpen(true)}>
                  Licenses
                </button>
                <button type="button" className="q-btn" onClick={() => setSettingsOpen(true)}>
                  Settings
                </button>
              </div>
            </header>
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
          </div>
        ) : (
          session.tabs.map((tab) => (
            <TabPane
              key={tab.id}
              id={tab.id}
              active={tab.id === session.activeId}
              launch={launches.current.get(tab.id) ?? null}
              onOpenFile={ingest}
              onDragEnd={() => setDragging(false)}
              imageInsertAt={tab.id === session.activeId ? imageInsertAt : null}
              onBusy={(isBusy) => {
                if (sessionRef.current.activeId === tab.id && !isBusy) {
                  flushHeld();
                  flushImagesRef.current();
                }
              }}
              onDirty={(dirty) => setSession((current) => markDirty(current, tab.id, dirty))}
              onIdentity={async (name, sourcePath) => {
                const paths = openPaths(renameTab(sessionRef.current, tab.id, name, sourcePath));
                setSession((current) => {
                  const next = renameTab(current, tab.id, name, sourcePath);
                  sessionRef.current = next;
                  return next;
                });
                await protect(paths);
              }}
              onEditor={(editor) => setSession((current) => patchEditor(current, tab.id, editor))}
              onClosed={() => {
                launches.current.delete(tab.id);
                setSession((current) => removeTab(current, tab.id));
              }}
              onLoadFailed={() => {
                launches.current.delete(tab.id);
                setSession((current) => removeTab(current, tab.id));
              }}
              onChrome={(visible) => {
                if (sessionRef.current.activeId === tab.id) setChrome(visible);
              }}
              onDialog={(open) => {
                if (sessionRef.current.activeId === tab.id) setDialogOpen(open);
              }}
              onHandle={(handle) => {
                if (handle) handles.current.set(tab.id, handle);
                else handles.current.delete(tab.id);
              }}
            />
          ))
        )}
      </div>
      <input
        ref={openRef}
        type="file"
        accept="application/pdf,.pdf"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void ingestFile(file);
        }}
      />
      <Dialog.Root open={askDefaultApps} onOpenChange={(next) => !next && finishDefaultApps(false)}>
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
      <LicensesDialog open={licensesOpen} onClose={() => setLicensesOpen(false)} />
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <ImagePageDialog
        open={imagePrompt != null}
        inserting={imagePrompt?.inserting === true}
        onCancel={() => {
          const resolve = askImageRef.current;
          askImageRef.current = null;
          setImagePrompt(null);
          resolve?.(null, false);
        }}
        onConfirm={(choice, remember) => {
          const resolve = askImageRef.current;
          askImageRef.current = null;
          setImagePrompt(null);
          resolve?.(choice, remember);
        }}
      />
      <Toaster position="bottom-center" toastOptions={{ className: "q-toast" }} />
    </div>
  );
}

function TabPane({
  id,
  active,
  launch,
  onOpenFile,
  imageInsertAt,
  onDragEnd,
  onBusy,
  onDirty,
  onIdentity,
  onEditor,
  onClosed,
  onLoadFailed,
  onChrome,
  onDialog,
  onHandle,
}: {
  id: string;
  active: boolean;
  launch: LaunchFile | null;
  imageInsertAt: number | null;
  onOpenFile: (name: string, bytes: Uint8Array, sourcePath: string | null) => void;
  onDragEnd: () => void;
  onBusy: (busy: boolean) => void;
  onDirty: (dirty: boolean) => void;
  onIdentity: (name: string, sourcePath: string | null) => void | Promise<void>;
  onEditor: (editor: EditorSnapshot) => void;
  onClosed: () => void;
  onLoadFailed: () => void;
  onChrome: (visible: boolean) => void;
  onDialog: (open: boolean) => void;
  onHandle: (handle: ReaderHandle | null) => void;
}) {
  const file = useRef(launch);
  if (!file.current && launch) file.current = launch;
  const onHandleRef = useRef(onHandle);
  onHandleRef.current = onHandle;
  const handleRef = useCallback((handle: ReaderHandle | null) => {
    onHandleRef.current(handle);
  }, []);
  if (!file.current) return null;
  return (
    <div className="quire-pane" hidden={!active} data-tab={id}>
      <Reader
        ref={handleRef}
        hosted
        active={active}
        launch={file.current}
        imageInsertAt={imageInsertAt}
        onOpenFile={onOpenFile}
        onDragEnd={onDragEnd}
        onBusy={onBusy}
        onDirty={onDirty}
        onIdentity={onIdentity}
        onEditor={onEditor}
        onClosed={onClosed}
        onLoadFailed={onLoadFailed}
        onChrome={onChrome}
        onDialog={onDialog}
      />
    </div>
  );
}
