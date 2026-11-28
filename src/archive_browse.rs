//! Browse zip and 7z archives like directories.
//!
//! A request path that goes *through* an archive file is served from the archive:
//!
//! - `/dir/archive.zip`            the archive itself (handled by the regular file service)
//! - `/dir/archive.zip/`           listing of the archive root
//! - `/dir/archive.zip/sub/`       listing of a directory inside the archive
//! - `/dir/archive.zip/sub/a.jpg`  a file from the archive, decompressed on the fly
//!
//! Files are streamed from a separate thread. Single byte ranges are supported so media can be
//! seeked: stored (uncompressed) zip entries seek directly, everything else is decompressed and
//! skipped up to the requested offset. In solid 7z archives this also means decompressing the
//! files that precede the requested one in its block.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use actix_web::{
    HttpMessage, HttpRequest, HttpResponse,
    body::SizedStream,
    guard::GuardContext,
    http::{StatusCode, header},
    web,
};
use bytesize::ByteSize;
use chrono::{Local, NaiveDate, TimeZone};
use percent_encoding::{percent_decode_str, utf8_percent_encode};
use zip::{CompressionMethod, ZipArchive};

use crate::auth::CurrentUser;
use crate::listing::{self, Entry, EntryType, ListingLocation, percent_encode_sets::COMPONENT};
use crate::{MiniserveConfig, errors::RuntimeError};

/// Supported archive formats
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Zip,
    SevenZ,
}

impl Kind {
    fn from_name(name: &str) -> Option<Self> {
        let ext = Path::new(name).extension()?;
        if ext.eq_ignore_ascii_case("zip") {
            Some(Self::Zip)
        } else if ext.eq_ignore_ascii_case("7z") {
            Some(Self::SevenZ)
        } else {
            None
        }
    }
}

/// Whether a file name looks like an archive that can be browsed
pub fn is_archive_name(name: &str) -> bool {
    Kind::from_name(name).is_some()
}

/// A request resolved to a location inside an archive
#[derive(Debug)]
struct ArchiveTarget {
    kind: Kind,
    /// Archive on disk
    archive: PathBuf,
    /// Path inside the archive, without leading or trailing slash
    inner: String,
    /// Whether the request path ended with a slash (directory listing)
    trailing_slash: bool,
}

/// Resolve a raw request path to a location inside an archive on disk.
///
/// Returns `None` when the path doesn't go through an existing archive, or when it touches
/// something miniserve would not serve (hidden files, symlinks with `--no-symlinks`, `..`).
fn locate(raw_path: &str, conf: &MiniserveConfig) -> Option<ArchiveTarget> {
    let rel = raw_path.strip_prefix(&conf.route_prefix)?;
    let rel = rel.strip_prefix('/')?;

    let mut segments = Vec::new();
    for raw in rel.split('/') {
        let seg = percent_decode_str(raw).decode_utf8().ok()?.into_owned();
        if seg == "." || seg == ".." || seg.contains(['/', '\\', '\0']) {
            return None;
        }
        segments.push(seg);
    }

    let mut fs_path = conf.path.clone();
    for (i, seg) in segments.iter().enumerate() {
        if seg.is_empty() {
            return None;
        }
        if seg.starts_with('.') && !conf.show_hidden {
            return None;
        }
        fs_path.push(seg);
        if conf.no_symlinks && fs_path.is_symlink() {
            return None;
        }

        let rest = &segments[i + 1..];
        if rest.is_empty() {
            // A bare `archive.zip` is downloaded by the regular file service.
            return None;
        }
        if let Some(kind) = Kind::from_name(seg)
            && fs_path.is_file()
        {
            let trailing_slash = rest.last().is_some_and(String::is_empty);
            let inner_segments = if trailing_slash {
                &rest[..rest.len() - 1]
            } else {
                rest
            };
            if inner_segments.iter().any(String::is_empty) {
                return None;
            }
            return Some(ArchiveTarget {
                kind,
                archive: fs_path,
                inner: inner_segments.join("/"),
                trailing_slash,
            });
        }
        if !fs_path.is_dir() {
            return None;
        }
    }
    None
}

