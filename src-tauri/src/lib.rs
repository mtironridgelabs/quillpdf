mod image_pdf;
mod pdfium_fill;
mod pdfium_text;

use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

/// 256 MB. A client packet fits. A file this large is not a form Quill should hold in memory.
const MAX_PDF_BYTES: usize = 256 * 1024 * 1024;
const NETWORK_SAVE: &str =
    "Quill will not save onto a network path. Choose a folder on this computer.";
const OPEN_ORIGINAL: &str =
    "Quill won't overwrite the PDF you have open. Choose a different name for the copy.";

/// PDFs the shell was asked to open, in order, and the originals the page has open.
/// Image drops stay here until the page asks for a PDF. The page never sends the paths.
struct LaunchQueue {
    pending: Mutex<Vec<PathBuf>>,
    open: Mutex<OpenDocument>,
    images: Mutex<ImageDrops>,
}

const MAX_IMAGE_BATCHES: usize = 8;

struct ImageDrops {
    next_id: u64,
    batches: Vec<ImageBatch>,
}

struct ImageBatch {
    id: u64,
    state: ImageBatchState,
}

enum ImageBatchState {
    /// Paths the shell accepted. The bytes are read in `claim_image_drop`.
    Paths(Vec<QueuedImage>),
    /// Bytes that already passed the type check.
    Ready(Vec<image_pdf::ImageFile>),
}

