//! Write existing AcroForm values the way Edge does: the form filler, not a raw /V.
//! A normal save uses flags 0, so an owner lock is kept and the fields stay editable.
//! Releasing the lock saves with FPDF_REMOVE_SECURITY (3). Flattening paints the fields
//! onto the pages first, then removes the lock.

use std::io::{self, Write};
use std::os::raw::{c_int, c_ulong, c_void};
use std::path::Path;
use std::ptr;
use std::sync::Mutex;

use pdfium_render::prelude::*;

const FORMFIELD_CHECKBOX: c_int = 2;
const FORMFIELD_RADIOBUTTON: c_int = 3;
const FORMFIELD_COMBOBOX: c_int = 4;
const FORMFIELD_LISTBOX: c_int = 5;
const FORMFIELD_TEXT: c_int = 6;
const ANNOT_WIDGET: i32 = 20;
/// pdfium public/fpdf_flatten.h. 0 is normal display, not print.
const FLAT_NORMALDISPLAY: c_int = 0;
const FLATTEN_FAIL: c_int = 0;

#[derive(Clone, Copy)]
enum SaveMode {
    Keep,
    Unlock,
    Flatten,
}

pub struct FieldWrite<'a> {
    pub name: &'a str,
    pub kind: &'a str,
    pub value: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct FieldReport {
    pub name: String,
    pub status: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub detail: String,
}

pub struct FilledForm {
    pub bytes: Vec<u8>,
    pub fields: Vec<FieldReport>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PlannedWrite<'a> {
    pub name: &'a str,
    pub kind: &'a str,
    pub value: &'a str,
    pub conflict: bool,
    pub unsupported: Option<&'static str>,
}

fn unsupported_reason(kind: &str) -> Option<&'static str> {
    match kind {
        "text" | "checkbox" | "radio" | "dropdown" | "optionlist" => None,
        "signature" => Some("signatures can't be filled"),
        "pushbutton" => Some("buttons can't be filled"),
        _ => Some("this field type isn't supported"),
    }
}

fn radio_is_on(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("off")
}

/// One entry per field name. A later widget with the same name is not dropped:
/// a different answer is kept and marked as a conflict. Radio widgets that are
/// off do not replace the selected choice.
pub(crate) fn plan_writes<'a>(fields: &[FieldWrite<'a>]) -> Vec<PlannedWrite<'a>> {
    let mut planned = Vec::new();
    let mut index = std::collections::HashMap::<&str, usize>::new();
    for field in fields {
        if field.name.is_empty() {
            planned.push(PlannedWrite {
                name: "Unnamed field",
                kind: field.kind,
                value: field.value,
                conflict: false,
                unsupported: Some("this field has no name"),
            });
            continue;
        }
        if let Some(slot) = index.get(field.name).copied() {
            let entry = &mut planned[slot];
            if entry.kind == "radio" && field.kind == "radio" {
                let incoming = radio_is_on(field.value);
                let current = radio_is_on(entry.value);
                if incoming && current && entry.value != field.value {
                    entry.conflict = true;
                    entry.value = field.value;
                } else if incoming && !current {
                    entry.value = field.value;
                }
                continue;
            }
            if entry.value != field.value || entry.kind != field.kind {
                entry.conflict = true;
                entry.value = field.value;
                entry.kind = field.kind;
                entry.unsupported = unsupported_reason(field.kind);
            }
            continue;
        }
        index.insert(field.name, planned.len());
        planned.push(PlannedWrite {
            name: field.name,
            kind: field.kind,
            value: field.value,
            conflict: false,
            unsupported: unsupported_reason(field.kind),
        });
    }
    planned
}

static PDFIUM: Mutex<Option<Pdfium>> = Mutex::new(None);