/// Route guard: matches GET/HEAD requests whose path goes through an archive
pub fn guard(ctx: &GuardContext<'_>) -> bool {
    let method = &ctx.head().method;
    if method != actix_web::http::Method::GET && method != actix_web::http::Method::HEAD {
        return false;
    }
    let Some(conf) = ctx.app_data::<web::Data<MiniserveConfig>>() else {
        return false;
    };
    locate(ctx.head().uri.path(), conf).is_some()
}

/// Whether an entry inside an archive should be listed
fn is_visible(name: &str, conf: &MiniserveConfig) -> bool {
    conf.show_hidden || !(name.starts_with('.') || name == "__MACOSX")
}

// ---------------------------------------------------------------------------
// Archive index (format specific)
// ---------------------------------------------------------------------------

/// One entry of an archive, independent of the format
struct IndexEntry {
    /// Position of the entry in the archive
    index: usize,
    /// Path inside the archive, `/` separated, without trailing slash
    name: String,
    is_dir: bool,
    size: u64,
    modified: Option<SystemTime>,
    /// Whether the data can be seeked without decompressing (stored zip entries)
    seekable: bool,
    /// Password protected content, can't be served
    encrypted: bool,
}

fn io_error(archive: &Path, err: impl std::error::Error + Send + Sync + 'static) -> RuntimeError {
    RuntimeError::IoError(
        format!("Failed to read archive {}", archive.display()),
        io::Error::other(err),
    )
}

fn normalize_name(name: &str) -> String {
    name.replace('\\', "/").trim_matches('/').to_string()
}

fn zip_time_to_system(time: zip::DateTime) -> Option<SystemTime> {
    let naive = NaiveDate::from_ymd_opt(time.year().into(), time.month().into(), time.day().into())?
        .and_hms_opt(time.hour().into(), time.minute().into(), time.second().into())?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(SystemTime::from)
}

fn open_zip(path: &Path) -> Result<ZipArchive<BufReader<File>>, RuntimeError> {
    let file = File::open(path)
        .map_err(|e| RuntimeError::IoError(format!("Failed to open {}", path.display()), e))?;
    ZipArchive::new(BufReader::new(file)).map_err(|e| io_error(path, e))
}

fn open_7z(path: &Path) -> Result<(BufReader<File>, sevenz_rust2::Archive), RuntimeError> {
    let file = File::open(path)
        .map_err(|e| RuntimeError::IoError(format!("Failed to open {}", path.display()), e))?;
    let mut reader = BufReader::new(file);
    let archive = sevenz_rust2::Archive::read(&mut reader, &sevenz_rust2::Password::empty())
        .map_err(|e| io_error(path, e))?;
    Ok((reader, archive))
}

fn read_index(kind: Kind, path: &Path) -> Result<Vec<IndexEntry>, RuntimeError> {
    let mut entries = Vec::new();
    match kind {
        Kind::Zip => {
            let archive = open_zip(path)?;
            for index in 0..archive.len() {
                let Ok(entry) = archive.by_index_data(index) else {
                    continue;
                };
                let Ok(name) = entry.name() else { continue };
                entries.push(IndexEntry {
                    index,
                    name: normalize_name(&name),
                    is_dir: entry.is_dir(),
                    size: if entry.is_dir() { 0 } else { entry.size() },
                    modified: entry.last_modified().and_then(zip_time_to_system),
                    seekable: entry.compression() == CompressionMethod::Stored,
                    encrypted: entry.encrypted(),
                });
            }
        }
        Kind::SevenZ => {
            let (_, archive) = open_7z(path)?;
            for (index, entry) in archive.files.iter().enumerate() {
                if entry.is_anti_item() {
                    continue;
                }
                entries.push(IndexEntry {
                    index,
                    name: normalize_name(entry.name()),
                    is_dir: entry.is_directory(),
                    size: if entry.is_directory() { 0 } else { entry.size() },
                    modified: entry
                        .has_last_modified_date
                        .then(|| SystemTime::from(entry.last_modified_date())),
                    seekable: false,
                    encrypted: archive.is_file_encrypted(index),
                });
            }
        }
    }
    Ok(entries)
}