#[derive(Clone)]
struct QueuedImage {
    path: PathBuf,
    kind: image_pdf::ImageKind,
    name: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageDropNotice {
    id: u64,
    x: f64,
    y: f64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageClaim {
    count: usize,
    skipped: usize,
    message: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComposeImages {
    id: u64,
    mode: String,
    page_width: Option<f64>,
    page_height: Option<f64>,
}

/// Open originals. A generation so a late note cannot overwrite a newer one.
/// `paths` is what a save refuses to overwrite. `live` is what the page still has open.
/// `saves` counts save dialogs that have already snapshotted `paths`.
struct OpenDocument {
    generation: u64,
    paths: Vec<PathBuf>,
    live: Vec<PathBuf>,
    saves: u32,
}

#[derive(serde::Serialize)]
struct OpenedPdf {
    name: String,
    /// Canonical path. The page sends it back when this file is the one on screen.
    path: String,
}

fn pdf_from_arg(arg: &str) -> Option<PathBuf> {
    let trimmed = arg.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return None;
    }
    let path = PathBuf::from(trimmed);
    let ext = path.extension().and_then(|value| value.to_str())?;
    if !ext.eq_ignore_ascii_case("pdf") {
        return None;
    }
    let canonical = path.canonicalize().ok()?;
    if !canonical.is_file() {
        return None;
    }
    Some(canonical)
}

fn focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Queue every readable PDF in `args`. A path already waiting is not added again.
/// Returns whether `args` contained at least one readable PDF.
fn enqueue_pdf_args(pending: &mut Vec<PathBuf>, args: &[String]) -> bool {
    let mut saw_pdf = false;
    for path in args.iter().filter_map(|arg| pdf_from_arg(arg)) {
        saw_pdf = true;
        if pending.iter().any(|existing| existing == &path) {
            continue;
        }
        pending.push(path);
    }
    saw_pdf
}

fn register_pdf_args(app: &AppHandle, args: &[String]) {
    let mut saw_pdf = false;
    if let Some(queue) = app.try_state::<LaunchQueue>() {
        if let Ok(mut pending) = queue.pending.lock() {
            saw_pdf = enqueue_pdf_args(&mut pending, args);
        }
    }
    if saw_pdf {
        let _ = app.emit("quill-open-pdf", ());
    }
    focus_main(app);
}

/// PDFs from an OS drop. An empty drop is ignored. Anything `pdf_from_arg`
/// rejects, including a non-PDF in a mixed drop, is left out.
fn dropped_pdf_paths(paths: &[PathBuf]) -> Vec<PathBuf> {
    if paths.is_empty() {
        return Vec::new();
    }
    let mut accepted = Vec::new();
    for path in paths {
        let Some(pdf) = pdf_from_arg(&path.to_string_lossy()) else {
            continue;
        };
        if !accepted.iter().any(|existing| existing == &pdf) {
            accepted.push(pdf);
        }
    }
    accepted
}

/// Queue files the operating system dropped on the window. PDFs open as before.
/// JPG and PNG stay in the shell until the page asks for a page size. The page
/// never chooses these paths.
fn open_dropped_files(app: &AppHandle, paths: &[PathBuf], x: f64, y: f64) {
    open_dropped_pdfs(app, paths);
    queue_dropped_images(app, paths, x, y);
}

/// Queue PDFs the operating system dropped on the window. The page never
/// chooses these paths. Reading still happens in `take_opened_pdf`.
fn open_dropped_pdfs(app: &AppHandle, paths: &[PathBuf]) {
    let accepted = dropped_pdf_paths(paths);
    if accepted.is_empty() {
        return;
    }
    let args: Vec<String> = accepted
        .iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    let mut saw_pdf = false;
    if let Some(queue) = app.try_state::<LaunchQueue>() {
        if let Ok(mut pending) = queue.pending.lock() {
            saw_pdf = enqueue_pdf_args(&mut pending, &args);
        }
    }
    if saw_pdf {
        let _ = app.emit("quill-open-pdf", ());
    }
    focus_main(app);
}

fn queue_dropped_images(app: &AppHandle, paths: &[PathBuf], x: f64, y: f64) {
    let accepted = image_pdf::accepted_image_paths(paths);
    if accepted.is_empty() {
        return;
    }
    let queued: Vec<QueuedImage> = accepted
        .into_iter()
        .filter_map(|path| {
            let kind = image_pdf::image_kind(&path)?;
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or(if kind == image_pdf::ImageKind::Png {
                    "image.png"
                } else {
                    "image.jpg"
                })
                .to_string();
            Some(QueuedImage { path, kind, name })
        })
        .collect();
    if queued.is_empty() {
        return;
    }
    let Some(queue) = app.try_state::<LaunchQueue>() else {
        return;
    };
    let id = {
        let Ok(mut images) = queue.images.lock() else {
            return;
        };
        if images.batches.len() >= MAX_IMAGE_BATCHES {
            images.batches.remove(0);
        }
        let id = images.next_id;
        images.next_id = images.next_id.saturating_add(1);
        images.batches.push(ImageBatch {
            id,
            state: ImageBatchState::Paths(queued),
        });
        id
    };
    let _ = app.emit("quill-image-drop", ImageDropNotice { id, x, y });
    focus_main(app);
}

/// Read the dropped images in this command. A file that is not really a JPG or
/// PNG is skipped. The page then asks for a page size and calls `compose_image_pdf`.
#[tauri::command(async)]
fn claim_image_drop(queue: State<LaunchQueue>, id: u64) -> Result<ImageClaim, String> {
    let queued = {
        let mut images = queue
            .images
            .lock()
            .map_err(|_| "Quill couldn't read those images.".to_string())?;
        let batch = images
            .batches
            .iter_mut()
            .find(|batch| batch.id == id)
            .ok_or_else(|| "That image drop is no longer available.".to_string())?;
        match &batch.state {
            ImageBatchState::Ready(files) => {
                return Ok(ImageClaim {
                    count: files.len(),
                    skipped: 0,
                    message: String::new(),
                });
            }
            ImageBatchState::Paths(paths) => paths.clone(),
        }
    };
    let mut ready = Vec::new();
    let mut skipped = 0usize;
    let mut message = String::new();
    for image in queued {
        match load_queued_image(&image) {
            Ok(file) => ready.push(file),
            Err(err) => {
                skipped += 1;
                if message.is_empty() {
                    message = err;
                }
            }
        }
    }
    let count = ready.len();
    {
        let mut images = queue
            .images
            .lock()
            .map_err(|_| "Quill couldn't read those images.".to_string())?;
        if let Some(batch) = images.batches.iter_mut().find(|batch| batch.id == id) {
            batch.state = ImageBatchState::Ready(ready);
        }
    }
    Ok(ImageClaim {
        count,
        skipped,
        message,
    })
}

fn load_queued_image(image: &QueuedImage) -> Result<image_pdf::ImageFile, String> {
    let bytes = image_pdf::read_image_file(&image.path)?;
    image_pdf::inspect_image(image.kind, &bytes)
        .map_err(|_| format!("Quill couldn't read {}.", image.name))?;
    if image.kind == image_pdf::ImageKind::Png {
        // A PNG has to decode. The pixels are built again when the PDF is made.
        image_pdf::decode_png(&bytes)
            .map_err(|_| format!("Quill couldn't read {}.", image.name))?;
    }
    Ok(image_pdf::ImageFile {
        name: image.name.clone(),
        kind: image.kind,
        bytes,
    })
}

/// Build one PDF page per claimed image. The batch is dropped either way.
#[tauri::command(async)]
fn compose_image_pdf(
    app: AppHandle,
    queue: State<LaunchQueue>,
    request: ComposeImages,
) -> Result<tauri::ipc::Response, String> {
    let files = take_ready_images(&queue, request.id)?;
    let mode = image_pdf::page_size_mode(&request.mode, request.page_width, request.page_height)?;
    let library = pdfium_library(&app)?;
    let pdf = image_pdf::images_to_pdf(&library, &files, &mode)?;
    if pdf.len() > MAX_PDF_BYTES {
        return Err(image_pdf::image_too_big_message());
    }
    Ok(tauri::ipc::Response::new(pdf))
}

fn take_ready_images(
    queue: &State<LaunchQueue>,
    id: u64,
) -> Result<Vec<image_pdf::ImageFile>, String> {
    let mut images = queue
        .images
        .lock()
        .map_err(|_| "Quill couldn't read those images.".to_string())?;
    let index = images
        .batches
        .iter()
        .position(|batch| batch.id == id)
        .ok_or_else(|| "That image drop is no longer available.".to_string())?;
    let batch = images.batches.remove(index);
    match batch.state {
        ImageBatchState::Ready(files) if !files.is_empty() => Ok(files),
        ImageBatchState::Paths(_) => Err("Quill hasn't read those images yet.".into()),
        _ => Err("Quill couldn't read those images.".into()),
    }
}

#[tauri::command]
fn discard_image_drop(queue: State<LaunchQueue>, id: u64) -> Result<(), String> {
    let mut images = queue
        .images
        .lock()
        .map_err(|_| "Quill couldn't read those images.".to_string())?;
    images.batches.retain(|batch| batch.id != id);
    Ok(())
}

/// Take the next PDF from Explorer and read it in this command.
/// The size check and the read are not split across two invokes.
/// `null` means the queue is empty. A file is a prefixed `{ name, path }` plus the bytes.
/// A failed read consumes only this path. The page takes the next file on its own.
#[tauri::command]
fn take_opened_pdf(queue: State<LaunchQueue>) -> Result<tauri::ipc::InvokeResponseBody, String> {
    let path = {
        let mut pending = queue
            .pending
            .lock()
            .map_err(|_| "Quill couldn't read the open-file queue.".to_string())?;
        if pending.is_empty() {
            None
        } else {
            Some(pending.remove(0))
        }
    };
    let Some(path) = path else {
        return Ok(tauri::ipc::InvokeResponseBody::Json("null".into()));
    };
    let bytes = read_capped_pdf(&path)?;
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("document.pdf")
        .to_string();
    let opened = OpenedPdf {
        name,
        path: path.to_string_lossy().into_owned(),
    };
    let meta =
        serde_json::to_vec(&opened).map_err(|_| "Quill couldn't read this PDF.".to_string())?;
    let packed = pack_prefixed(&meta, &bytes)?;
    Ok(tauri::ipc::InvokeResponseBody::Raw(packed))
}

/// The page reports every original it has open. A later note wins, so a close
/// that races with an open cannot leave a closed file marked current.
/// Paths dropped while a save dialog is up stay protected until that save
/// finishes, then only the files still open remain protected.
#[tauri::command]
fn note_open_pdf(
    queue: State<LaunchQueue>,
    paths: Vec<String>,
    generation: u64,
) -> Result<(), String> {
    let open = queue
        .open
        .lock()
        .map_err(|_| "Quill couldn't remember the open PDF.".to_string())?;
    if generation < open.generation {
        return Ok(());
    }
    drop(open);
    let mut resolved = Vec::new();
    let mut failed: Option<String> = None;
    for path in &paths {
        match remembered_open_file(Some(path)) {
            Ok(Some(canonical)) => {
                if !resolved.iter().any(|existing| existing == &canonical) {
                    resolved.push(canonical);
                }
            }
            Ok(None) => {}
            Err(err) => {
                if failed.is_none() {
                    failed = Some(err);
                }
            }
        }
    }
    let mut open = queue
        .open
        .lock()
        .map_err(|_| "Quill couldn't remember the open PDF.".to_string())?;
    let requested = paths.iter().any(|path| !path.trim().is_empty());
    if failed.is_some() && resolved.is_empty() && requested {
        // Nothing we were asked to protect could be checked. Drop the previous
        // set, even during a save: those files are no longer the ones on screen.
        remember_open(&mut open, generation, None, true);
    } else {
        remember_open(&mut open, generation, Some(resolved), false);
    }
    match failed {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

/// The page sends the bytes and a suggested name. It does not choose the write path.
/// The save dialog runs here. Bytes land in a temp file in that folder, then replace
/// the destination. The open original is refused, even under another spelling of the path.
/// `async` runs this off the window thread so the blocking dialog cannot deadlock it.
#[tauri::command(async)]
fn save_pdf_copy(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    let (meta, bytes) = pdf_request(&request)?;
    let save: SaveMeta =
        serde_json::from_slice(meta).map_err(|_| "Couldn't read the PDF bytes.".to_string())?;
    let suggested = suggested_pdf_name(&save.filename);
    // Taken before the dialog. Closing a tab while the dialog is up must not
    // change which files this save is protecting. Files opened during the dialog
    // are included again at the end, so a new tab is protected too.
    let snapshot = begin_save(&app)?;
    let _save = SaveInFlight(&app);
    // Async commands are not on the window thread, so the blocking dialog is the one that won't deadlock.
    let picked = app
        .dialog()
        .file()
        .add_filter("PDF", &["pdf"])
        .set_file_name(&suggested)
        .set_title("Save a copy")
        .blocking_save_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|_| "Choose a folder on this computer.".to_string())?;
    let destination = local_pdf_destination(&path)?;
    let live = current_open_paths(&app)?;
    commit_pdf_copies(&union_paths(snapshot, live), &destination, bytes)?;
    Ok(Some(destination.display().to_string()))
}

/// Holds the save count until the dialog and the write have both finished.
struct SaveInFlight<'a>(&'a AppHandle);

impl Drop for SaveInFlight<'_> {
    fn drop(&mut self) {
        end_save(self.0);
    }
}

fn begin_save(app: &AppHandle) -> Result<Vec<PathBuf>, String> {
    with_open_document(app, |open| {
        open.saves = open.saves.saturating_add(1);
        open.paths.clone()
    })
}

fn current_open_paths(app: &AppHandle) -> Result<Vec<PathBuf>, String> {
    with_open_document(app, |open| open.paths.clone())
}

fn union_paths(mut base: Vec<PathBuf>, more: Vec<PathBuf>) -> Vec<PathBuf> {
    for path in more {
        if !base.iter().any(|existing| existing == &path) {
            base.push(path);
        }
    }
    base
}

fn end_save(app: &AppHandle) {
    let _ = with_open_document(app, release_save);
}

/// Drop the save count. When the last save finishes, stop protecting files
/// the page already closed.
fn release_save(open: &mut OpenDocument) {
    open.saves = open.saves.saturating_sub(1);
    if open.saves == 0 {
        open.paths = open.live.clone();
    }
}

fn with_open_document<T>(
    app: &AppHandle,
    update: impl FnOnce(&mut OpenDocument) -> T,
) -> Result<T, String> {
    let queue = app
        .try_state::<LaunchQueue>()
        .ok_or_else(|| "Quill couldn't check the open PDF.".to_string())?;
    let mut open = queue
        .open
        .lock()
        .map_err(|_| "Quill couldn't check the open PDF.".to_string())?;
    Ok(update(&mut open))
}

fn remembered_open_file(path: Option<&str>) -> Result<Option<PathBuf>, String> {
    let Some(text) = path.map(str::trim).filter(|text| !text.is_empty()) else {
        return Ok(None);
    };
    let canonical = Path::new(text).canonicalize().map_err(|_| {
        "Quill couldn't find the open PDF, so it can't promise the original stays untouched."
            .to_string()
    })?;
    if !canonical.is_file() {
        return Err(
            "Quill couldn't find the open PDF, so it can't promise the original stays untouched."
                .into(),
        );
    }
    Ok(Some(canonical))
}

fn remember_open(
    open: &mut OpenDocument,
    generation: u64,
    paths: Option<Vec<PathBuf>>,
    clear_during_save: bool,
) {
    if generation < open.generation {
        return;
    }
    open.generation = generation;
    // A failed open still clears the set, even during a save: those PDFs are
    // no longer on screen, and the in-flight save already snapshotted its paths.
    if clear_during_save && paths.is_none() {
        open.live.clear();
        open.paths.clear();
        return;
    }
    let next = paths.unwrap_or_default();
    open.live = next.clone();
    // A close while the save dialog is up must keep the files that save already
    // snapshotted. `live` records the close so the protection ends with the save.
    if open.saves > 0 && !clear_during_save {
        open.paths = union_paths(std::mem::take(&mut open.paths), next);
        return;
    }
    open.paths = next;
}

fn commit_pdf_copies(open: &[PathBuf], destination: &Path, bytes: &[u8]) -> Result<(), String> {
    for path in open {
        refuse_open_original(Some(path.as_path()), destination)?;
    }
    write_pdf_atomically(destination, bytes)
}

fn commit_pdf_copy(open: Option<&Path>, destination: &Path, bytes: &[u8]) -> Result<(), String> {
    refuse_open_original(open, destination)?;
    write_pdf_atomically(destination, bytes)
}

/// Canonical paths, so `C:\Docs\a.pdf` and `C:\docs\A.PDF` are the same file.
/// A missing destination is a new file when its parent folder exists. A path
/// through the open file (`open.pdf\nested.pdf`) is NotFound on Windows and
/// not-a-directory on Unix; that is not a new file. A missing open original
/// cannot be that destination, so the edits can still be saved. Any other
/// failure to resolve either path refuses the save.
fn refuse_open_original(open: Option<&Path>, destination: &Path) -> Result<(), String> {
    let Some(open) = open.filter(|path| !path.as_os_str().is_empty()) else {
        return Ok(());
    };
    let dest_canon = match destination.canonicalize() {
        Ok(path) => path,
        Err(err)
            if err.kind() == io::ErrorKind::NotFound
                && missing_destination_is_a_new_file(destination) =>
        {
            return Ok(());
        }
        Err(_) => return Err(OPEN_ORIGINAL.to_string()),
    };
    let open_canon = match open.canonicalize() {
        Ok(path) => path,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(OPEN_ORIGINAL.to_string()),
    };
    if open_canon == dest_canon {
        Err(OPEN_ORIGINAL.to_string())
    } else {
        Ok(())
    }
}

/// True when `path` is absent and the first existing ancestor is a directory.
/// `file.pdf/nested.pdf` is not a new file: the ancestor is the file itself.
fn missing_destination_is_a_new_file(path: &Path) -> bool {
    let mut cursor = path;
    while let Some(parent) = cursor.parent() {
        if parent.as_os_str().is_empty() || parent == cursor {
            break;
        }
        match parent.metadata() {
            Ok(meta) if meta.is_dir() => return true,
            Ok(_) => return false,
            Err(err) if err.kind() == io::ErrorKind::NotFound => cursor = parent,
            Err(_) => return false,
        }
    }
    true
}

fn write_pdf_atomically(destination: &Path, bytes: &[u8]) -> Result<(), String> {
    write_pdf_replacing(destination, bytes, replace_destination)
}

/// Write the whole PDF beside the destination, flush it, then publish the name.
/// `replace` is called only after the temp file is closed. On any error the temp file is removed
/// and the destination is left as it was.
fn write_pdf_replacing(
    destination: &Path,
    bytes: &[u8],
    replace: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> Result<(), String> {
    let (file, mut temp) = create_temp_pdf(destination).map_err(save_error)?;
    // `write_synced` owns the handle, so a panic or early return closes it before
    // `temp` is dropped. Windows cannot delete a file that is still open.
    if let Err(err) = write_synced(file, bytes) {
        return Err(save_error(err));
    }
    if let Err(err) = replace(temp.path(), destination) {
        return Err(save_error(err));
    }
    temp.disarm();
    #[cfg(unix)]
    sync_parent_dir(destination);
    Ok(())
}

fn write_synced(mut file: fs::File, bytes: &[u8]) -> io::Result<()> {
    file.write_all(bytes)?;
    file.sync_all()
}

fn save_error(err: io::Error) -> String {
    format!("Couldn't save the PDF: {err}. The file you chose was not changed.")
}

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempFile {
    path: PathBuf,
    armed: bool,
}

impl TempFile {
    fn path(&self) -> &Path {
        &self.path
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn temp_pdf_name() -> String {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    format!(".{:x}-{seq:x}.quilltmp", std::process::id())
}

fn create_temp_pdf(destination: &Path) -> io::Result<(fs::File, TempFile)> {
    let parent = destination
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut last_error = None;
    for _ in 0..8 {
        let path = parent.join(temp_pdf_name());
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((file, TempFile { path, armed: true })),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => last_error = Some(err),
            Err(err) => return Err(err),
        }
    }
    Err(last_error.unwrap_or_else(|| {
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "couldn't create a temporary file",
        )
    }))
}

/// Publish the temp file under the destination name.
///
/// On Windows, `MoveFileExW` replaces an existing file only when asked. The copy-allowed
/// flag is left off so a failure cannot fall back to copy-and-delete and remove the
/// destination. The temp file and the destination are in the same folder, so this stays
/// on one volume. `MOVEFILE_WRITE_THROUGH` returns after the new name is on disk.
fn replace_destination(temp: &Path, destination: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
        const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
        let from = wide_null(temp);
        let to = wide_null(destination);
        let ok = unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
    #[cfg(not(windows))]
    {
        fs::rename(temp, destination)
    }
}

#[cfg(windows)]
fn wide_null(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(unix)]
fn sync_parent_dir(destination: &Path) {
    let Some(parent) = destination
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    else {
        return;
    };
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }
}

/// JSON header in front of a PDF. Same layout as `packPrefixed` in the page.
const MAX_META_BYTES: usize = 32 * 1024 * 1024;

fn too_big_message() -> String {
    "This PDF is larger than 256 MB, which is as much as Quill will handle.".to_string()
}

fn reject_pdf_len(len: u64) -> Result<(), String> {
    if len == 0 {
        return Err("Quill couldn't read this PDF.".into());
    }
    if len > MAX_PDF_BYTES as u64 {
        return Err(too_big_message());
    }
    Ok(())
}

fn read_capped_pdf(path: &Path) -> Result<Vec<u8>, String> {
    read_pdf_bounded(path, MAX_PDF_BYTES)
}

/// Metadata is only a fast refusal. The read itself stops after `cap + 1` bytes,
/// so a file that grows or is replaced between the check and the read is not loaded whole.
fn read_pdf_bounded(path: &Path, cap: usize) -> Result<Vec<u8>, String> {
    let file =
        fs::File::open(path).map_err(|err| format!("Couldn't read {}: {err}", path.display()))?;
    let reported = file
        .metadata()
        .map_err(|err| format!("Couldn't read {}: {err}", path.display()))?
        .len();
    if reported == 0 {
        return Err("Quill couldn't read this PDF.".into());
    }
    if reported > cap as u64 {
        return Err(too_big_message());
    }
    match read_bounded(file, cap) {
        Ok(bytes) => Ok(bytes),
        Err(err) if err == too_big_message() || err == "Quill couldn't read this PDF." => Err(err),
        Err(err) => Err(format!("Couldn't read {}: {err}", path.display())),
    }
}

fn read_bounded<R: Read>(reader: R, cap: usize) -> Result<Vec<u8>, String> {
    let mut limited = reader.take(cap as u64 + 1);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .map_err(|err| err.to_string())?;
    if bytes.is_empty() {
        return Err("Quill couldn't read this PDF.".into());
    }
    if bytes.len() > cap {
        return Err(too_big_message());
    }
    Ok(bytes)
}

fn require_pdf_bytes(bytes: &[u8]) -> Result<(), String> {
    reject_pdf_len(bytes.len() as u64)?;
    let window = bytes.len().min(1024);
    if !bytes[..window].windows(5).any(|slice| slice == b"%PDF-") {
        return Err("Quill couldn't read this PDF.".into());
    }
    Ok(())
}

fn split_prefixed(bytes: &[u8]) -> Result<(&[u8], &[u8]), String> {
    if bytes.len() < 4 {
        return Err("Couldn't read the PDF bytes.".into());
    }
    let mut len_bytes = [0u8; 4];
    len_bytes.copy_from_slice(&bytes[..4]);
    let meta_len = u32::from_le_bytes(len_bytes) as usize;
    if meta_len > MAX_META_BYTES || meta_len > bytes.len() - 4 {
        return Err("Couldn't read the PDF bytes.".into());
    }
    Ok((&bytes[4..4 + meta_len], &bytes[4 + meta_len..]))
}

fn pack_prefixed(meta: &[u8], pdf: &[u8]) -> Result<Vec<u8>, String> {
    pack_prefixed_capped(meta, pdf, MAX_PDF_BYTES)
}

fn pack_prefixed_capped(meta: &[u8], pdf: &[u8], cap: usize) -> Result<Vec<u8>, String> {
    if pdf.len() > cap {
        return Err(too_big_message());
    }
    if meta.len() > MAX_META_BYTES || meta.len() > u32::MAX as usize {
        return Err("Couldn't read the PDF bytes.".into());
    }
    let mut out = Vec::with_capacity(4 + meta.len() + pdf.len());
    out.extend_from_slice(&(meta.len() as u32).to_le_bytes());
    out.extend_from_slice(meta);
    out.extend_from_slice(pdf);
    Ok(out)
}

fn pdf_request<'a>(request: &'a tauri::ipc::Request<'_>) -> Result<(&'a [u8], &'a [u8]), String> {
    let raw = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.as_slice(),
        tauri::ipc::InvokeBody::Json(_) => return Err("Couldn't read the PDF bytes.".into()),
    };
    let (meta, pdf) = split_prefixed(raw)?;
    require_pdf_bytes(pdf)?;
    Ok((meta, pdf))
}

