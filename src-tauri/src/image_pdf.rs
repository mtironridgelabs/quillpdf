//! JPG and PNG pages. JPEG bytes are embedded as-is. PNG pixels are decoded
//! to a bitmap first. The webview never picks these paths; the shell does.

use std::io::{Cursor, Read, Write};
use std::os::raw::{c_double, c_int, c_ulong, c_void};
use std::path::{Path, PathBuf};
use std::ptr;

use pdfium_render::prelude::*;

use crate::pdfium_fill::with_pdfium;

const MAX_IMAGE_BYTES: usize = 256 * 1024 * 1024;
/// Uncompressed BGRA stays inside the same ceiling as a PDF Quill will hold.
const MAX_PIXELS: u64 = (256 * 1024 * 1024) / 4;
const LETTER_SHORT: f64 = 612.0;
const LETTER_LONG: f64 = 792.0;
const MAX_PAGE_POINTS: f64 = 14400.0;
const DEFAULT_DPI: f64 = 72.0;
/// PDFium bitmap format. 4 is BGRA.
const BITMAP_BGRA: c_int = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImageKind {
    Jpeg,
    Png,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ImageInfo {
    pub width: u32,
    pub height: u32,
    pub dpi_x: f64,
    pub dpi_y: f64,
    /// EXIF orientation, 1 through 8. 1 is upright.
    pub orientation: u16,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PageSizeMode {
    Letter,
    Image,
    Match { width: f64, height: f64 },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlacedPage {
    pub page_width: f64,
    pub page_height: f64,
    /// Maps the image's unit square onto the page. PDF's origin is the bottom left.
    pub matrix: [f64; 6],
}

pub struct ImageFile {
    pub name: String,
    pub kind: ImageKind,
    pub bytes: Vec<u8>,
}

pub fn image_too_big_message() -> String {
    "This image is larger than 256 MB, which is as much as Quill will handle.".to_string()
}

pub fn image_kind(path: &Path) -> Option<ImageKind> {
    let ext = path.extension()?.to_str()?;
    if ext.eq_ignore_ascii_case("jpg") || ext.eq_ignore_ascii_case("jpeg") {
        Some(ImageKind::Jpeg)
    } else if ext.eq_ignore_ascii_case("png") {
        Some(ImageKind::Png)
    } else {
        None
    }
}

/// JPG and PNG files from one drop, in the order they were dropped.
/// HEIC and every other type are left out. A missing file is left out.
/// The same path twice stays twice, because each one is a page.
pub fn accepted_image_paths(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut accepted = Vec::new();
    for path in paths {
        if image_kind(path).is_none() {
            continue;
        }
        let Ok(canonical) = path.canonicalize() else {
            continue;
        };
        if canonical.is_file() {
            accepted.push(canonical);
        }
    }
    accepted
}

pub fn page_size_mode(
    mode: &str,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<PageSizeMode, String> {
    match mode {
        "letter" => Ok(PageSizeMode::Letter),
        "image" => Ok(PageSizeMode::Image),
        "match" => {
            let width = finite_page(width)?;
            let height = finite_page(height)?;
            Ok(PageSizeMode::Match { width, height })
        }
        _ => Err("Quill couldn't read the page size.".into()),
    }
}

fn finite_page(value: Option<f64>) -> Result<f64, String> {
    match value {
        Some(value) if value.is_finite() && value > 0.0 => Ok(value),
        _ => Err("Quill couldn't read the page size.".into()),
    }
}

/// Read a file and stop once it passes the cap. The type is checked on the bytes.
pub fn read_image_file(path: &Path) -> Result<Vec<u8>, String> {
    read_image_bounded(path, MAX_IMAGE_BYTES)
}

fn read_image_bounded(path: &Path, cap: usize) -> Result<Vec<u8>, String> {
    let file = fs_open(path)?;
    let reported = file
        .metadata()
        .map_err(|_| format!("Quill couldn't read {}.", display_name(path)))?
        .len();
    if reported == 0 {
        return Err(format!("Quill couldn't read {}.", display_name(path)));
    }
    if reported > cap as u64 {
        return Err(image_too_big_message());
    }
    let mut limited = file.take(cap as u64 + 1);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .map_err(|_| format!("Quill couldn't read {}.", display_name(path)))?;
    if bytes.is_empty() {
        return Err(format!("Quill couldn't read {}.", display_name(path)));
    }
    if bytes.len() > cap {
        return Err(image_too_big_message());
    }
    Ok(bytes)
}

fn fs_open(path: &Path) -> Result<std::fs::File, String> {
    std::fs::File::open(path).map_err(|_| format!("Quill couldn't read {}.", display_name(path)))
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("that image")
        .to_string()
}

pub fn inspect_image(kind: ImageKind, bytes: &[u8]) -> Result<ImageInfo, String> {
    match kind {
        ImageKind::Jpeg => jpeg_info(bytes).ok_or_else(|| "Quill couldn't read that image.".into()),
        ImageKind::Png => png_info(bytes).map(|(info, _)| info),
    }
}

/// Decode a PNG to BGRA. The header and the pixels have to agree.
pub fn decode_png(bytes: &[u8]) -> Result<(ImageInfo, Vec<u8>), String> {
    png_info(bytes)
}

pub fn place_image(info: ImageInfo, mode: &PageSizeMode) -> Result<PlacedPage, String> {
    if info.width == 0 || info.height == 0 {
        return Err("Quill couldn't read that image.".into());
    }
    let (pixels_w, pixels_h, dpi_x, dpi_y) = displayed_pixels(info);
    let (page_width, page_height, rect) = match mode {
        PageSizeMode::Letter => {
            let (page_width, page_height) = letter_page(pixels_w, pixels_h);
            let rect = fit_rect(page_width, page_height, pixels_w, pixels_h);
            (page_width, page_height, rect)
        }
        PageSizeMode::Image => {
            let mut page_width = pixels_w as f64 * 72.0 / dpi_x;
            let mut page_height = pixels_h as f64 * 72.0 / dpi_y;
            clamp_page(&mut page_width, &mut page_height);
            (page_width, page_height, (0.0, 0.0, page_width, page_height))
        }
        PageSizeMode::Match { width, height } => {
            let (mut page_width, mut page_height) = match_page(*width, *height, pixels_w, pixels_h);
            clamp_page(&mut page_width, &mut page_height);
            let rect = fit_rect(page_width, page_height, pixels_w, pixels_h);
            (page_width, page_height, rect)
        }
    };
    let (x, y, w, h) = rect;
    Ok(PlacedPage {
        page_width,
        page_height,
        matrix: placement_matrix(info.orientation, x, y, w, h),
    })
}

fn displayed_pixels(info: ImageInfo) -> (u32, u32, f64, f64) {
    let swap = matches!(info.orientation, 5 | 6 | 7 | 8);
    if swap {
        (
            info.height,
            info.width,
            sane_dpi(info.dpi_y),
            sane_dpi(info.dpi_x),
        )
    } else {
        (
            info.width,
            info.height,
            sane_dpi(info.dpi_x),
            sane_dpi(info.dpi_y),
        )
    }
}

fn sane_dpi(dpi: f64) -> f64 {
    if dpi.is_finite() && (1.0..=9600.0).contains(&dpi) {
        dpi
    } else {
        DEFAULT_DPI
    }
}

fn letter_page(width: u32, height: u32) -> (f64, f64) {
    if width > height {
        (LETTER_LONG, LETTER_SHORT)
    } else {
        (LETTER_SHORT, LETTER_LONG)
    }
}

fn match_page(width: f64, height: f64, pixels_w: u32, pixels_h: u32) -> (f64, f64) {
    let image_landscape = pixels_w > pixels_h;
    let page_landscape = width > height;
    if image_landscape != page_landscape {
        (height, width)
    } else {
        (width, height)
    }
}

fn clamp_page(width: &mut f64, height: &mut f64) {
    if !width.is_finite() || *width <= 0.0 {
        *width = 1.0;
    }
    if !height.is_finite() || *height <= 0.0 {
        *height = 1.0;
    }
    let scale = (MAX_PAGE_POINTS / *width)
        .min(MAX_PAGE_POINTS / *height)
        .min(1.0);
    *width = (*width * scale).max(1.0);
    *height = (*height * scale).max(1.0);
}

fn fit_rect(page_w: f64, page_h: f64, pixels_w: u32, pixels_h: u32) -> (f64, f64, f64, f64) {
    let scale = (page_w / pixels_w as f64).min(page_h / pixels_h as f64);
    let width = pixels_w as f64 * scale;
    let height = pixels_h as f64 * scale;
    let x = (page_w - width) / 2.0;
    let y = (page_h - height) / 2.0;
    (x, y, width, height)
}

/// EXIF orientation, applied as a PDF transform so a JPEG is not recompressed.
fn placement_matrix(orientation: u16, x: f64, y: f64, w: f64, h: f64) -> [f64; 6] {
    match orientation {
        2 => [-w, 0.0, 0.0, h, x + w, y],
        3 => [-w, 0.0, 0.0, -h, x + w, y + h],
        4 => [w, 0.0, 0.0, -h, x, y + h],
        5 => [0.0, -h, -w, 0.0, x + w, y + h],
        6 => [0.0, -h, w, 0.0, x, y + h],
        7 => [0.0, h, w, 0.0, x, y],
        8 => [0.0, h, -w, 0.0, x + w, y],
        _ => [w, 0.0, 0.0, h, x, y],
    }
}

pub fn images_to_pdf(
    library: &Path,
    images: &[ImageFile],
    mode: &PageSizeMode,
) -> Result<Vec<u8>, String> {
    if images.is_empty() {
        return Err("Quill couldn't read those images.".into());
    }
    let mut ready = Vec::with_capacity(images.len());
    for image in images {
        ready.push(prepare_image(image)?);
    }
    with_pdfium(library, |pdfium| unsafe {
        write_image_pdf(pdfium.bindings(), &ready, mode)
    })
}

struct ReadyImage {
    name: String,
    info: ImageInfo,
    kind: ImageKind,
    bytes: Vec<u8>,
    bgra: Option<Vec<u8>>,
}

fn prepare_image(image: &ImageFile) -> Result<ReadyImage, String> {
    let (info, bgra) = match image.kind {
        ImageKind::Jpeg => (
            jpeg_info(&image.bytes).ok_or_else(|| could_not_read(&image.name))?,
            None,
        ),
        ImageKind::Png => {
            let (info, pixels) = png_info(&image.bytes).map_err(|_| could_not_read(&image.name))?;
            (info, Some(pixels))
        }
    };
    if info.width == 0 || info.height == 0 {
        return Err(could_not_read(&image.name));
    }
    let pixels = info.width as u64 * info.height as u64;
    if pixels == 0 || pixels > MAX_PIXELS {
        return Err(image_too_big_message());
    }
    Ok(ReadyImage {
        name: image.name.clone(),
        info,
        kind: image.kind,
        bytes: image.bytes.clone(),
        bgra,
    })
}

fn could_not_read(name: &str) -> String {
    let name = name.trim();
    if name.is_empty() {
        "Quill couldn't read that image.".to_string()
    } else {
        format!("Quill couldn't read {name}.")
    }
}

unsafe fn write_image_pdf(
    bindings: &dyn PdfiumLibraryBindings,
    images: &[ReadyImage],
    mode: &PageSizeMode,
) -> Result<Vec<u8>, String> {
    let document = bindings.FPDF_CreateNewDocument();
    if document.is_null() {
        return Err("Quill couldn't make a PDF from those images.".into());
    }
    let mut pages: Vec<FPDF_PAGE> = Vec::new();
    let result = (|| {
        for (index, image) in images.iter().enumerate() {
            let placed = place_image(image.info, mode).map_err(|_| could_not_read(&image.name))?;
            let page = bindings.FPDFPage_New(
                document,
                index as c_int,
                placed.page_width as c_double,
                placed.page_height as c_double,
            );
            if page.is_null() {
                return Err("Quill couldn't make a PDF from those images.".into());
            }
            pages.push(page);
            if let Err(err) = place_on_page(bindings, document, page, image, placed) {
                return Err(err);
            }
            let generated = bindings.FPDFPage_GenerateContent(page);
            if !bindings.is_true(generated) {
                return Err(could_not_read(&image.name));
            }
        }
        save_new_pdf(bindings, document)
    })();
    for page in pages.iter().rev() {
        bindings.FPDF_ClosePage(*page);
    }
    bindings.FPDF_CloseDocument(document);
    result
}

unsafe fn place_on_page(
    bindings: &dyn PdfiumLibraryBindings,
    document: FPDF_DOCUMENT,
    page: FPDF_PAGE,
    image: &ReadyImage,
    placed: PlacedPage,
) -> Result<(), String> {
    let object = bindings.FPDFPageObj_NewImageObj(document);
    if object.is_null() {
        return Err(could_not_read(&image.name));
    }
    let loaded = match image.kind {
        ImageKind::Jpeg => {
            load_jpeg(bindings, page, object, &image.bytes).map_err(|_| could_not_read(&image.name))
        }
        ImageKind::Png => load_png(bindings, page, object, image),
    };
    if let Err(err) = loaded {
        bindings.FPDFPageObj_Destroy(object);
        return Err(err);
    }
    let [a, b, c, d, e, f] = placed.matrix;
    let matrix = FS_MATRIX {
        a: a as f32,
        b: b as f32,
        c: c as f32,
        d: d as f32,
        e: e as f32,
        f: f as f32,
    };
    let moved = bindings.FPDFPageObj_SetMatrix(object, &matrix);
    if !bindings.is_true(moved) {
        bindings.FPDFPageObj_Destroy(object);
        return Err(could_not_read(&image.name));
    }
    let inserted = bindings.FPDFPage_InsertObject(page, object);
    if !bindings.is_true(inserted) {
        bindings.FPDFPageObj_Destroy(object);
        return Err(could_not_read(&image.name));
    }
    Ok(())
}

/// The JPEG stream is stored with DCTDecode. PDFium does not recompress it.
///
/// `m_Param` points at this struct, and the struct is also the `FPDF_FILEACCESS`
/// PDFium is given. Either pointer PDFium passes back is the same object.
unsafe fn load_jpeg(
    bindings: &dyn PdfiumLibraryBindings,
    _page: FPDF_PAGE,
    object: FPDF_PAGEOBJECT,
    bytes: &[u8],
) -> Result<(), String> {
    let mut access = JpegAccess {
        file_len: bytes.len() as c_ulong,
        get_block: Some(read_jpeg_block),
        param: ptr::null_mut(),
        bytes: bytes.as_ptr(),
        len: bytes.len(),
    };
    access.param = &mut access;
    let ok = bindings.FPDFImageObj_LoadJpegFileInline(
        ptr::null_mut(),
        0,
        object,
        &mut access as *mut JpegAccess as *mut FPDF_FILEACCESS,
    );
    if bindings.is_true(ok) {
        Ok(())
    } else {
        Err("Quill couldn't read that image.".into())
    }
}

#[repr(C)]
struct JpegAccess {
    file_len: c_ulong,
    get_block: Option<unsafe extern "C" fn(*mut JpegAccess, c_ulong, *mut u8, c_ulong) -> c_int>,
    param: *mut JpegAccess,
    bytes: *const u8,
    len: usize,
}

unsafe extern "C" fn read_jpeg_block(
    access: *mut JpegAccess,
    position: c_ulong,
    buffer: *mut u8,
    size: c_ulong,
) -> c_int {
    if access.is_null() || buffer.is_null() {
        return 0;
    }
    let access = &*access;
    let start = position as usize;
    let len = size as usize;
    let Some(end) = start.checked_add(len) else {
        return 0;
    };
    if access.bytes.is_null() || end > access.len {
        return 0;
    }
    ptr::copy_nonoverlapping(access.bytes.add(start), buffer, len);
    1
}

unsafe fn load_png(
    bindings: &dyn PdfiumLibraryBindings,
    page: FPDF_PAGE,
    object: FPDF_PAGEOBJECT,
    image: &ReadyImage,
) -> Result<(), String> {
    let pixels = image
        .bgra
        .as_deref()
        .ok_or_else(|| could_not_read(&image.name))?;
    let width = image.info.width as c_int;
    let height = image.info.height as c_int;
    let stride = width.saturating_mul(4);
    if stride <= 0 || pixels.len() < (stride as usize) * (height as usize) {
        return Err(could_not_read(&image.name));
    }
    let bitmap = bindings.FPDFBitmap_CreateEx(
        width,
        height,
        BITMAP_BGRA,
        pixels.as_ptr() as *mut c_void,
        stride,
    );
    if bitmap.is_null() {
        return Err(could_not_read(&image.name));
    }
    let mut page_slot = page;
    let ok = bindings.FPDFImageObj_SetBitmap(&mut page_slot, 1, object, bitmap);
    bindings.FPDFBitmap_Destroy(bitmap);
    if bindings.is_true(ok) {
        Ok(())
    } else {
        Err(could_not_read(&image.name))
    }
}

unsafe fn save_new_pdf(
    bindings: &dyn PdfiumLibraryBindings,
    document: FPDF_DOCUMENT,
) -> Result<Vec<u8>, String> {
    let mut cursor = Cursor::new(Vec::new());
    let mut writer = FileWriter {
        version: 1,
        write_block: Some(write_block),
        output: &mut cursor,
    };
    let ok = bindings.FPDF_SaveAsCopy(document, writer.as_file_write(), 0);
    if !bindings.is_true(ok) {
        return Err("Quill couldn't make a PDF from those images.".into());
    }
    cursor
        .flush()
        .map_err(|_| "Quill couldn't make a PDF from those images.".to_string())?;
    let bytes = cursor.into_inner();
    if bytes.len() < 8 || &bytes[..4] != b"%PDF" {
        return Err("Quill couldn't make a PDF from those images.".into());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(image_too_big_message());
    }
    Ok(bytes)
}

#[repr(C)]
struct FileWriter<'a> {
    version: c_int,
    write_block: Option<unsafe extern "C" fn(*mut FileWriter, *const c_void, c_ulong) -> c_int>,
    output: &'a mut Cursor<Vec<u8>>,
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

fn jpeg_info(bytes: &[u8]) -> Option<ImageInfo> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 || bytes[2] != 0xFF {
        return None;
    }
    let mut index = 2;
    let mut width = None;
    let mut height = None;
    let mut dpi_x = 0.0;
    let mut dpi_y = 0.0;
    let mut orientation = 1u16;
    while index + 3 < bytes.len() {
        if bytes[index] != 0xFF {
            break;
        }
        while index < bytes.len() && bytes[index] == 0xFF {
            index += 1;
        }
        if index >= bytes.len() {
            break;
        }
        let marker = bytes[index];
        index += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if index + 1 >= bytes.len() {
            break;
        }
        let len = u16::from_be_bytes([bytes[index], bytes[index + 1]]) as usize;
        if len < 2 || index + len > bytes.len() {
            break;
        }
        let payload = &bytes[index + 2..index + len];
        match marker {
            0xE0 => {
                if let Some((x, y)) = jfif_dpi(payload) {
                    dpi_x = x;
                    dpi_y = y;
                }
            }
            0xE1 => read_exif(payload, &mut dpi_x, &mut dpi_y, &mut orientation),
            0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE
            | 0xCF => {
                if payload.len() >= 5 {
                    height = Some(u16::from_be_bytes([payload[1], payload[2]]) as u32);
                    width = Some(u16::from_be_bytes([payload[3], payload[4]]) as u32);
                }
            }
            _ => {}
        }
        index += len;
    }
    let width = width?;
    let height = height?;
    if width == 0 || height == 0 {
        return None;
    }
    if (width as u64) * (height as u64) > MAX_PIXELS {
        return None;
    }
    Some(ImageInfo {
        width,
        height,
        dpi_x,
        dpi_y,
        orientation,
    })
}

fn jfif_dpi(payload: &[u8]) -> Option<(f64, f64)> {
    if payload.len() < 12 || &payload[..5] != b"JFIF\0" {
        return None;
    }
    let units = payload[7];
    let x = u16::from_be_bytes([payload[8], payload[9]]) as f64;
    let y = u16::from_be_bytes([payload[10], payload[11]]) as f64;
    if x <= 0.0 || y <= 0.0 {
        return None;
    }
    match units {
        1 => Some((x, y)),
        2 => Some((x * 2.54, y * 2.54)),
        _ => None,
    }
}

fn read_exif(payload: &[u8], dpi_x: &mut f64, dpi_y: &mut f64, orientation: &mut u16) {
    if payload.len() < 14 || &payload[..6] != b"Exif\0\0" {
        return;
    }
    let tiff = &payload[6..];
    let le = match tiff.get(..2) {
        Some(b"II") => true,
        Some(b"MM") => false,
        _ => return,
    };
    if read_u16(tiff, 2, le) != Some(42) {
        return;
    }
    let Some(offset) = read_u32(tiff, 4, le) else {
        return;
    };
    let Some(entries) = read_u16(tiff, offset as usize, le) else {
        return;
    };
    let mut x_ratio = None;
    let mut y_ratio = None;
    let mut unit = 2u16;
    for entry in 0..entries as usize {
        let at = offset as usize + 2 + entry * 12;
        let Some(tag) = read_u16(tiff, at, le) else {
            return;
        };
        let Some(kind) = read_u16(tiff, at + 2, le) else {
            return;
        };
        let Some(count) = read_u32(tiff, at + 4, le) else {
            return;
        };
        match tag {
            0x0112 if kind == 3 && count == 1 => {
                if let Some(value) = read_u16(tiff, at + 8, le) {
                    if (1..=8).contains(&value) {
                        *orientation = value;
                    }
                }
            }
            0x011A if kind == 5 && count == 1 => {
                x_ratio = rational(tiff, at + 8, le);
            }
            0x011B if kind == 5 && count == 1 => {
                y_ratio = rational(tiff, at + 8, le);
            }
            0x0128 if kind == 3 && count == 1 => {
                if let Some(value) = read_u16(tiff, at + 8, le) {
                    unit = value;
                }
            }
            _ => {}
        }
    }
    if let (Some(x), Some(y)) = (x_ratio, y_ratio) {
        let (x, y) = match unit {
            2 => (x, y),
            3 => (x * 2.54, y * 2.54),
            _ => return,
        };
        if x > 0.0 && y > 0.0 {
            *dpi_x = x;
            *dpi_y = y;
        }
    }
}

fn rational(tiff: &[u8], value_at: usize, le: bool) -> Option<f64> {
    let offset = read_u32(tiff, value_at, le)? as usize;
    let numerator = read_u32(tiff, offset, le)? as f64;
    let denominator = read_u32(tiff, offset + 4, le)? as f64;
    if denominator == 0.0 {
        None
    } else {
        Some(numerator / denominator)
    }
}

fn read_u16(bytes: &[u8], at: usize, le: bool) -> Option<u16> {
    let pair = bytes.get(at..at + 2)?;
    Some(if le {
        u16::from_le_bytes([pair[0], pair[1]])
    } else {
        u16::from_be_bytes([pair[0], pair[1]])
    })
}

fn read_u32(bytes: &[u8], at: usize, le: bool) -> Option<u32> {
    let quad = bytes.get(at..at + 4)?;
    Some(if le {
        u32::from_le_bytes([quad[0], quad[1], quad[2], quad[3]])
    } else {
        u32::from_be_bytes([quad[0], quad[1], quad[2], quad[3]])
    })
}

fn png_info(bytes: &[u8]) -> Result<(ImageInfo, Vec<u8>), String> {
    if !is_png(bytes) {
        return Err("Quill couldn't read that image.".into());
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_limits(png::Limits {
        bytes: MAX_IMAGE_BYTES,
    });
    decoder.set_transformations(
        png::Transformations::EXPAND | png::Transformations::STRIP_16 | png::Transformations::ALPHA,
    );
    let mut reader = decoder
        .read_info()
        .map_err(|_| "Quill couldn't read that image.".to_string())?;
    let (width, height) = reader.info().size();
    if width == 0 || height == 0 || (width as u64) * (height as u64) > MAX_PIXELS {
        return Err(if width == 0 || height == 0 {
            "Quill couldn't read that image.".into()
        } else {
            image_too_big_message()
        });
    }
    let (dpi_x, dpi_y) = png_dpi(reader.info());
    let buffer_size = reader
        .output_buffer_size()
        .ok_or_else(|| "Quill couldn't read that image.".to_string())?;
    if buffer_size > MAX_IMAGE_BYTES {
        return Err(image_too_big_message());
    }
    let mut frame = vec![0u8; buffer_size];
    let output = reader
        .next_frame(&mut frame)
        .map_err(|_| "Quill couldn't read that image.".to_string())?;
    let bgra = to_bgra(
        &frame[..output.buffer_size().min(frame.len())],
        output.width,
        output.height,
        output.color_type,
        output.line_size,
    )?;
    Ok((
        ImageInfo {
            width: output.width,
            height: output.height,
            dpi_x,
            dpi_y,
            orientation: 1,
        },
        bgra,
    ))
}

fn is_png(bytes: &[u8]) -> bool {
    bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
}

fn png_dpi(info: &png::Info) -> (f64, f64) {
    let Some(dims) = info.pixel_dims else {
        return (0.0, 0.0);
    };
    if dims.unit != png::Unit::Meter || dims.xppu == 0 || dims.yppu == 0 {
        return (0.0, 0.0);
    }
    (dims.xppu as f64 * 0.0254, dims.yppu as f64 * 0.0254)
}

fn to_bgra(
    frame: &[u8],
    width: u32,
    height: u32,
    color: png::ColorType,
    line_size: usize,
) -> Result<Vec<u8>, String> {
    let samples = match color {
        png::ColorType::Rgba => 4,
        png::ColorType::Rgb => 3,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Grayscale => 1,
        png::ColorType::Indexed => return Err("Quill couldn't read that image.".into()),
    };
    let width = width as usize;
    let height = height as usize;
    if line_size < width * samples {
        return Err("Quill couldn't read that image.".into());
    }
    let mut out = vec![0u8; width * height * 4];
    for y in 0..height {
        let Some(row) = frame.get(y * line_size..) else {
            return Err("Quill couldn't read that image.".into());
        };
        for x in 0..width {
            let Some(pixel) = row.get(x * samples..x * samples + samples) else {
                return Err("Quill couldn't read that image.".into());
            };
            let (b, g, r, a) = match color {
                png::ColorType::Rgba => (pixel[2], pixel[1], pixel[0], pixel[3]),
                png::ColorType::Rgb => (pixel[2], pixel[1], pixel[0], 255),
                png::ColorType::GrayscaleAlpha => (pixel[0], pixel[0], pixel[0], pixel[1]),
                png::ColorType::Grayscale => (pixel[0], pixel[0], pixel[0], 255),
                png::ColorType::Indexed => return Err("Quill couldn't read that image.".into()),
            };
            let at = (y * width + x) * 4;
            out[at] = b;
            out[at + 1] = g;
            out[at + 2] = r;
            out[at + 3] = a;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn image_extensions_are_jpg_and_png_only() {
        assert_eq!(image_kind(Path::new("a.jpg")), Some(ImageKind::Jpeg));
        assert_eq!(image_kind(Path::new("a.JPEG")), Some(ImageKind::Jpeg));
        assert_eq!(image_kind(Path::new("a.PNG")), Some(ImageKind::Png));
        assert!(image_kind(Path::new("a.heic")).is_none());
        assert!(image_kind(Path::new("a.HEIF")).is_none());
        assert!(image_kind(Path::new("a.pdf")).is_none());
        assert!(image_kind(Path::new("a.txt")).is_none());
        assert!(image_kind(Path::new("jpg")).is_none());
    }

    #[test]
    fn a_drop_keeps_jpg_and_png_in_order_and_leaves_heic_out() {
        let dir = ScratchDir::new("drop-images");
        let jpeg = dir.path().join("a.jpg");
        let png = dir.path().join("b.PNG");
        let heic = dir.path().join("c.heic");
        let pdf = dir.path().join("d.pdf");
        fs::write(&jpeg, b"jpg").unwrap();
        fs::write(&png, b"png").unwrap();
        fs::write(&heic, b"heic").unwrap();
        fs::write(&pdf, b"%PDF").unwrap();
        let dropped = vec![
            jpeg.clone(),
            dir.path().join("notes.txt"),
            heic,
            png.clone(),
            pdf,
            dir.path().join("missing.jpg"),
            jpeg.clone(),
        ];
        let accepted = accepted_image_paths(&dropped);
        assert_eq!(
            accepted,
            vec![
                jpeg.canonicalize().unwrap(),
                png.canonicalize().unwrap(),
                jpeg.canonicalize().unwrap(),
            ]
        );
    }

    #[test]
    fn jpeg_size_dpi_and_orientation_come_from_the_header() {
        let info = jpeg_info(&jpeg_bytes(20, 10, Some(6), Some((1, 144, 144)))).unwrap();
        assert_eq!(info.width, 20);
        assert_eq!(info.height, 10);
        assert_eq!(info.orientation, 6);
        assert_eq!(info.dpi_x, 144.0);
        assert_eq!(info.dpi_y, 144.0);
        assert!(jpeg_info(b"not a jpeg").is_none());
        assert!(jpeg_info(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).is_none());
    }

    #[test]
    fn jfif_centimetre_density_becomes_dpi() {
        let info = jpeg_info(&jpeg_bytes(8, 4, None, Some((2, 100, 100)))).unwrap();
        assert!((info.dpi_x - 254.0).abs() < 0.001);
    }

    #[test]
    fn png_pixels_and_dpi_are_read_without_keeping_the_file_compressed() {
        let png = encode_png(2, 1, Some((11811, 11811)));
        let (info, bgra) = decode_png(&png).unwrap();
        assert_eq!(info.width, 2);
        assert_eq!(info.height, 1);
        assert!(info.dpi_x > 299.0 && info.dpi_x < 301.0);
        assert_eq!(bgra.len(), 8);
        assert_eq!(&bgra[..4], &[0, 0, 255, 255]);
        assert!(decode_png(b"\x89PNG\r\n\x1a\nnot").is_err());
    }

    #[test]
    fn a_png_renamed_to_jpg_is_not_a_jpeg() {
        let png = encode_png(1, 1, None);
        assert!(inspect_image(ImageKind::Jpeg, &png).is_err());
        assert!(inspect_image(ImageKind::Png, &jpeg_bytes(4, 4, None, None)).is_err());
    }

    #[test]
    fn letter_pages_follow_the_image_and_the_image_is_fitted() {
        let portrait = place_image(info(100, 200, 0.0, 1), &PageSizeMode::Letter).unwrap();
        assert_eq!(portrait.page_width, 612.0);
        assert_eq!(portrait.page_height, 792.0);
        assert_close(portrait.matrix, [396.0, 0.0, 0.0, 792.0, 108.0, 0.0]);

        let landscape = place_image(info(200, 100, 0.0, 1), &PageSizeMode::Letter).unwrap();
        assert_eq!(landscape.page_width, 792.0);
        assert_eq!(landscape.page_height, 612.0);
        assert_close(landscape.matrix, [792.0, 0.0, 0.0, 396.0, 0.0, 108.0]);

        let square = place_image(info(100, 100, 0.0, 1), &PageSizeMode::Letter).unwrap();
        assert_eq!(square.page_width, 612.0);
        assert_eq!(square.page_height, 792.0);

        let turned = place_image(info(200, 100, 0.0, 6), &PageSizeMode::Letter).unwrap();
        assert_eq!(turned.page_width, 612.0);
        assert_eq!(turned.page_height, 792.0);
    }

    #[test]
    fn matching_the_image_uses_its_dpi_and_fills_the_page() {
        let native = place_image(info(100, 50, 72.0, 1), &PageSizeMode::Image).unwrap();
        assert_eq!(native.page_width, 100.0);
        assert_eq!(native.page_height, 50.0);
        assert_close(native.matrix, [100.0, 0.0, 0.0, 50.0, 0.0, 0.0]);

        let denser = place_image(info(100, 50, 144.0, 1), &PageSizeMode::Image).unwrap();
        assert_eq!(denser.page_width, 50.0);
        assert_eq!(denser.page_height, 25.0);

        let missing = place_image(info(10, 20, 0.0, 1), &PageSizeMode::Image).unwrap();
        assert_eq!(missing.page_width, 10.0);
        assert_eq!(missing.page_height, 20.0);

        let turned = place_image(info(100, 50, 72.0, 6), &PageSizeMode::Image).unwrap();
        assert_eq!(turned.page_width, 50.0);
        assert_eq!(turned.page_height, 100.0);
    }

    #[test]
    fn matching_existing_pages_swaps_orientation_per_image() {
        let mode = PageSizeMode::Match {
            width: 612.0,
            height: 792.0,
        };
        let landscape = place_image(info(200, 100, 0.0, 1), &mode).unwrap();
        assert_eq!(landscape.page_width, 792.0);
        assert_eq!(landscape.page_height, 612.0);
        let portrait = place_image(info(100, 200, 0.0, 1), &mode).unwrap();
        assert_eq!(portrait.page_width, 612.0);
        assert_eq!(portrait.page_height, 792.0);
    }

    #[test]
    fn orientation_matrices_put_the_stored_corners_on_the_displayed_page() {
        let (x, y, w, h) = (10.0, 20.0, 30.0, 40.0);
        let cases = [
            (1u16, (x, y), (x + w, y), (x, y + h), (x + w, y + h)),
            (2, (x + w, y), (x, y), (x + w, y + h), (x, y + h)),
            (3, (x + w, y + h), (x, y + h), (x + w, y), (x, y)),
            (4, (x, y + h), (x + w, y + h), (x, y), (x + w, y)),
            (5, (x + w, y + h), (x + w, y), (x, y + h), (x, y)),
            (6, (x, y + h), (x, y), (x + w, y + h), (x + w, y)),
            (7, (x, y), (x, y + h), (x + w, y), (x + w, y + h)),
            (8, (x + w, y), (x + w, y + h), (x, y), (x, y + h)),
        ];
        for (orientation, bottom_left, bottom_right, top_left, top_right) in cases {
            let matrix = placement_matrix(orientation, x, y, w, h);
            assert_close_point(map(matrix, 0.0, 0.0), bottom_left);
            assert_close_point(map(matrix, 1.0, 0.0), bottom_right);
            assert_close_point(map(matrix, 0.0, 1.0), top_left);
            assert_close_point(map(matrix, 1.0, 1.0), top_right);
        }
    }

    #[test]
    fn an_oversized_image_is_refused_before_the_bytes_are_kept() {
        let dir = ScratchDir::new("image-cap");
        let path = dir.path().join("big.jpg");
        fs::write(&path, vec![0u8; 64]).unwrap();
        let err = read_image_bounded(&path, 16).unwrap_err();
        assert!(err.contains("256 MB"));
        assert!(read_image_bounded(&path, 64).is_ok());
    }

    #[test]
    fn builds_a_pdf_page_per_image_when_pdfium_is_available() {
        let Some(library) = pdfium_library_path() else {
            if cfg!(windows) {
                panic!("pdfium.dll is required on Windows");
            }
            return;
        };
        let png = encode_png(2, 1, None);
        let jpeg = tiny_jpeg();
        let images = vec![
            ImageFile {
                name: "photo.jpg".into(),
                kind: ImageKind::Jpeg,
                bytes: jpeg.clone(),
            },
            ImageFile {
                name: "scan.png".into(),
                kind: ImageKind::Png,
                bytes: png,
            },
        ];
        let pdf = images_to_pdf(&library, &images, &PageSizeMode::Letter).unwrap();
        assert!(pdf.starts_with(b"%PDF"));
        assert!(
            pdf.windows(jpeg.len())
                .any(|window| window == jpeg.as_slice()),
            "the JPEG bytes should be embedded unchanged"
        );
        let (count, first) = page_size(&library, &pdf, 0).unwrap();
        assert_eq!(count, 2);
        assert!(
            (first.0 - 792.0).abs() < 0.1,
            "landscape letter, got {first:?}"
        );
        assert!((first.1 - 612.0).abs() < 0.1);
        let (_, second) = page_size(&library, &pdf, 1).unwrap();
        assert!((second.0 - 792.0).abs() < 0.1);
        assert!((second.1 - 612.0).abs() < 0.1);

        let matched = images_to_pdf(
            &library,
            &images[1..],
            &PageSizeMode::Match {
                width: 500.0,
                height: 400.0,
            },
        )
        .unwrap();
        let (count, size) = page_size(&library, &matched, 0).unwrap();
        assert_eq!(count, 1);
        assert!((size.0 - 500.0).abs() < 0.1);
        assert!((size.1 - 400.0).abs() < 0.1);
    }

    fn info(width: u32, height: u32, dpi: f64, orientation: u16) -> ImageInfo {
        ImageInfo {
            width,
            height,
            dpi_x: dpi,
            dpi_y: dpi,
            orientation,
        }
    }

    fn map(matrix: [f64; 6], u: f64, v: f64) -> (f64, f64) {
        (
            matrix[0] * u + matrix[2] * v + matrix[4],
            matrix[1] * u + matrix[3] * v + matrix[5],
        )
    }

    fn assert_close(matrix: [f64; 6], expected: [f64; 6]) {
        for (got, want) in matrix.iter().zip(expected) {
            assert!((got - want).abs() < 0.001, "{matrix:?} != {expected:?}");
        }
    }

    fn assert_close_point(got: (f64, f64), want: (f64, f64)) {
        assert!(
            (got.0 - want.0).abs() < 0.001 && (got.1 - want.1).abs() < 0.001,
            "{got:?} != {want:?}"
        );
    }

    fn jpeg_bytes(
        width: u16,
        height: u16,
        orientation: Option<u16>,
        jfif: Option<(u8, u16, u16)>,
    ) -> Vec<u8> {
        let mut bytes = vec![0xFF, 0xD8];
        if let Some((units, x, y)) = jfif {
            let mut payload = b"JFIF\0".to_vec();
            payload.extend([1, 1, units]);
            payload.extend(x.to_be_bytes());
            payload.extend(y.to_be_bytes());
            payload.extend([0, 0]);
            push_marker(&mut bytes, 0xE0, &payload);
        }
        if let Some(orientation) = orientation {
            push_marker(&mut bytes, 0xE1, &exif_orientation(orientation));
        }
        let mut sof = vec![8];
        sof.extend(height.to_be_bytes());
        sof.extend(width.to_be_bytes());
        sof.extend([1, 1, 0x11, 0]);
        push_marker(&mut bytes, 0xC0, &sof);
        bytes.extend([0xFF, 0xD9]);
        bytes
    }

    fn push_marker(bytes: &mut Vec<u8>, marker: u8, payload: &[u8]) {
        bytes.push(0xFF);
        bytes.push(marker);
        bytes.extend(((payload.len() + 2) as u16).to_be_bytes());
        bytes.extend(payload);
    }

    fn exif_orientation(orientation: u16) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend(b"II");
        tiff.extend(42u16.to_le_bytes());
        tiff.extend(8u32.to_le_bytes());
        tiff.extend(1u16.to_le_bytes());
        tiff.extend(0x0112u16.to_le_bytes());
        tiff.extend(3u16.to_le_bytes());
        tiff.extend(1u32.to_le_bytes());
        tiff.extend(orientation.to_le_bytes());
        tiff.extend([0, 0]);
        tiff.extend(0u32.to_le_bytes());
        let mut payload = b"Exif\0\0".to_vec();
        payload.extend(tiff);
        payload
    }

    fn encode_png(width: u32, height: u32, ppm: Option<(u32, u32)>) -> Vec<u8> {
        let mut pixels = Vec::new();
        for _ in 0..width * height {
            pixels.extend([255, 0, 0, 255]);
        }
        let mut out = Vec::new();
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        if let Some((x, y)) = ppm {
            encoder.set_pixel_dims(Some(png::PixelDimensions {
                xppu: x,
                yppu: y,
                unit: png::Unit::Meter,
            }));
        }
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&pixels).unwrap();
        drop(writer);
        out
    }

    fn tiny_jpeg() -> Vec<u8> {
        // A 4×2 baseline JPEG. PDFium embeds these bytes with DCTDecode.
        decode_hex(
            "ffd8ffe000104a46494600010200000100010000fffe00104c61766336302e33312e31303200\
             ffdb004300080404040404050505050505060606060606060606060606060707070808080707\
             0706060707080808080909090808080809090a0a0a0c0c0b0b0e0e0e111114ffc4004c000101\
             0000000000000000000000000000000601010100000000000000000000000000000607100100\
             000000000000000000000000000000110100000000000000000000000000000000ffc0001108\
             0002000403012200021100031100ffda000c03010002110311003f008b00517f7fffd9",
        )
    }

    fn decode_hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
            .collect()
    }

    fn pdfium_library_path() -> Option<PathBuf> {
        let name = if cfg!(windows) {
            "pdfium.dll"
        } else if cfg!(target_os = "macos") {
            "libpdfium.dylib"
        } else {
            "libpdfium.so"
        };
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join(name);
        path.is_file().then_some(path)
    }

    fn page_size(library: &Path, bytes: &[u8], index: i32) -> Result<(i32, (f64, f64)), String> {
        with_pdfium(library, |pdfium| unsafe {
            let bindings = pdfium.bindings();
            let document = bindings.FPDF_LoadMemDocument64(bytes, Some(""));
            if document.is_null() {
                return Err("reload".into());
            }
            let count = bindings.FPDF_GetPageCount(document);
            let mut width = 0.0;
            let mut height = 0.0;
            let ok = bindings.FPDF_GetPageSizeByIndex(document, index, &mut width, &mut height);
            bindings.FPDF_CloseDocument(document);
            if ok == 0 {
                return Err("size".into());
            }
            Ok((count, (width, height)))
        })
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
            fs::create_dir_all(&path).unwrap();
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
}