/// Stream `len` bytes starting at `start` of an archive entry into `out`
fn copy_entry(
    kind: Kind,
    archive_path: &Path,
    file: &FileRef,
    start: u64,
    len: u64,
    out: &mut impl Write,
) -> io::Result<()> {
    match kind {
        Kind::Zip => {
            let mut archive = open_zip(archive_path).map_err(io::Error::other)?;
            if file.seekable && start > 0 {
                let mut entry = archive.by_index_seek(file.index).map_err(io::Error::other)?;
                entry.seek(SeekFrom::Start(start))?;
                io::copy(&mut entry.take(len), out)?;
            } else {
                let mut entry = archive.by_index(file.index).map_err(io::Error::other)?;
                io::copy(&mut (&mut entry).take(start), &mut io::sink())?;
                io::copy(&mut entry.take(len), out)?;
            }
        }
        Kind::SevenZ => {
            let (mut reader, archive) = open_7z(archive_path).map_err(io::Error::other)?;
            let Some(block) = archive.stream_map.file_block_index[file.index] else {
                // Empty file, nothing to send
                return Ok(());
            };
            let target: *const sevenz_rust2::ArchiveEntry = &archive.files[file.index];
            let password = sevenz_rust2::Password::empty();
            let mut copied = false;
            // Files before the target in a solid block have to be decompressed (and are
            // discarded by the decoder) since the data depends on them.
            sevenz_rust2::BlockDecoder::new(1, block, &archive, &password, &mut reader)
                .for_each_entries(&mut |entry, data| {
                    if !std::ptr::eq(entry, target) {
                        return Ok(true);
                    }
                    io::copy(&mut data.take(start), &mut io::sink())?;
                    io::copy(&mut data.take(len), out)?;
                    copied = true;
                    Ok(false)
                })
                .map_err(io::Error::other)?;
            if !copied {
                return Err(io::Error::other("entry not found in its block"));
            }
        }
    }
    out.flush()
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

/// A file inside an archive, ready to be streamed
struct FileRef {
    index: usize,
    size: u64,
    seekable: bool,
}

/// What a path inside an archive resolves to
enum Resolved {
    Directory(Vec<ArchiveChild>),
    File(FileRef),
    Encrypted,
    RedirectToDirectory,
    NotFound,
}

/// Direct child of a directory inside an archive
struct ArchiveChild {
    name: String,
    is_dir: bool,
    size: u64,
    modified: Option<SystemTime>,
}

fn resolve(entries: &[IndexEntry], inner: &str, want_dir: bool, conf: &MiniserveConfig) -> Resolved {
    if !inner.is_empty() && inner.split('/').any(|seg| !is_visible(seg, conf)) {
        return Resolved::NotFound;
    }

    if !want_dir
        && let Some(entry) = entries.iter().find(|e| !e.is_dir && e.name == inner)
    {
        if entry.encrypted {
            return Resolved::Encrypted;
        }
        return Resolved::File(FileRef {
            index: entry.index,
            size: entry.size,
            seekable: entry.seekable,
        });
    }

    let prefix = if inner.is_empty() {
        String::new()
    } else {
        format!("{inner}/")
    };

    // Children are collected from all entry names: archives don't always contain explicit
    // directory entries, so directories are derived from file paths.
    let mut children: BTreeMap<&str, ArchiveChild> = BTreeMap::new();
    let mut found = inner.is_empty();
    for entry in entries {
        if entry.name == inner && entry.is_dir {
            found = true;
            continue;
        }
        let Some(rest) = entry.name.strip_prefix(&prefix) else {
            continue;
        };
        found = true;
        if rest.is_empty() {
            continue;
        }
        let (child, is_dir) = match rest.split_once('/') {
            Some((dir, _)) => (dir, true),
            None => (rest, entry.is_dir),
        };
        if child.is_empty() || !is_visible(child, conf) {
            continue;
        }

        let item = children.entry(child).or_insert_with(|| ArchiveChild {
            name: child.to_string(),
            is_dir,
            size: 0,
            modified: None,
        });
        item.is_dir |= is_dir;
        item.size += entry.size;
        if entry.modified > item.modified {
            item.modified = entry.modified;
        }
    }

    match (found, want_dir) {
        (false, _) => Resolved::NotFound,
        (true, true) => Resolved::Directory(children.into_values().collect()),
        (true, false) => Resolved::RedirectToDirectory,
    }
}

/// Parse a `Range: bytes=...` header for a single range
fn parse_range(header: &str, size: u64) -> Option<(u64, u64)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start, end) = spec.split_once('-')?;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", suffix) => {
            let len: u64 = suffix.parse().ok()?;
            if len == 0 {
                return None;
            }
            (size.saturating_sub(len), size.checked_sub(1)?)
        }
        (start, "") => (start.parse().ok()?, size.checked_sub(1)?),
        (start, end) => (
            start.parse().ok()?,
            end.parse::<u64>().ok()?.min(size.checked_sub(1)?),
        ),
    };
    (start <= end && start < size).then_some((start, end))
}