fn pack_fill_response(
    fields: &[pdfium_fill::FieldReport],
    pdf: &[u8],
) -> Result<tauri::ipc::Response, String> {
    if pdf.len() > MAX_PDF_BYTES {
        return Err(too_big_message());
    }
    let meta = serde_json::to_vec(&serde_json::json!({ "fields": fields }))
        .map_err(|_| "Couldn't read the PDF bytes.".to_string())?;
    Ok(tauri::ipc::Response::new(pack_prefixed(&meta, pdf)?))
}

/// A file name for the dialog. Never a directory, and never a Windows device name.
fn suggested_pdf_name(filename: &str) -> String {
    let raw = filename.split(['/', '\\']).next_back().unwrap_or("").trim();
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control() && !matches!(*ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']);
    let cleaned = if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "document"
    } else {
        cleaned
    };
    let with_ext = if cleaned.to_ascii_lowercase().ends_with(".pdf") {
        cleaned.to_string()
    } else {
        format!("{cleaned}.pdf")
    };
    if is_reserved_windows_name(&with_ext) {
        format!("document-{with_ext}")
    } else {
        with_ext
    }
}

fn local_pdf_destination(path: &Path) -> Result<PathBuf, String> {
    if is_network_or_device_path(&path.to_string_lossy()) {
        return Err(NETWORK_SAVE.into());
    }
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("Choose a folder on this computer.".into());
    }
    let name = pdf_file_name(path)?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| "Choose a folder on this computer.".to_string())?;
    if !parent.is_dir() {
        return Err("Choose a folder on this computer.".into());
    }
    let folder = parent
        .canonicalize()
        .map_err(|_| "Choose a folder on this computer.".to_string())?;
    if !folder_is_local(&folder) {
        return Err(NETWORK_SAVE.into());
    }
    let destination = folder.join(name);
    if destination.file_name() != Some(name) || !destination.starts_with(&folder) {
        return Err("Choose a folder on this computer.".into());
    }
    match destination.symlink_metadata() {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err("Quill won't replace a shortcut. Choose the PDF itself.".into());
        }
        Ok(meta) if !meta.is_file() => return Err("Choose a PDF file name.".into()),
        _ => {}
    }
    Ok(destination)
}

