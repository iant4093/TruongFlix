//! A second, tag-independent sample for songs. Keep the original whole-file
//! sample for moves, old checkpoints and files whose layout isn't recognized.
use super::identity::sample_range;
use std::{
    fs::File,
    io::{Cursor, Read, Seek, SeekFrom},
    path::Path,
};

fn read_at<const N: usize>(file: &mut File, pos: u64) -> Option<[u8; N]> {
    let mut data = [0; N];
    file.seek(SeekFrom::Start(pos)).ok()?;
    file.read_exact(&mut data).ok()?;
    Some(data)
}

/// Read only headers and bounded samples. Do not load album art, decode
/// audio or walk every frame of a large recording on a network share.
pub fn recording_sample(file: &mut File, path: &Path, size: u64) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mut start = 0;
    let mut end = size;
    match ext.as_str() {
        "ogg" | "oga" | "opus" => return ogg_sample(file, size),
        "wav" | "m4a" | "m4b" | "alac" => {
            let wav = ext == "wav";
            if wav {
                let header = read_at::<12>(file, 0)?;
                if &header[..4] != b"RIFF" || &header[8..] != b"WAVE" {
                    return None;
                }
                start = 12;
            }
            for _ in 0..256 {
                let header = read_at::<8>(file, start)?;
                let mut data = start.checked_add(8)?;
                let (audio, len) = if wav {
                    (
                        &header[..4] == b"data",
                        u32::from_le_bytes(header[4..].try_into().ok()?) as u64,
                    )
                } else {
                    let len = match u32::from_be_bytes(header[..4].try_into().ok()?) {
                        0 => size.checked_sub(start)?,
                        1 => {
                            let extended = u64::from_be_bytes(read_at(file, data)?);
                            data = data.checked_add(8)?;
                            extended
                        }
                        n => u64::from(n),
                    };
                    (&header[4..] == b"mdat", len.checked_sub(data - start)?)
                };
                let next = data.checked_add(len)?;
                if next > size {
                    return None;
                }
                if audio {
                    if len == 0 {
                        return None;
                    }
                    return sample_range(file, data, len).ok();
                }
                start = next.checked_add(if wav { len % 2 } else { 0 })?;
            }
            return None;
        }
        "mp3" | "aac" | "flac" => {
            let head = read_at::<10>(file, 0)?;
            if &head[..3] == b"ID3" {
                // ID3v2 uses four 7-bit bytes and permits an optional v2.4 footer.
                if head[6..].iter().any(|n| *n >= 128) {
                    return None;
                }
                start = 10 + head[6..].iter().fold(0u64, |n, b| (n << 7) | u64::from(*b));
                if head[3] == 4 && head[5] & 0x10 != 0 {
                    start += 10;
                }
            }
            if size >= 128 && &read_at::<3>(file, size - 128)? == b"TAG" {
                end -= 128;
            }
            if end >= 32 {
                let foot = read_at::<32>(file, end - 32)?;
                if &foot[..8] == b"APETAGEX" {
                    end =
                        end.checked_sub(u32::from_le_bytes(foot[12..16].try_into().ok()?) as u64)?;
                    if foot[23] & 0x80 != 0 {
                        end = end.checked_sub(32)?;
                    }
                }
            }
            if ext == "flac" {
                if &read_at::<4>(file, start)? != b"fLaC" {
                    return None;
                }
                start += 4;
                for i in 0..256 {
                    let block = u32::from_be_bytes(read_at(file, start)?);
                    start += 4 + u64::from(block & 0x00ff_ffff);
                    if block >> 31 != 0 {
                        break;
                    }
                    if i == 255 {
                        return None;
                    }
                }
            }
        }
        _ => return None,
    }
    if start >= end {
        return None;
    }
    sample_range(file, start, end - start).ok()
}

// Vorbis comments and OpusTags precede the audio pages. Page numbers,
// checksums and stream serials may also change when those tags are edited.
fn ogg_sample(file: &mut File, size: u64) -> Option<String> {
    use ogg_pager::{Page, PageHeader};
    use sha2::{Digest, Sha256};
    file.rewind().ok()?;
    for _ in 0..512 {
        let head = PageHeader::read(file).ok()?;
        if head.abgp == 0 || head.abgp == u64::MAX {
            file.seek(SeekFrom::Current(head.content_size() as i64))
                .ok()?;
            continue;
        }
        let mut hash = Sha256::new();
        let mut first = vec![0; head.content_size()];
        file.read_exact(&mut first).ok()?;
        hash.update(first);
        let len = size.min(ogg_pager::MAX_CONTENT_SIZE as u64 + 282);
        let mut tail = vec![0; len as usize];
        file.seek(SeekFrom::Start(size - len)).ok()?;
        file.read_exact(&mut tail).ok()?;
        let pos = tail.windows(4).rposition(|bytes| bytes == b"OggS")?;
        let last = Page::read(&mut Cursor::new(&tail[pos..])).ok()?;
        if last.end != len - pos as u64 || last.header().stream_serial != head.stream_serial {
            return None;
        }
        hash.update(last.header().abgp.to_le_bytes());
        hash.update(last.content());
        return Some(format!("{:x}", hash.finalize()));
    }
    None
}