/// Serve a path inside an archive: either a directory listing or a file
pub async fn handler(req: HttpRequest) -> Result<HttpResponse, RuntimeError> {
    let conf = req
        .app_data::<web::Data<MiniserveConfig>>()
        .expect("Could not get miniserve config")
        .clone();

    let Some(target) = locate(req.path(), &conf) else {
        return Err(RuntimeError::RouteNotFoundError(req.path().to_string()));
    };

    let kind = target.kind;
    let archive_path = target.archive.clone();
    let inner = target.inner.clone();
    let want_dir = target.trailing_slash;
    let block_conf = conf.clone();
    let resolved = web::block(move || -> Result<Resolved, RuntimeError> {
        let entries = read_index(kind, &archive_path)?;
        Ok(resolve(&entries, &inner, want_dir, &block_conf))
    })
    .await
    .map_err(|e| RuntimeError::IoError("Failed to read archive".into(), io::Error::other(e)))??;

    match resolved {
        Resolved::NotFound => Err(RuntimeError::RouteNotFoundError(req.path().to_string())),
        Resolved::Encrypted => Err(RuntimeError::InsufficientPermissionsError(format!(
            "{} is password protected and can't be opened",
            target.inner
        ))),
        Resolved::RedirectToDirectory => {
            let mut location = format!("{}/", req.path());
            if !req.query_string().is_empty() {
                location = format!("{location}?{}", req.query_string());
            }
            Ok(HttpResponse::Found()
                .insert_header((header::LOCATION, location))
                .finish())
        }
        Resolved::Directory(children) => Ok(render_directory(&req, &conf, children)),
        Resolved::File(file) => Ok(serve_file(&req, target, file)),
    }
}

fn render_directory(
    req: &HttpRequest,
    conf: &MiniserveConfig,
    children: Vec<ArchiveChild>,
) -> HttpResponse {
    if conf.disable_indexing {
        return HttpResponse::NotFound()
            .content_type(mime::TEXT_PLAIN_UTF_8)
            .body("File not found.");
    }

    let query_params = listing::extract_query_parameters(req);
    if query_params.download.is_some() {
        return HttpResponse::Forbidden()
            .content_type(mime::TEXT_PLAIN_UTF_8)
            .body("Archive creation is not available inside archives.");
    }

    let location = match ListingLocation::from_request(req, conf) {
        Ok(location) => location,
        Err(err) => return HttpResponse::from_error(err),
    };

    let matches_search = listing::search_matcher(&query_params);
    let base = req.path();
    let mut entries: Vec<Entry> = children
        .into_iter()
        .filter(|child| matches_search(&child.name))
        .map(|child| {
            let link = format!("{base}{}", utf8_percent_encode(&child.name, COMPONENT));
            let entry_type = if child.is_dir {
                EntryType::Directory
            } else {
                EntryType::File
            };
            // Directory sizes are known from the archive index, so the listing
            // shows them directly instead of asking the API.
            Entry::new(
                child.name,
                entry_type,
                link,
                Some(ByteSize::b(child.size)),
                child.modified,
                None,
            )
        })
        .collect();
    listing::sort_entries(&mut entries, &query_params, conf);

    // Archives are read-only: hide every tool that would write to the listed "directory".
    let mut conf = conf.clone();
    conf.file_upload = false;
    conf.mkdir_enabled = false;
    conf.pastebin_enabled = false;
    conf.rm_enabled = false;
    conf.tar_enabled = false;
    conf.tar_gz_enabled = false;
    conf.zip_enabled = false;

    let extensions = req.extensions();
    let current_user: Option<&CurrentUser> = extensions.get::<CurrentUser>();
    listing::render_listing(
        req,
        &conf,
        &location,
        entries,
        None,
        query_params,
        current_user,
    )
    .into_parts()
    .1
}