fn pdf_file_name(path: &Path) -> Result<&std::ffi::OsStr, String> {
    let name = path
        .file_name()
        .ok_or_else(|| "Choose a PDF file name.".to_string())?;
    let text = name
        .to_str()
        .ok_or_else(|| "Choose a PDF file name.".to_string())?;
    if text.contains(':') || text.ends_with('.') || text.ends_with(' ') {
        return Err("Choose a PDF file name.".into());
    }
    if text.eq_ignore_ascii_case(".pdf") || !text.to_ascii_lowercase().ends_with(".pdf") {
        return Err("Quill only saves PDF files.".into());
    }
    if is_reserved_windows_name(text) {
        return Err("Choose a different PDF file name.".into());
    }
    Ok(name)
}

/// Windows treats the name before the first dot as the device name, and ignores
/// trailing spaces and dots. `con.pdf` and `con.backup.pdf` are both `con`.
fn is_reserved_windows_name(name: &str) -> bool {
    let trimmed = name.trim().trim_end_matches([' ', '.']);
    let stem = trimmed
        .split_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(trimmed);
    let stem = stem.trim().trim_end_matches([' ', '.']);
    matches!(
        stem.to_ascii_lowercase().as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
}

/// UNC shares, device paths, and the `\\?\UNC` form. A verbatim `\\?\C:\` path is local.
fn is_network_or_device_path(text: &str) -> bool {
    let unified: String = text
        .trim()
        .chars()
        .map(|ch| if ch == '/' { '\\' } else { ch })
        .collect();
    let lower = unified.to_ascii_lowercase();
    if lower.starts_with(r"\\?\unc\") {
        return true;
    }
    if let Some(rest) = unified.get(4..).filter(|_| lower.starts_with(r"\\?\")) {
        return !is_verbatim_disk(rest);
    }
    unified.starts_with(r"\\")
}

fn is_verbatim_disk(rest: &str) -> bool {
    let mut chars = rest.chars();
    let Some(letter) = chars.next() else {
        return false;
    };
    letter.is_ascii_alphabetic() && chars.next() == Some(':') && chars.next() == Some('\\')
}

fn folder_is_local(path: &Path) -> bool {
    if is_network_or_device_path(&path.to_string_lossy()) {
        return false;
    }
    #[cfg(windows)]
    {
        return windows_drive_is_local(path);
    }
    #[cfg(not(windows))]
    {
        path.is_absolute()
    }
}

#[cfg(windows)]
fn windows_drive_is_local(path: &Path) -> bool {
    let Some(letter) = drive_letter(path) else {
        return false;
    };
    let root = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
    unsafe { matches!(GetDriveTypeW(root.as_ptr()), 2 | 3 | 6) }
}

#[cfg(windows)]
fn drive_letter(path: &Path) -> Option<u8> {
    let text = path.to_string_lossy();
    let trimmed = text.trim();
    let without = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    let mut chars = without.chars();
    let letter = chars.next()?;
    if !letter.is_ascii_alphabetic() || chars.next() != Some(':') {
        return None;
    }
    Some(letter.to_ascii_uppercase() as u8)
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetDriveTypeW(lp_root_path_name: *const u16) -> u32;
    fn MoveFileExW(
        lp_existing_file_name: *const u16,
        lp_new_file_name: *const u16,
        dw_flags: u32,
    ) -> i32;
}

#[derive(serde::Deserialize)]
struct LockedField {
    name: String,
    kind: String,
    value: String,
}

#[derive(serde::Deserialize)]
struct SaveMeta {
    filename: String,
}

#[derive(serde::Deserialize)]
struct FillMeta {
    fields: Vec<LockedField>,
}

#[derive(serde::Deserialize)]
struct ReleaseMeta {
    fields: Vec<LockedField>,
    flatten: bool,
}

fn field_writes(fields: &[LockedField]) -> Vec<pdfium_fill::FieldWrite<'_>> {
    fields
        .iter()
        .map(|field| pdfium_fill::FieldWrite {
            name: field.name.as_str(),
            kind: field.kind.as_str(),
            value: field.value.as_str(),
        })
        .collect()
}

#[tauri::command]
fn fill_locked_form(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let (meta, bytes) = pdf_request(&request)?;
    let fill: FillMeta =
        serde_json::from_slice(meta).map_err(|_| "Couldn't read the form fields.".to_string())?;
    let library = pdfium_library(&app)?;
    let writes = field_writes(&fill.fields);
    let saved = pdfium_fill::fill_locked_form(&library, bytes, &writes)?;
    pack_fill_response(&saved.fields, &saved.bytes)
}

#[tauri::command]
fn release_locked_form(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, String> {
    let (meta, bytes) = pdf_request(&request)?;
    let release: ReleaseMeta =
        serde_json::from_slice(meta).map_err(|_| "Couldn't read the form fields.".to_string())?;
    let library = pdfium_library(&app)?;
    let writes = field_writes(&release.fields);
    let saved = pdfium_fill::release_locked_form(&library, bytes, &writes, release.flatten)?;
    pack_fill_response(&saved.fields, &saved.bytes)
}

#[derive(serde::Deserialize)]
struct PageMeta {
    page: u32,
}

#[tauri::command]
fn page_chars(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<pdfium_text::PageChars, String> {
    let (meta, bytes) = pdf_request(&request)?;
    let page: PageMeta =
        serde_json::from_slice(meta).map_err(|_| "Couldn't read that page.".to_string())?;
    let library = pdfium_library(&app)?;
    pdfium_text::page_chars(&library, bytes, page.page)
}

fn pdfium_library(app: &AppHandle) -> Result<PathBuf, String> {
    let file_name = if cfg!(windows) {
        "pdfium.dll"
    } else if cfg!(target_os = "macos") {
        "libpdfium.dylib"
    } else {
        "libpdfium.so"
    };
    let mut candidates = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join(file_name));
        candidates.push(dir.join("resources").join(file_name));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join(file_name));
            candidates.push(parent.join("resources").join(file_name));
        }
    }
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            "Quill couldn't find its PDF library, so this locked form can't be kept editable."
                .to_string()
        })
}