pub fn fill_locked_form(
    library: &Path,
    bytes: &[u8],
    fields: &[FieldWrite<'_>],
) -> Result<FilledForm, String> {
    run_pdfium(library, bytes, |bindings| unsafe {
        fill_with(bindings, bytes, fields, SaveMode::Keep)
    })
}

/// Save a copy that is no longer owner-locked. `flatten` paints the fields onto the pages first.
pub fn release_locked_form(
    library: &Path,
    bytes: &[u8],
    fields: &[FieldWrite<'_>],
    flatten: bool,
) -> Result<FilledForm, String> {
    let mode = if flatten {
        SaveMode::Flatten
    } else {
        SaveMode::Unlock
    };
    run_pdfium(library, bytes, |bindings| unsafe {
        fill_with(bindings, bytes, fields, mode)
    })
}

/// Load PDFium once and run `run` while that lock is held.
/// PDFium is not re-entrant between calls.
pub(crate) fn with_pdfium<T>(
    library: &Path,
    run: impl FnOnce(&Pdfium) -> Result<T, String>,
) -> Result<T, String> {
    let mut slot = PDFIUM
        .lock()
        .map_err(|_| "Quill couldn't use its PDF library.".to_string())?;
    if slot.is_none() {
        let bindings = Pdfium::bind_to_library(library).map_err(|err| library_error(&err))?;
        *slot = Some(Pdfium::new(bindings));
    }
    let pdfium = slot.as_ref().expect("pdfium");
    run(pdfium)
}

fn run_pdfium<T>(
    library: &Path,
    bytes: &[u8],
    run: impl FnOnce(&dyn PdfiumLibraryBindings) -> Result<T, String>,
) -> Result<T, String> {
    if bytes.is_empty() {
        return Err("Quill couldn't read this PDF.".into());
    }
    with_pdfium(library, |pdfium| run(pdfium.bindings()))
}

fn library_error(err: &PdfiumError) -> String {
    match err {
        PdfiumError::PdfiumLibraryBindingsAlreadyInitialized => {
            "Quill's PDF library was already loaded.".into()
        }
        PdfiumError::LoadLibraryError(_) => "Quill couldn't load its PDF library.".into(),
        other => format!("Quill couldn't load its PDF library ({other})."),
    }
}

unsafe fn fill_with(
    bindings: &dyn PdfiumLibraryBindings,
    bytes: &[u8],
    fields: &[FieldWrite<'_>],
    mode: SaveMode,
) -> Result<FilledForm, String> {
    let document = bindings.FPDF_LoadMemDocument64(bytes, Some(""));
    if document.is_null() {
        let code = bindings.FPDF_GetLastError() as u64;
        if code == 4 {
            return Err(
                "This PDF needs a password to open. Quill doesn't open those files.".into(),
            );
        }
        return Err(format!(
            "Quill couldn't open this locked PDF (PDFium {code})."
        ));
    }

    let mut form_info = Box::pin(FPDF_FORMFILLINFO {
        // Version 2 is the whole FPDF_FORMFILLINFO the pdfium_8125 bindings
        // know. The pinned DLL is newer; its public header is still this
        // struct. See scripts/fetch-pdfium.mjs.
        version: 2,
        Release: None,
        FFI_Invalidate: None,
        FFI_OutputSelectedRect: None,
        FFI_SetCursor: None,
        FFI_SetTimer: None,
        FFI_KillTimer: None,
        FFI_GetLocalTime: None,
        FFI_OnChange: None,
        FFI_GetPage: None,
        FFI_GetCurrentPage: None,
        FFI_GetRotation: None,
        FFI_ExecuteNamedAction: None,
        FFI_SetTextFieldFocus: None,
        FFI_DoURIAction: None,
        FFI_DoGoToAction: None,
        m_pJsPlatform: ptr::null_mut(),
        // XFA is a second form parser. Quill fills AcroForm fields, so it stays off.
        xfa_disabled: 1,
        FFI_DisplayCaret: None,
        FFI_GetCurrentPageIndex: None,
        FFI_SetCurrentPage: None,
        FFI_GotoURL: None,
        FFI_GetPageViewRect: None,
        FFI_PageEvent: None,
        FFI_PopupMenu: None,
        FFI_OpenFile: None,
        FFI_EmailTo: None,
        FFI_UploadTo: None,
        FFI_GetPlatform: None,
        FFI_GetLanguage: None,
        FFI_DownloadFromURL: None,
        FFI_PostRequestURL: None,
        FFI_PutRequestURL: None,
        FFI_OnFocusChange: None,
        FFI_DoURIActionWithKeyboardModifier: None,
    });

    let form =
        bindings.FPDFDOC_InitFormFillEnvironment(document, form_info.as_mut().get_unchecked_mut());
    if form.is_null() {
        bindings.FPDF_CloseDocument(document);
        return Err("Quill couldn't read the form in this PDF.".into());
    }

    let result = fill_document(bindings, document, form, fields, mode);
    bindings.FPDFDOC_ExitFormFillEnvironment(form);
    bindings.FPDF_CloseDocument(document);
    // Keep the form-fill struct alive until Exit returns.
    drop(form_info);
    result
}

unsafe fn fill_document(
    bindings: &dyn PdfiumLibraryBindings,
    document: FPDF_DOCUMENT,
    form: FPDF_FORMHANDLE,
    fields: &[FieldWrite<'_>],
    mode: SaveMode,
) -> Result<FilledForm, String> {
    let page_count = bindings.FPDF_GetPageCount(document);
    if page_count < 1 {
        return Err("Quill couldn't read the pages in this PDF.".into());
    }

    let mut pages = Vec::with_capacity(page_count as usize);
    for index in 0..page_count {
        let page = bindings.FPDF_LoadPage(document, index);
        if page.is_null() {
            close_pages(bindings, form, &pages);
            return Err("Quill couldn't read a page in this PDF.".into());
        }
        bindings.FORM_OnAfterLoadPage(page, form);
        pages.push(page);
    }

    let planned = plan_writes(fields);
    let mut reports = Vec::with_capacity(planned.len());
    for field in &planned {
        if let Some(reason) = field.unsupported {
            reports.push(FieldReport {
                name: field.name.to_string(),
                status: "skipped".into(),
                detail: reason.to_string(),
            });
            continue;
        }
        let outcome = match field.kind {
            "checkbox" => write_checkbox(
                bindings,
                form,
                &pages,
                field.name,
                wants_checked(field.value),
            ),
            "radio" => write_radio(bindings, form, &pages, field.name, field.value),
            "dropdown" => write_choice(bindings, form, &pages, field.name, field.value, false),
            "optionlist" => write_choice(bindings, form, &pages, field.name, field.value, true),
            _ => write_text(bindings, form, &pages, field.name, field.value),
        };
        let mut report = match outcome {
            WriteOutcome::Written => FieldReport {
                name: field.name.to_string(),
                status: "written".into(),
                detail: String::new(),
            },
            WriteOutcome::Changed(detail) => FieldReport {
                name: field.name.to_string(),
                status: "changed".into(),
                detail,
            },
            WriteOutcome::Skipped(detail) => FieldReport {
                name: field.name.to_string(),
                status: "skipped".into(),
                detail,
            },
        };
        if report.status != "skipped" && field.conflict {
            let note = format!(
                "another box with this name had a different answer; saved \"{}\"",
                field.value
            );
            report.detail = if report.detail.is_empty() {
                note
            } else {
                format!("{}; {}", report.detail, note)
            };
            report.status = "changed".into();
        }
        reports.push(report);
    }

    let saved = (|| {
        if !planned.is_empty() && reports.iter().all(|report| report.status == "skipped") {
            let summary = reports
                .iter()
                .map(|report| {
                    if report.detail.is_empty() {
                        report.name.clone()
                    } else {
                        format!("{} ({})", report.name, report.detail)
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            return Err(format!("Quill couldn't write those fields: {summary}"));
        }
        if matches!(mode, SaveMode::Flatten) {
            for page in &pages {
                if bindings.FPDFPage_Flatten(*page, FLAT_NORMALDISPLAY) == FLATTEN_FAIL {
                    return Err("Quill couldn't flatten this PDF.".into());
                }
            }
        }
        save_copy(bindings, document, !matches!(mode, SaveMode::Keep))
    })();
    close_pages(bindings, form, &pages);
    saved.map(|bytes| FilledForm {
        bytes,
        fields: reports,
    })
}

fn wants_checked(value: &str) -> bool {
    let trimmed = value.trim();
    radio_is_on(value) && trimmed != "0"
}

/// What the field held after a text write.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TextWrite {
    Written,
    /// PDFium kept a non-empty value that is not the one we asked for, such as a MaxLen truncation.
    Changed,
    Missed,
}

/// `\r\n`, `\r`, and `\n` are the same line break.
pub(crate) fn normalize_newlines(value: &str) -> String {
    let mut normalized = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            normalized.push('\n');
        } else {
            normalized.push(ch);
        }
    }
    normalized
}

/// A matching value was written. A shortened or otherwise altered value was still written.
/// An empty read-back of a requested value was not.
pub(crate) fn classify_text_write(requested: &str, actual: &str) -> TextWrite {
    let requested = normalize_newlines(requested);
    let actual = normalize_newlines(actual);
    if actual == requested {
        TextWrite::Written
    } else if actual.is_empty() {
        TextWrite::Missed
    } else {
        TextWrite::Changed
    }
}

/// True when `wanted` is one of the choice's names. Empty names and an empty request never match.
pub(crate) fn names_match(wanted: &str, names: &[&str]) -> bool {
    !wanted.is_empty() && names.iter().any(|name| !name.is_empty() && *name == wanted)
}

enum WriteOutcome {
    Written,
    Changed(String),
    Skipped(String),
}

struct WidgetHit {
    page_index: usize,
    annot_index: i32,
    /// Export value from the field. For a radio this is the Opt entry, or the appearance name when there is no Opt.
    export: String,
    /// Display label when the field has an Opt entry that differs from the export.
    label: String,
    /// Appearance name for a radio whose Opt array makes the on-state the control index ("0", "1", ...).
    appearance: String,
    checked: bool,
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
}

unsafe fn write_text(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    name: &str,
    value: &str,
) -> WriteOutcome {
    let hits = collect_widgets(bindings, form, pages, name, FORMFIELD_TEXT, false);
    if hits.is_empty() {
        return WriteOutcome::Skipped("couldn't find this field".into());
    }
    let mut written = 0usize;
    let mut changed = 0usize;
    let mut missed = 0usize;
    for hit in &hits {
        match replace_widget_text(bindings, form, pages, hit, value) {
            TextWrite::Written => written += 1,
            TextWrite::Changed => changed += 1,
            TextWrite::Missed => missed += 1,
        }
    }
    if written + changed == 0 {
        WriteOutcome::Skipped("couldn't edit this field".into())
    } else if missed > 0 {
        WriteOutcome::Changed("some copies of this field could not be updated".into())
    } else if changed > 0 {
        WriteOutcome::Changed("the field kept a different value".into())
    } else {
        WriteOutcome::Written
    }
}

unsafe fn write_checkbox(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    name: &str,
    checked: bool,
) -> WriteOutcome {
    let first = collect_widgets(bindings, form, pages, name, FORMFIELD_CHECKBOX, true);
    if first.is_empty() {
        return WriteOutcome::Skipped("couldn't find this field".into());
    }
    let limit = first.len();
    let mut clicks = 0usize;
    loop {
        let hits = collect_widgets(bindings, form, pages, name, FORMFIELD_CHECKBOX, true);
        let Some(hit) = hits.into_iter().find(|hit| hit.checked != checked) else {
            return WriteOutcome::Written;
        };
        if clicks >= limit {
            return WriteOutcome::Skipped("couldn't set this checkbox".into());
        }
        click_widget(bindings, form, pages, &hit);
        clicks += 1;
    }
}

unsafe fn write_radio(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    name: &str,
    value: &str,
) -> WriteOutcome {
    let hits = collect_widgets(bindings, form, pages, name, FORMFIELD_RADIOBUTTON, true);
    if hits.is_empty() {
        return WriteOutcome::Skipped("couldn't find this field".into());
    }
    if !radio_is_on(value) {
        return if hits.iter().any(|hit| hit.checked) {
            WriteOutcome::Skipped("this radio button can't be cleared".into())
        } else {
            WriteOutcome::Written
        };
    }
    // The caller may send the export value, the option label, or the appearance name.
    let Some(hit) = hits
        .into_iter()
        .find(|hit| names_match(value, &[&hit.export, &hit.label, &hit.appearance]))
    else {
        return WriteOutcome::Skipped("that choice isn't on the form".into());
    };
    if !hit.checked {
        click_widget(bindings, form, pages, &hit);
    }
    let after = collect_widgets(bindings, form, pages, name, FORMFIELD_RADIOBUTTON, true);
    if after.iter().any(|widget| {
        widget.checked && names_match(value, &[&widget.export, &widget.label, &widget.appearance])
    }) {
        WriteOutcome::Written
    } else {
        WriteOutcome::Skipped("couldn't select that choice".into())
    }
}

unsafe fn write_choice(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    name: &str,
    value: &str,
    list: bool,
) -> WriteOutcome {
    let field_type = if list {
        FORMFIELD_LISTBOX
    } else {
        FORMFIELD_COMBOBOX
    };
    let hits = collect_widgets(bindings, form, pages, name, field_type, false);
    let Some(hit) = hits.first() else {
        return WriteOutcome::Skipped("couldn't find this field".into());
    };
    let page = pages[hit.page_index];
    let annot = bindings.FPDFPage_GetAnnot(page, hit.annot_index);
    if annot.is_null() {
        return WriteOutcome::Skipped("couldn't find this field".into());
    }
    let count = bindings.FPDFAnnot_GetOptionCount(form, annot);
    if count < 0 {
        bindings.FPDFPage_CloseAnnot(annot);
        return WriteOutcome::Skipped("couldn't read the choices".into());
    }
    let mut labels = Vec::with_capacity(count as usize);
    let mut originally = Vec::new();
    for index in 0..count {
        labels.push(read_wide(|buffer, len| {
            bindings.FPDFAnnot_GetOptionLabel(form, annot, index, buffer, len)
        }));
        if bindings.is_true(bindings.FPDFAnnot_IsOptionSelected(form, annot, index)) {
            originally.push(index);
        }
    }
    let focused = bindings.FORM_SetFocusedAnnot(form, annot);
    bindings.FPDFPage_CloseAnnot(annot);
    if !bindings.is_true(focused) {
        return WriteOutcome::Skipped("couldn't edit this field".into());
    }
    if value.is_empty() {
        if list {
            for index in 0..count {
                let _ = bindings.FORM_SetIndexSelected(form, page, index, 0);
            }
        } else if !replace_focused(bindings, form, page, "") {
            let _ = bindings.FORM_ForceToKillFocus(form);
            return WriteOutcome::Skipped("couldn't clear this dropdown".into());
        }
        let _ = bindings.FORM_ForceToKillFocus(form);
        let now = field_value(bindings, form, pages, &hits[0]);
        if !now.trim().is_empty() {
            let detail = if list {
                "couldn't clear this list"
            } else {
                "couldn't clear this dropdown"
            };
            return WriteOutcome::Skipped(detail.into());
        }
        return WriteOutcome::Written;
    }
    // GetOptionLabel is the display. A one-string option uses that same text as its export.
    // A pair stores a different export, which selecting the option writes and we then read back.
    let mut selected = labels
        .iter()
        .position(|label| names_match(value, &[label.as_str()]))
        .map(|index| index as i32);
    if selected.is_none() {
        let original_value = field_value(bindings, form, pages, &hits[0]);
        let mut previous = original_value.clone();
        for index in 0..count {
            let picked = bindings.FORM_SetIndexSelected(form, page, index, 1);
            if !bindings.is_true(picked) {
                continue;
            }
            let export = field_value(bindings, form, pages, &hits[0]);
            // A failed selection can leave the previous export in place. Only trust a value this option wrote.
            let wrote_this = export != previous || originally.contains(&index);
            if wrote_this && names_match(value, &[labels[index as usize].as_str(), export.as_str()])
            {
                selected = Some(index);
                break;
            }
            previous = export;
        }
        if selected.is_none() {
            restore_choice(
                bindings,
                form,
                page,
                list,
                count,
                &originally,
                &original_value,
            );
            let _ = bindings.FORM_ForceToKillFocus(form);
            return WriteOutcome::Skipped("that choice isn't on the form".into());
        }
    }
    let Some(index) = selected else {
        let _ = bindings.FORM_ForceToKillFocus(form);
        return WriteOutcome::Skipped("that choice isn't on the form".into());
    };
    let ok = bindings.FORM_SetIndexSelected(form, page, index, 1);
    let _ = bindings.FORM_ForceToKillFocus(form);
    let annot_index = hits[0].annot_index;
    let page_index = hits[0].page_index;
    if bindings.is_true(ok)
        && option_is_selected(bindings, form, pages, page_index, annot_index, index)
    {
        WriteOutcome::Written
    } else {
        WriteOutcome::Skipped("couldn't select that choice".into())
    }
}

unsafe fn collect_widgets(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    name: &str,
    field_type: c_int,
    read_state: bool,
) -> Vec<WidgetHit> {
    let mut hits = Vec::new();
    for (page_index, page) in pages.iter().enumerate() {
        let count = bindings.FPDFPage_GetAnnotCount(*page);
        for annot_index in 0..count {
            let annot = bindings.FPDFPage_GetAnnot(*page, annot_index);
            if annot.is_null() {
                continue;
            }
            if bindings.FPDFAnnot_GetSubtype(annot) != ANNOT_WIDGET {
                bindings.FPDFPage_CloseAnnot(annot);
                continue;
            }
            let actual = bindings.FPDFAnnot_GetFormFieldType(form, annot);
            if actual != field_type && actual >= 0 {
                bindings.FPDFPage_CloseAnnot(annot);
                continue;
            }
            let found = read_wide(|buffer, len| {
                bindings.FPDFAnnot_GetFormFieldName(form, annot, buffer, len)
            });
            if found != name {
                bindings.FPDFPage_CloseAnnot(annot);
                continue;
            }
            let mut rect = FS_RECTF {
                left: 0.0,
                top: 0.0,
                right: 0.0,
                bottom: 0.0,
            };
            let _ = bindings.FPDFAnnot_GetRect(annot, &mut rect);
            let export = if read_state {
                read_wide(|buffer, len| {
                    bindings.FPDFAnnot_GetFormFieldExportValue(form, annot, buffer, len)
                })
            } else {
                String::new()
            };
            let (label, appearance) = if field_type == FORMFIELD_RADIOBUTTON {
                radio_option_names(bindings, form, annot)
            } else {
                (String::new(), String::new())
            };
            let checked = read_state && bindings.is_true(bindings.FPDFAnnot_IsChecked(form, annot));
            hits.push(WidgetHit {
                page_index,
                annot_index,
                export,
                label,
                appearance,
                checked,
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
            });
            bindings.FPDFPage_CloseAnnot(annot);
        }
    }
    hits
}

unsafe fn replace_widget_text(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    hit: &WidgetHit,
    value: &str,
) -> TextWrite {
    let page = pages[hit.page_index];
    let annot = bindings.FPDFPage_GetAnnot(page, hit.annot_index);
    if annot.is_null() {
        return TextWrite::Missed;
    }
    let focused = bindings.FORM_SetFocusedAnnot(form, annot);
    bindings.FPDFPage_CloseAnnot(annot);
    if !bindings.is_true(focused) {
        return TextWrite::Missed;
    }
    if !replace_focused(bindings, form, page, value) {
        let _ = bindings.FORM_ForceToKillFocus(form);
        return TextWrite::Missed;
    }
    let _ = bindings.FORM_ForceToKillFocus(form);
    let actual = field_value(bindings, form, pages, hit);
    classify_text_write(value, &actual)
}

unsafe fn replace_focused(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    page: FPDF_PAGE,
    value: &str,
) -> bool {
    let _ = bindings.FORM_SelectAllText(form, page);
    let wide = wide_string(value);
    bindings.FORM_ReplaceSelection(form, page, wide.as_ptr() as FPDF_WIDESTRING);
    true
}

unsafe fn click_widget(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    hit: &WidgetHit,
) {
    let page = pages[hit.page_index];
    let x = f64::from(hit.left + hit.right) / 2.0;
    let y = f64::from(hit.top + hit.bottom) / 2.0;
    let _ = bindings.FORM_OnLButtonDown(form, page, 0, x, y);
    let _ = bindings.FORM_OnLButtonUp(form, page, 0, x, y);
    let _ = bindings.FORM_ForceToKillFocus(form);
}

/// When a radio has an Opt array, the export and the label can differ, and the appearance name is the control index.
/// Without Opt, the export value is already the appearance name.
unsafe fn radio_option_names(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    annot: FPDF_ANNOTATION,
) -> (String, String) {
    let index = bindings.FPDFAnnot_GetFormControlIndex(form, annot);
    if index < 0 {
        return (String::new(), String::new());
    }
    let count = bindings.FPDFAnnot_GetOptionCount(form, annot);
    if count < 0 || index >= count {
        return (String::new(), String::new());
    }
    let label =
        read_wide(|buffer, len| bindings.FPDFAnnot_GetOptionLabel(form, annot, index, buffer, len));
    (label, index.to_string())
}

unsafe fn restore_choice(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    page: FPDF_PAGE,
    list: bool,
    count: c_int,
    originally: &[i32],
    original_value: &str,
) {
    if list {
        for index in 0..count {
            let on = if originally.contains(&index) { 1 } else { 0 };
            let _ = bindings.FORM_SetIndexSelected(form, page, index, on);
        }
        return;
    }
    if let Some(&index) = originally.first() {
        let _ = bindings.FORM_SetIndexSelected(form, page, index, 1);
        return;
    }
    let _ = replace_focused(bindings, form, page, original_value);
}

unsafe fn option_is_selected(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    page_index: usize,
    annot_index: i32,
    index: c_int,
) -> bool {
    let page = pages[page_index];
    let annot = bindings.FPDFPage_GetAnnot(page, annot_index);
    if annot.is_null() {
        return false;
    }
    let selected = bindings.is_true(bindings.FPDFAnnot_IsOptionSelected(form, annot, index));
    bindings.FPDFPage_CloseAnnot(annot);
    selected
}

unsafe fn field_value(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
    hit: &WidgetHit,
) -> String {
    let page = pages[hit.page_index];
    let annot = bindings.FPDFPage_GetAnnot(page, hit.annot_index);
    if annot.is_null() {
        return String::new();
    }
    let value =
        read_wide(|buffer, len| bindings.FPDFAnnot_GetFormFieldValue(form, annot, buffer, len));
    bindings.FPDFPage_CloseAnnot(annot);
    value
}

unsafe fn read_wide(mut load: impl FnMut(*mut FPDF_WCHAR, c_ulong) -> c_ulong) -> String {
    let length = load(ptr::null_mut(), 0);
    if length <= 2 {
        return String::new();
    }
    let mut buffer = vec![0u8; length as usize];
    let written = load(buffer.as_mut_ptr() as *mut FPDF_WCHAR, length);
    if written == 0 {
        return String::new();
    }
    let units: Vec<u16> = buffer
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .take_while(|unit| *unit != 0)
        .collect();
    String::from_utf16_lossy(&units)
}

unsafe fn close_pages(
    bindings: &dyn PdfiumLibraryBindings,
    form: FPDF_FORMHANDLE,
    pages: &[FPDF_PAGE],
) {
    for page in pages.iter().rev() {
        bindings.FORM_OnBeforeClosePage(*page, form);
        bindings.FPDF_ClosePage(*page);
    }
}

unsafe fn save_copy(
    bindings: &dyn PdfiumLibraryBindings,
    document: FPDF_DOCUMENT,
    remove_security: bool,
) -> Result<Vec<u8>, String> {
    let mut cursor = io::Cursor::new(Vec::new());
    let mut writer = FileWriter {
        version: 1,
        write_block: Some(write_block),
        output: &mut cursor,
    };
    // 3 is FPDF_REMOVE_SECURITY. 0 keeps the owner lock.
    let flags = if remove_security { 3 } else { 0 };
    let ok = bindings.FPDF_SaveAsCopy(document, writer.as_file_write(), flags);
    if !bindings.is_true(ok) {
        let code = bindings.FPDF_GetLastError() as u64;
        let detail = if code == 0 {
            String::new()
        } else {
            format!(" ({code})")
        };
        return Err(format!("Quill couldn't save this locked PDF{detail}."));
    }
    cursor
        .flush()
        .map_err(|err| format!("Quill couldn't save this locked PDF ({err})."))?;
    let bytes = cursor.into_inner();
    if bytes.len() < 8 || &bytes[..4] != b"%PDF" {
        return Err("Quill couldn't save this locked PDF.".into());
    }
    Ok(bytes)
}

fn wide_string(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

#[repr(C)]
struct FileWriter<'a> {
    version: c_int,
    write_block: Option<unsafe extern "C" fn(*mut FileWriter, *const c_void, c_ulong) -> c_int>,
    output: &'a mut io::Cursor<Vec<u8>>,
}

impl<'a> FileWriter<'a> {
    fn as_file_write(&mut self) -> *mut FPDF_FILEWRITE {
        self as *mut FileWriter as *mut FPDF_FILEWRITE
    }
}

unsafe extern "C" fn write_block(
    writer: *mut FileWriter,
    data: *const c_void,
    size: c_ulong,
) -> c_int {
    if writer.is_null() || data.is_null() {
        return 0;
    }
    let slice = std::slice::from_raw_parts(data as *const u8, size as usize);
    match (*writer).output.write_all(slice) {
        Ok(()) => 1,
        Err(_) => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        classify_text_write, names_match, normalize_newlines, plan_writes, FieldWrite, TextWrite,
    };

    fn fields<'a>(rows: &'a [(&'a str, &'a str, &'a str)]) -> Vec<FieldWrite<'a>> {
        rows.iter()
            .map(|(name, kind, value)| FieldWrite { name, kind, value })
            .collect()
    }

    #[test]
    fn same_name_widgets_keep_a_later_different_answer() {
        let input = fields(&[
            ("City", "text", "Ada"),
            ("City", "text", "Bea"),
            ("Agree", "checkbox", "Yes"),
            ("Agree", "checkbox", "Yes"),
        ]);
        let planned = plan_writes(&input);
        assert_eq!(planned.len(), 2);
        assert_eq!(planned[0].name, "City");
        assert_eq!(planned[0].value, "Bea");
        assert!(planned[0].conflict);
        assert!(planned[0].unsupported.is_none());
        assert!(!planned[1].conflict);
        assert_eq!(planned[1].value, "Yes");
    }

    #[test]
    fn unsupported_fields_are_reported_instead_of_written_as_text() {
        let input = fields(&[
            ("Plan", "radio", "Yearly"),
            ("Sign", "signature", ""),
            ("Go", "pushbutton", ""),
            ("", "text", "Ada"),
            ("Other", "button", "1"),
        ]);
        let planned = plan_writes(&input);
        assert!(planned[0].unsupported.is_none(), "radio buttons are filled");
        assert_eq!(planned[1].unsupported, Some("signatures can't be filled"));
        assert_eq!(planned[2].unsupported, Some("buttons can't be filled"));
        assert_eq!(planned[3].name, "Unnamed field");
        assert_eq!(planned[3].unsupported, Some("this field has no name"));
        assert_eq!(
            planned[4].unsupported,
            Some("this field type isn't supported")
        );
    }

    #[test]
    fn a_radio_group_keeps_the_real_choice_and_ignores_off_siblings() {
        let input = fields(&[
            ("Plan", "radio", "Off"),
            ("Plan", "radio", "0"),
            ("Plan", "radio", "Off"),
        ]);
        let planned = plan_writes(&input);
        assert_eq!(planned.len(), 1);
        assert_eq!(planned[0].value, "0");
        assert!(!planned[0].conflict);

        let conflict = fields(&[
            ("Plan", "radio", "0"),
            ("Plan", "radio", "Off"),
            ("Plan", "radio", "1"),
        ]);
        let planned = plan_writes(&conflict);
        assert_eq!(planned[0].value, "1");
        assert!(planned[0].conflict);
    }

    #[test]
    fn a_text_write_accepts_any_line_ending_and_keeps_a_truncated_value() {
        assert_eq!(classify_text_write("Ada", "Ada"), TextWrite::Written);
        assert_eq!(classify_text_write("0", "0"), TextWrite::Written);
        assert_eq!(
            classify_text_write("Ada\r\nBee", "Ada\nBee"),
            TextWrite::Written
        );
        assert_eq!(
            classify_text_write("Ada\rBee", "Ada\nBee"),
            TextWrite::Written
        );
        assert_eq!(normalize_newlines("A\r\nB\rC\nD"), "A\nB\nC\nD");
        assert_eq!(classify_text_write("Hello", "Hel"), TextWrite::Changed);
        assert_eq!(classify_text_write("Ada", "Bea"), TextWrite::Changed);
        assert_eq!(classify_text_write("Ada", ""), TextWrite::Missed);
        assert_eq!(classify_text_write("", ""), TextWrite::Written);
    }

    #[test]
    fn a_choice_matches_either_its_export_or_its_label() {
        assert!(names_match("Blue", &["b", "Blue", ""]));
        assert!(names_match("b", &["b", "Blue", ""]));
        assert!(names_match("0", &["Monthly", "Monthly", "0"]));
        assert!(names_match("Monthly", &["Monthly", "", "0"]));
        assert!(!names_match("Yearly", &["Monthly", "", "0"]));
        assert!(!names_match("", &["Monthly", "", "0"]));
        assert!(!names_match("0", &["Yes", "", ""]));
    }

    #[test]
    fn a_checkbox_is_not_treated_as_text_when_a_text_field_shares_nothing() {
        let input = fields(&[("Agree", "checkbox", "Off"), ("City", "dropdown", "Blue")]);
        let planned = plan_writes(&input);
        assert_eq!(planned[0].kind, "checkbox");
        assert_eq!(planned[1].kind, "dropdown");
        assert!(planned.iter().all(|field| field.unsupported.is_none()));
    }
}
