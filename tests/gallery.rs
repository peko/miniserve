use reqwest::blocking::Client;
use rstest::rstest;
use select::{
    document::Document,
    predicate::{Attr, Name, Predicate},
};

mod fixtures;

use crate::fixtures::{Error, TestServer, reqwest_client, server};

/// Media files are marked for the gallery and the viewer is rendered
#[rstest]
fn media_rows_are_marked(server: TestServer, reqwest_client: Client) -> Result<(), Error> {
    let body = reqwest_client.get(server.url()).send()?.error_for_status()?;
    let parsed = Document::from_read(body)?;

    let mut media: Vec<(String, String)> = parsed
        .find(Name("tr").and(Attr("data-media", ())))
        .map(|row| {
            let name = row.find(Name("a")).next().unwrap().text();
            (name, row.attr("data-media").unwrap().to_string())
        })
        .collect();
    media.sort();

    assert_eq!(
        media,
        vec![
            ("test.mkv".to_string(), "video".to_string()),
            ("⎙.mp4".to_string(), "video".to_string()),
        ]
    );

    assert!(parsed.find(Attr("id", "media-viewer")).next().is_some());
    assert!(parsed.find(Attr("id", "gallery")).next().is_some());
    assert!(parsed.find(Attr("data-tool", "view")).next().is_some());

    Ok(())
}

/// Directories without media files don't get the gallery UI
#[rstest]
fn no_gallery_without_media(server: TestServer, reqwest_client: Client) -> Result<(), Error> {
    let body = reqwest_client
        .get(server.url().join("dira/")?)
        .send()?
        .error_for_status()?;
    let parsed = Document::from_read(body)?;

    assert!(parsed.find(Attr("data-media", ())).next().is_none());
    assert!(parsed.find(Attr("id", "media-viewer")).next().is_none());
    assert!(parsed.find(Attr("data-tool", "view")).next().is_none());

    Ok(())
}

/// The raw listing stays minimal
#[rstest]
fn raw_listing_has_no_gallery(server: TestServer, reqwest_client: Client) -> Result<(), Error> {
    let body = reqwest_client
        .get(server.url().join("?raw=true")?)
        .send()?
        .error_for_status()?;
    let parsed = Document::from_read(body)?;

    assert!(parsed.find(Attr("data-media", ())).next().is_none());
    assert!(parsed.find(Attr("id", "media-viewer")).next().is_none());

    Ok(())
}