#[tauri::command]
fn open_default_apps() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // `start` treats the first quoted argument as a window title.
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:defaultapps"])
            .spawn()
            .map_err(|err| format!("Couldn't open Windows default app settings: {err}"))?;
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("Windows default app settings are only available in the Windows app.".into())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            register_pdf_args(app, &args);
        }))
        .manage(LaunchQueue {
            pending: Mutex::new(Vec::new()),
            open: Mutex::new(OpenDocument {
                generation: 0,
                paths: Vec::new(),
                live: Vec::new(),
                saves: 0,
            }),
            images: Mutex::new(ImageDrops {
                next_id: 1,
                batches: Vec::new(),
            }),
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_window_event(|window, event| {
            // A drop on the window content is delivered here, not as a webview event.
            // The page uses the position only. It does not choose the paths.
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) =
                event
            {
                open_dropped_files(window.app_handle(), paths, position.x, position.y);
            }
        })
        .setup(|app| {
            register_pdf_args(app.handle(), &std::env::args().collect::<Vec<_>>());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            take_opened_pdf,
            note_open_pdf,
            save_pdf_copy,
            fill_locked_form,
            release_locked_form,
            page_chars,
            open_default_apps,
            claim_image_drop,
            compose_image_pdf,
            discard_image_drop
        ])
        .run(tauri::generate_context!())
        .expect("error while running Quill");
}

