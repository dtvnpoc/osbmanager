//! Optional stream compression for the client WebSocket.
//!
//! The plugin lists the codecs it supports in the `x-osb-compression` request
//! header and the manager answers with the best one both sides support. Each
//! side then keeps one compressor and one decompressor for the whole
//! connection, like Discord's `zlib-stream`: a binary frame is the next
//! flushed chunk of that stream, so JSON keys repeated across messages
//! compress well. Text frames stay plain JSON. Small messages use them, and
//! so does every message on a connection without a codec.

use flate2::{
    write::{ZlibDecoder, ZlibEncoder},
    Compression,
};
use std::io::{self, Write};

pub const HEADER: &str = "x-osb-compression";
/// Largest JSON message in either direction, before compression.
pub const MAX_MESSAGE_BYTES: usize = 2 * 1024 * 1024;
/// Compressing shorter messages saves nothing, so they stay plain text.
pub const MIN_COMPRESSED_BYTES: usize = 512;

const ZSTD_LEVEL: i32 = 3;
/// 256 KiB of shared history per direction keeps per-client memory small.
const ZSTD_WINDOW_LOG: u32 = 18;
const ZSTD_MAX_WINDOW_LOG: u32 = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Codec {
    Zstd,
    Zlib,
}

impl Codec {
    pub fn name(self) -> &'static str {
        match self {
            Codec::Zstd => "zstd-stream",
            Codec::Zlib => "zlib-stream",
        }
    }

    /// The best codec in the client's offer. zstd compresses better and
    /// faster than zlib. `None` keeps the connection uncompressed.
    pub fn negotiate(offer: &str) -> Option<Self> {
        let offered: Vec<&str> = offer.split(',').map(str::trim).collect();
        [Codec::Zstd, Codec::Zlib]
            .into_iter()
            .find(|codec| offered.contains(&codec.name()))
    }
}

/// Both directions of one connection's compression stream.
pub struct Stream {
    encoder: Encoder,
    decoder: Decoder,
}

enum Encoder {
    Zstd(zstd::stream::write::Encoder<'static, Vec<u8>>),
    Zlib(ZlibEncoder<Vec<u8>>),
}

enum Decoder {
    Zstd(zstd::stream::write::Decoder<'static, Limited>),
    Zlib(ZlibDecoder<Limited>),
}

impl Stream {
    pub fn new(codec: Codec) -> io::Result<Self> {
        Ok(match codec {
            Codec::Zstd => {
                let mut encoder = zstd::stream::write::Encoder::new(Vec::new(), ZSTD_LEVEL)?;
                encoder.window_log(ZSTD_WINDOW_LOG)?;
                let mut decoder = zstd::stream::write::Decoder::new(Limited::default())?;
                decoder.window_log_max(ZSTD_MAX_WINDOW_LOG)?;
                Self {
                    encoder: Encoder::Zstd(encoder),
                    decoder: Decoder::Zstd(decoder),
                }
            }
            Codec::Zlib => Self {
                encoder: Encoder::Zlib(ZlibEncoder::new(Vec::new(), Compression::default())),
                decoder: Decoder::Zlib(ZlibDecoder::new(Limited::default())),
            },
        })
    }

    /// Compresses one message into the next flushed chunk of the stream.
    pub fn compress(&mut self, message: &[u8]) -> io::Result<Vec<u8>> {
        let output = match &mut self.encoder {
            Encoder::Zstd(encoder) => {
                encoder.write_all(message)?;
                encoder.flush()?;
                encoder.get_mut()
            }
            Encoder::Zlib(encoder) => {
                encoder.write_all(message)?;
                encoder.flush()?;
                encoder.get_mut()
            }
        };
        Ok(std::mem::take(output))
    }

    /// Decompresses one chunk from the peer. An error leaves the stream
    /// unusable, so the caller must close the connection.
    pub fn decompress(&mut self, chunk: &[u8]) -> io::Result<Vec<u8>> {
        let output = match &mut self.decoder {
            Decoder::Zstd(decoder) => {
                decoder.write_all(chunk)?;
                decoder.flush()?;
                decoder.get_mut()
            }
            Decoder::Zlib(decoder) => {
                decoder.write_all(chunk)?;
                decoder.flush()?;
                decoder.get_mut()
            }
        };
        Ok(std::mem::take(&mut output.0))
    }
}

/// Decompressed output of one message, capped against compression bombs.
#[derive(Default)]
struct Limited(Vec<u8>);

impl Write for Limited {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.0.len() + data.len() > MAX_MESSAGE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Decompressed message is too large",
            ));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_best_offered_codec_wins() {
        assert_eq!(
            Codec::negotiate("zlib-stream, zstd-stream"),
            Some(Codec::Zstd)
        );
        assert_eq!(Codec::negotiate("zlib-stream"), Some(Codec::Zlib));
        assert_eq!(Codec::negotiate("br, zstd"), None);
        assert_eq!(Codec::negotiate(""), None);
    }

    #[test]
    fn messages_share_one_stream_in_both_codecs() {
        for codec in [Codec::Zstd, Codec::Zlib] {
            let (mut sender, mut receiver) =
                (Stream::new(codec).unwrap(), Stream::new(codec).unwrap());
            let message = |id: usize| {
                format!(
                    r#"{{"type":"response","id":"{id}","result":{}}}"#,
                    r#"{"title":"Fix login","directory":"/home/me/project"}"#.repeat(20)
                )
            };
            let first = sender.compress(message(1).as_bytes()).unwrap();
            let second = sender.compress(message(2).as_bytes()).unwrap();
            assert!(first.len() < message(1).len() / 4, "{codec:?}");
            // History from the first message makes the second one smaller.
            assert!(second.len() < first.len(), "{codec:?}");
            assert_eq!(receiver.decompress(&first).unwrap(), message(1).as_bytes());
            assert_eq!(receiver.decompress(&second).unwrap(), message(2).as_bytes());
        }
    }

    #[test]
    fn oversized_and_corrupt_chunks_are_rejected() {
        for codec in [Codec::Zstd, Codec::Zlib] {
            let bomb = Stream::new(codec)
                .unwrap()
                .compress(&vec![b' '; MAX_MESSAGE_BYTES + 1])
                .unwrap();
            assert!(bomb.len() < 64 * 1024);
            assert!(Stream::new(codec).unwrap().decompress(&bomb).is_err());
            assert!(Stream::new(codec)
                .unwrap()
                .decompress(b"not a compressed stream")
                .is_err());
        }
    }
}