fn serve_file(req: &HttpRequest, target: ArchiveTarget, file: FileRef) -> HttpResponse {
    let size = file.size;
    let file_name = target
        .inner
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_string();
    let ext = Path::new(&file_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    let mime = actix_files::file_extension_to_mime(ext);

    let range = req
        .headers()
        .get(header::RANGE)
        .and_then(|h| h.to_str().ok())
        .map(|h| parse_range(h, size));

    let (status, start, len) = match range {
        None => (StatusCode::OK, 0, size),
        Some(Some((start, end))) => (StatusCode::PARTIAL_CONTENT, start, end - start + 1),
        Some(None) => {
            return HttpResponse::RangeNotSatisfiable()
                .insert_header((header::CONTENT_RANGE, format!("bytes */{size}")))
                .finish();
        }
    };

    let mut response = HttpResponse::build(status);
    response
        .content_type(mime)
        .insert_header((header::ACCEPT_RANGES, "bytes"))
        .insert_header((
            header::CONTENT_DISPOSITION,
            format!(
                "inline; filename*=UTF-8''{}",
                utf8_percent_encode(&file_name, COMPONENT)
            ),
        ));
    if status == StatusCode::PARTIAL_CONTENT {
        response.insert_header((
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{size}", start + len - 1),
        ));
    }

    if req.method() == actix_web::http::Method::HEAD || len == 0 {
        // Keep the real Content-Length; the body of a HEAD response is never sent.
        let empty = futures::stream::empty::<io::Result<web::Bytes>>();
        return response.body(SizedStream::new(len, empty));
    }

    let (tx, rx) = futures::channel::mpsc::channel::<io::Result<web::Bytes>>(10);
    let mut pipe = crate::pipe::Pipe::new(tx);
    let ArchiveTarget { kind, archive, .. } = target;
    std::thread::spawn(move || {
        if let Err(err) = copy_entry(kind, &archive, &file, start, len, &mut pipe) {
            // A closed connection (e.g. the browser seeking a video) is expected.
            log::debug!("Stopped streaming from {}: {err}", archive.display());
        }
    });

    response.body(SizedStream::new(len, rx))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[rstest]
    #[case("bytes=0-99", 1000, Some((0, 99)))]
    #[case("bytes=500-", 1000, Some((500, 999)))]
    #[case("bytes=-100", 1000, Some((900, 999)))]
    #[case("bytes=900-5000", 1000, Some((900, 999)))]
    #[case("bytes=1000-", 1000, None)]
    #[case("bytes=5-1", 1000, None)]
    #[case("bytes=0-1,5-6", 1000, None)]
    #[case("items=0-1", 1000, None)]
    fn test_parse_range(#[case] header: &str, #[case] size: u64, #[case] out: Option<(u64, u64)>) {
        assert_eq!(parse_range(header, size), out);
    }

    #[rstest]
    #[case("a.zip", true)]
    #[case("A.ZIP", true)]
    #[case("a.7z", true)]
    #[case("a.7Z", true)]
    #[case("a.zip.txt", false)]
    #[case("a.7z.001", false)]
    #[case("zip", false)]
    fn test_is_archive_name(#[case] name: &str, #[case] out: bool) {
        assert_eq!(is_archive_name(name), out);
    }
}