#[cfg(test)]
mod tests {
    use super::{
        commit_pdf_copies, commit_pdf_copy, dropped_pdf_paths, enqueue_pdf_args,
        is_network_or_device_path, is_reserved_windows_name, local_pdf_destination, pack_prefixed,
        pack_prefixed_capped, pdf_from_arg, read_bounded, read_capped_pdf, read_pdf_bounded,
        reject_pdf_len, release_save, remember_open, require_pdf_bytes, split_prefixed,
        suggested_pdf_name, write_pdf_replacing, OpenDocument, MAX_PDF_BYTES,
    };
    use std::cell::Cell;
    use std::fs;
    use std::io::{self, Read};
    use std::path::{Path, PathBuf};
    use std::rc::Rc;

    #[test]
    fn ignores_flags_and_non_pdf_args() {
        assert!(pdf_from_arg("--no-default-features").is_none());
        assert!(pdf_from_arg("quill.exe").is_none());
        assert!(pdf_from_arg("").is_none());
    }

    #[test]
    fn rejects_a_missing_pdf() {
        assert!(pdf_from_arg("this-file-does-not-exist.pdf").is_none());
    }

    #[test]
    fn rejects_network_and_device_paths() {
        assert!(is_network_or_device_path(r"\\server\share\a.pdf"));
        assert!(is_network_or_device_path("//server/share/a.pdf"));
        assert!(is_network_or_device_path(r"\\?\UNC\server\share\a.pdf"));
        assert!(is_network_or_device_path(r"\\.\pipe\evil"));
        assert!(!is_network_or_device_path(r"C:\Users\Mike\a.pdf"));
        assert!(!is_network_or_device_path(r"\\?\C:\Users\Mike\a.pdf"));
    }

    #[test]
    fn suggested_name_is_only_a_file_name() {
        assert_eq!(suggested_pdf_name(r"C:\Users\Mike\notes"), "notes.pdf");
        assert_eq!(suggested_pdf_name("../secret.pdf"), "secret.pdf");
        assert_eq!(suggested_pdf_name("report.PDF"), "report.PDF");
        assert_eq!(suggested_pdf_name(""), "document.pdf");
        assert_eq!(suggested_pdf_name("nul"), "document-nul.pdf");
        assert_eq!(suggested_pdf_name("con.pdf"), "document-con.pdf");
        assert_eq!(
            suggested_pdf_name("con.backup.pdf"),
            "document-con.backup.pdf"
        );
        assert_eq!(suggested_pdf_name("con.backup"), "document-con.backup.pdf");
    }

    #[test]
    fn reserved_windows_names_use_the_stem_before_the_first_dot() {
        assert!(is_reserved_windows_name("con.pdf"));
        assert!(is_reserved_windows_name("CON.PDF"));
        assert!(is_reserved_windows_name("con.backup.pdf"));
        assert!(is_reserved_windows_name("CON.BACKUP.PDF"));
        assert!(is_reserved_windows_name("aux.pdf"));
        assert!(is_reserved_windows_name("com1.pdf"));
        assert!(is_reserved_windows_name("lpt1.pdf"));
        assert!(is_reserved_windows_name("nul"));
        assert!(is_reserved_windows_name("nul."));
        assert!(is_reserved_windows_name("con .pdf"));
        assert!(is_reserved_windows_name("con."));
        assert!(!is_reserved_windows_name("file.con.pdf"));
        assert!(!is_reserved_windows_name("document.pdf"));
        assert!(!is_reserved_windows_name("backup.con.pdf"));
    }

    #[test]
    fn the_size_cap_is_256_megabytes_and_is_applied_before_a_read() {
        assert_eq!(MAX_PDF_BYTES, 256 * 1024 * 1024);
        assert!(reject_pdf_len(MAX_PDF_BYTES as u64).is_ok());
        let message = reject_pdf_len(MAX_PDF_BYTES as u64 + 1).unwrap_err();
        assert!(message.contains("256 MB"));
        assert!(reject_pdf_len(0).is_err());

        let dir = ScratchDir::new("open-cap");
        let path = dir.path().join("small.pdf");
        fs::write(&path, b"%PDF-1.4\n").expect("seed");
        assert_eq!(read_capped_pdf(&path).expect("read"), b"%PDF-1.4\n");
        let over = dir.path().join("over.pdf");
        fs::write(&over, vec![b'x'; 40]).expect("over");
        let message = read_pdf_bounded(&over, 16).unwrap_err();
        assert!(message.contains("256 MB"));
    }

    #[test]
    fn bounded_read_stops_an_oversized_file_after_the_cap() {
        let dir = ScratchDir::new("bound-read");
        let path = dir.path().join("over.pdf");
        let cap = 64usize;
        fs::write(&path, vec![b'Z'; cap + 400]).expect("seed");
        let file = fs::File::open(&path).expect("open");
        let read = Rc::new(Cell::new(0usize));
        let probe = Probe {
            inner: file,
            read: Rc::clone(&read),
        };
        let err = read_bounded(probe, cap).expect_err("over cap");
        assert!(err.contains("256 MB"));
        assert!(read.get() > 0);
        assert!(
            read.get() <= cap + 1,
            "read {} bytes, cap is {cap}",
            read.get()
        );
        assert_eq!(fs::metadata(&path).expect("meta").len(), (cap + 400) as u64);
    }

