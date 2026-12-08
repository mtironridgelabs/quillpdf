//! Character boxes for one page, read locally with PDFium.
//! Positions use PDF page space: origin at the bottom left, y upward.
//! The page turns those into the view and copies the text itself. Nothing is written.

use std::path::Path;

use pdfium_render::prelude::*;

use crate::pdfium_fill::with_pdfium;

#[derive(Clone, Debug, serde::Serialize)]
pub struct PageChars {
    pub width: f32,
    pub height: f32,
    pub chars: Vec<PageChar>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct PageChar {
    pub text: String,
    pub left: f32,
    pub bottom: f32,
    pub right: f32,
    pub top: f32,
}

pub fn page_chars(library: &Path, bytes: &[u8], page: u32) -> Result<PageChars, String> {
    if bytes.is_empty() {
        return Err("Quill couldn't read this PDF.".into());
    }
    with_pdfium(library, |pdfium| read_page(pdfium, bytes, page))
}

fn read_page(pdfium: &Pdfium, bytes: &[u8], page: u32) -> Result<PageChars, String> {
    let document = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(open_error)?;
    let pages = document.pages();
    let count = pages.len() as u32;
    if page >= count {
        return Err("That page isn't in this PDF.".into());
    }
    let pdf_page = pages.get(page as PdfPageIndex).map_err(open_error)?;
    let width = pdf_page.width().value;
    let height = pdf_page.height().value;
    let text = match pdf_page.text() {
        Ok(text) => text,
        Err(PdfiumError::NoTextSegmentsInPageText) => {
            return Ok(PageChars {
                width,
                height,
                chars: Vec::new(),
            });
        }
        Err(err) => return Err(open_error(err)),
    };

    let mut chars = Vec::new();
    let collection = text.chars();
    for ch in collection.iter() {
        if let Some(glyph) = visible_char(&ch) {
            chars.push(glyph);
        }
    }
    Ok(PageChars {
        width,
        height,
        chars,
    })
}

fn visible_char(ch: &PdfPageTextChar<'_>) -> Option<PageChar> {
    if matches!(ch.is_generated(), Ok(true)) {
        return None;
    }
    let glyph = ch.unicode_char()?;
    if glyph.is_whitespace() || glyph.is_control() {
        return None;
    }
    let bounds = ch.loose_bounds().or_else(|_| ch.tight_bounds()).ok()?;
    let left = bounds.left().value;
    let bottom = bounds.bottom().value;
    let right = bounds.right().value;
    let top = bounds.top().value;
    if ![left, bottom, right, top]
        .iter()
        .all(|value| value.is_finite())
    {
        return None;
    }
    Some(PageChar {
        text: glyph.to_string(),
        left,
        bottom,
        right,
        top,
    })
}

fn open_error(err: PdfiumError) -> String {
    match err {
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError) => {
            "This PDF needs a password to open. Quill doesn't open those files.".into()
        }
        PdfiumError::PageIndexOutOfBounds | PdfiumError::NoPagesInDocument => {
            "That page isn't in this PDF.".into()
        }
        _ => "Quill couldn't read the text on this page.".into(),
    }
}