    #[test]
    fn pack_prefixed_rejects_an_oversized_pdf_before_copying() {
        let err = pack_prefixed_capped(br#"{"filename":"a.pdf"}"#, b"12345", 4).unwrap_err();
        assert!(err.contains("256 MB"));
        let packed = pack_prefixed_capped(br#"{"filename":"a.pdf"}"#, b"%PDF", 4).expect("fits");
        let (_meta, pdf) = split_prefixed(&packed).expect("split");
        assert_eq!(pdf, b"%PDF");
    }

    #[test]
    fn accepts_pdf_bytes_and_rejects_other_bytes() {
        assert!(require_pdf_bytes(b"%PDF-1.7\n").is_ok());
        assert!(require_pdf_bytes(b"").is_err());
        assert!(require_pdf_bytes(b"hello").is_err());
    }

    #[test]
    fn prefixed_payload_round_trips_json_and_pdf_bytes() {
        let meta =
            br#"{"filename":"notes.pdf","fields":[{"name":"A","kind":"text","value":"Ada"}]}"#;
        let pdf = b"%PDF-1.4\n";
        let packed = pack_prefixed(meta, pdf).expect("pack");
        let (got_meta, got_pdf) = split_prefixed(&packed).expect("split");
        assert_eq!(got_meta, meta);
        assert_eq!(got_pdf, pdf);
        let parsed: serde_json::Value = serde_json::from_slice(got_meta).expect("json");
        assert_eq!(parsed["filename"], "notes.pdf");
        assert_eq!(parsed["fields"][0]["value"], "Ada");

        let fields = vec![crate::pdfium_fill::FieldReport {
            name: "A".into(),
            status: "skipped".into(),
            detail: "missing".into(),
        }];
        let report = serde_json::to_vec(&serde_json::json!({ "fields": fields })).expect("report");
        let response = pack_prefixed(&report, b"%PDF-1.7\n").expect("response");
        let (report_bytes, report_pdf) = split_prefixed(&response).expect("split report");
        let value: serde_json::Value = serde_json::from_slice(report_bytes).expect("report json");
        assert_eq!(report_pdf, b"%PDF-1.7\n");
        assert_eq!(value["fields"][0]["status"], "skipped");
        assert_eq!(value["fields"][0]["detail"], "missing");
        assert!(split_prefixed(&[1, 0, 0]).is_err());
    }

    #[test]
    fn accepts_a_new_pdf_in_a_local_folder_and_refuses_a_relative_path() {
        let folder = std::env::temp_dir();
        let path = folder.join("quill-save-check.pdf");
        let dest = local_pdf_destination(&path).expect("local folder");
        assert_eq!(
            dest.file_name().and_then(|name| name.to_str()),
            Some("quill-save-check.pdf")
        );
        assert!(local_pdf_destination(Path::new("quill-save-check.pdf")).is_err());
        assert!(local_pdf_destination(Path::new(r"\\server\share\a.pdf")).is_err());
        assert!(local_pdf_destination(&folder.join("..").join("a.pdf")).is_err());
        assert!(local_pdf_destination(&folder.join("notes.txt")).is_err());
        assert!(local_pdf_destination(&folder.join("nul.pdf")).is_err());
        assert!(local_pdf_destination(&folder.join("con.pdf")).is_err());
        assert!(local_pdf_destination(&folder.join("con.backup.pdf")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_replace_a_symlink() {
        let folder = std::env::temp_dir();
        let target = folder.join("quill-save-target.pdf");
        let link = folder.join("quill-save-link.pdf");
        std::fs::write(&target, b"%PDF-1.4\n").expect("target");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&target, &link).expect("link");
        let message = local_pdf_destination(&link).expect_err("symlink");
        assert!(message.contains("shortcut"));
        let _ = std::fs::remove_file(&link);
        let _ = std::fs::remove_file(&target);
    }

    #[test]
    fn atomic_save_writes_and_replaces_without_leaving_a_temp_file() {
        let dir = ScratchDir::new("save-ok");
        let dest = dir.path().join("copy.pdf");
        commit_pdf_copy(None, &dest, b"%PDF-1.4\nfirst").expect("create");
        assert_eq!(fs::read(&dest).expect("read"), b"%PDF-1.4\nfirst");
        commit_pdf_copy(None, &dest, b"%PDF-1.4\nsecond").expect("replace");
        assert_eq!(fs::read(&dest).expect("read"), b"%PDF-1.4\nsecond");
        assert!(quill_temps(dir.path()).is_empty());
    }

    #[test]
    fn failed_save_leaves_the_existing_file_and_removes_the_temp_file() {
        let dir = ScratchDir::new("save-fail");
        let dest = dir.path().join("copy.pdf");
        fs::write(&dest, b"%PDF-1.4\nold").expect("seed");
        let err = write_pdf_replacing(&dest, b"%PDF-1.4\nnew", |temp, target| {
            assert_eq!(temp.parent(), target.parent());
            assert_eq!(fs::read(temp).expect("temp bytes"), b"%PDF-1.4\nnew");
            let name = temp
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("");
            assert!(name.ends_with(".quilltmp"));
            Err(io::Error::new(io::ErrorKind::Other, "disk full"))
        })
        .expect_err("replace fails");
        assert!(err.contains("disk full"));
        assert!(err.contains("not changed"));
        assert_eq!(fs::read(&dest).expect("read"), b"%PDF-1.4\nold");
        assert!(quill_temps(dir.path()).is_empty());
    }

    #[test]
    fn refuses_to_save_over_the_open_pdf() {
        let dir = ScratchDir::new("save-open");
        let dest = dir.path().join("open.pdf");
        fs::write(&dest, b"%PDF-1.4\noriginal").expect("seed");
        let open = dest.canonicalize().expect("canonical");
        let other_spelling = dir.path().join(".").join("open.pdf");
        let err = commit_pdf_copy(Some(&open), &other_spelling, b"%PDF-1.4\nchanged")
            .expect_err("open file");
        assert!(err.contains("won't overwrite"));
        assert!(err.contains("open"));
        assert_eq!(fs::read(&dest).expect("read"), b"%PDF-1.4\noriginal");
        assert!(quill_temps(dir.path()).is_empty());

        let copy = dir.path().join("copy.pdf");
        commit_pdf_copy(Some(&open), &copy, b"%PDF-1.4\ncopy").expect("different file");
        assert_eq!(fs::read(&copy).expect("copy"), b"%PDF-1.4\ncopy");
        assert_eq!(fs::read(&dest).expect("original"), b"%PDF-1.4\noriginal");

        #[cfg(unix)]
        {
            let alias = dir.path().join("alias");
            std::os::unix::fs::symlink(dir.path(), &alias).expect("alias");
            let via_alias = alias.join("open.pdf");
            let err = commit_pdf_copy(Some(&open), &via_alias, b"%PDF-1.4\nnope")
                .expect_err("alias spelling");
            assert!(err.contains("won't overwrite"));
            assert_eq!(fs::read(&dest).expect("original"), b"%PDF-1.4\noriginal");
        }

        #[cfg(windows)]
        {
            let upper = dir.path().join("OPEN.PDF");
            let err =
                commit_pdf_copy(Some(&open), &upper, b"%PDF-1.4\nnope").expect_err("case spelling");
            assert!(err.contains("won't overwrite"));
            assert_eq!(fs::read(&dest).expect("original"), b"%PDF-1.4\noriginal");
        }
    }

    #[test]
    fn refuses_when_the_save_path_cannot_be_checked() {
        let dir = ScratchDir::new("save-deny");
        let dest = dir.path().join("open.pdf");
        fs::write(&dest, b"%PDF-1.4\noriginal").expect("seed");
        let open = dest.canonicalize().expect("canonical");
        // A path through the file itself is not a new file. Unix reports
        // not-a-directory. Windows reports NotFound. Both refuse the save.
        let blocked = dest.join("nested.pdf");
        assert!(blocked.canonicalize().is_err(), "a file is not a directory");
        let err =
            commit_pdf_copy(Some(&open), &blocked, b"%PDF-1.4\nchanged").expect_err("fail closed");
        assert!(err.contains("won't overwrite"));
        assert_eq!(fs::read(&dest).expect("original"), b"%PDF-1.4\noriginal");
        assert!(quill_temps(dir.path()).is_empty());

        let fresh = dir.path().join("fresh.pdf");
        commit_pdf_copy(Some(&open), &fresh, b"%PDF-1.4\nfresh").expect("new file");
        assert_eq!(fs::read(&fresh).expect("fresh"), b"%PDF-1.4\nfresh");
    }

    #[test]
    fn allows_a_save_elsewhere_when_the_open_original_was_deleted() {
        let dir = ScratchDir::new("save-gone");
        let open = dir.path().join("open.pdf");
        fs::write(&open, b"%PDF-1.4\noriginal").expect("seed");
        let open_canon = open.canonicalize().expect("canonical");
        fs::remove_file(&open).expect("delete original");
        let probe = open_canon.canonicalize().expect_err("gone");
        assert_eq!(probe.kind(), io::ErrorKind::NotFound);

        let dest = dir.path().join("copy.pdf");
        fs::write(&dest, b"%PDF-1.4\nold").expect("seed dest");
        commit_pdf_copy(Some(&open_canon), &dest, b"%PDF-1.4\nedits").expect("save elsewhere");
        assert_eq!(fs::read(&dest).expect("dest"), b"%PDF-1.4\nedits");
        assert!(!open.exists());
    }

    #[test]
    fn an_older_open_file_note_does_not_replace_a_newer_one() {
        let mut open = OpenDocument {
            generation: 0,
            paths: Vec::new(),
            live: Vec::new(),
            saves: 0,
        };
        let first = PathBuf::from("/tmp/a.pdf");
        let second = PathBuf::from("/tmp/b.pdf");
        remember_open(&mut open, 2, Some(vec![second.clone()]), false);
        remember_open(&mut open, 1, Some(vec![first]), false);
        assert_eq!(open.paths, vec![second]);
        remember_open(&mut open, 3, Some(vec![]), false);
        assert!(open.paths.is_empty());
    }

    #[test]
    fn a_failed_open_note_clears_the_previous_file() {
        let mut open = OpenDocument {
            generation: 1,
            paths: vec![PathBuf::from("/tmp/old.pdf")],
            live: vec![PathBuf::from("/tmp/old.pdf")],
            saves: 0,
        };
        remember_open(&mut open, 2, None, true);
        assert!(open.paths.is_empty());
        assert_eq!(open.generation, 2);
        remember_open(
            &mut open,
            4,
            Some(vec![PathBuf::from("/tmp/new.pdf")]),
            false,
        );
        remember_open(&mut open, 3, None, true);
        assert_eq!(open.paths, vec![PathBuf::from("/tmp/new.pdf")]);
    }

    #[test]
    fn a_close_during_save_keeps_the_open_file() {
        let kept = PathBuf::from("/tmp/open.pdf");
        let mut open = OpenDocument {
            generation: 1,
            paths: vec![kept.clone()],
            live: vec![kept.clone()],
            saves: 1,
        };
        remember_open(&mut open, 2, Some(vec![]), false);
        assert_eq!(open.paths, vec![kept.clone()]);
        assert!(open.live.is_empty());
        assert_eq!(open.generation, 2);
        release_save(&mut open);
        assert!(open.paths.is_empty());
        assert_eq!(open.saves, 0);
    }

    #[test]
    fn a_save_refuses_every_open_original() {
        let dir = ScratchDir::new("save-open-many");
        let first = dir.path().join("a.pdf");
        let second = dir.path().join("b.pdf");
        fs::write(&first, b"%PDF-1.4\na").expect("seed");
        fs::write(&second, b"%PDF-1.4\nb").expect("seed");
        let open = vec![
            first.canonicalize().expect("canonical"),
            second.canonicalize().expect("canonical"),
        ];
        let err = commit_pdf_copies(&open, &second, b"%PDF-1.4\nno").expect_err("second file");
        assert!(err.contains("won't overwrite"));
        assert_eq!(fs::read(&second).expect("second"), b"%PDF-1.4\nb");
        let err = commit_pdf_copies(&open, &first, b"%PDF-1.4\nno").expect_err("first file");
        assert!(err.contains("won't overwrite"));
        let copy = dir.path().join("c.pdf");
        commit_pdf_copies(&open, &copy, b"%PDF-1.4\nc").expect("other file");
        assert_eq!(fs::read(&copy).expect("copy"), b"%PDF-1.4\nc");
        assert_eq!(fs::read(&first).expect("first"), b"%PDF-1.4\na");
    }

    #[test]
    fn a_close_during_save_keeps_every_open_file() {
        let first = PathBuf::from("/tmp/a.pdf");
        let second = PathBuf::from("/tmp/b.pdf");
        let mut open = OpenDocument {
            generation: 1,
            paths: vec![first.clone(), second.clone()],
            live: vec![first.clone(), second.clone()],
            saves: 1,
        };
        remember_open(&mut open, 2, Some(vec![second.clone()]), false);
        assert_eq!(open.paths, vec![first, second.clone()]);
        assert_eq!(open.live, vec![second.clone()]);
        assert_eq!(open.generation, 2);
        release_save(&mut open);
        assert_eq!(open.paths, vec![second]);
    }

    #[test]
    fn queues_each_pdf_argument_once() {
        let dir = ScratchDir::new("queue-pdfs");
        let first = dir.path().join("a.pdf");
        let second = dir.path().join("b.pdf");
        fs::write(&first, b"%PDF-1.4\na").expect("seed");
        fs::write(&second, b"%PDF-1.4\nb").expect("seed");
        let mut pending = Vec::new();
        let args = vec![
            "quill.exe".to_string(),
            "--no-default-features".to_string(),
            first.display().to_string(),
            "notes.txt".to_string(),
            second.display().to_string(),
            first.display().to_string(),
        ];
        assert!(enqueue_pdf_args(&mut pending, &args));
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0], first.canonicalize().expect("first"));
        assert_eq!(pending[1], second.canonicalize().expect("second"));
        assert!(enqueue_pdf_args(
            &mut pending,
            &[first.display().to_string()]
        ));
        assert_eq!(pending.len(), 2);
        assert!(!enqueue_pdf_args(
            &mut pending,
            &["missing.pdf".to_string()],
        ));
        assert_eq!(pending.len(), 2);
    }

    #[test]
    fn a_drop_keeps_only_pdfs_and_ignores_an_empty_drop() {
        assert!(dropped_pdf_paths(&[]).is_empty());
        let dir = ScratchDir::new("drop-pdfs");
        let first = dir.path().join("a.pdf");
        let second = dir.path().join("b.PDF");
        fs::write(&first, b"%PDF-1.4\na").expect("seed");
        fs::write(&second, b"%PDF-1.4\nb").expect("seed");
        let dropped = vec![
            first.clone(),
            dir.path().join("notes.txt"),
            second.clone(),
            first.clone(),
            dir.path().join("missing.pdf"),
            dir.path().join("picture.png"),
        ];
        let accepted = dropped_pdf_paths(&dropped);
        assert_eq!(
            accepted,
            vec![
                first.canonicalize().expect("first"),
                second.canonicalize().expect("second"),
            ]
        );
        let mut pending = Vec::new();
        let args: Vec<String> = accepted
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect();
        assert!(enqueue_pdf_args(&mut pending, &args));
        assert_eq!(pending, accepted);
    }

    struct Probe<R> {
        inner: R,
        read: Rc<Cell<usize>>,
    }

    impl<R: Read> Read for Probe<R> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let n = self.inner.read(buf)?;
            self.read.set(self.read.get() + n);
            Ok(n)
        }
    }

    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(label: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0);
            let path =
                std::env::temp_dir().join(format!("quill-{label}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&path).expect("scratch dir");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn quill_temps(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .expect("list")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(".quilltmp"))
            })
            .collect()
    }
}
