// SPDX-License-Identifier: AGPL-3.0-or-later

//! Re-encode untrusted audio as Ogg Opus (48 kHz, mono or stereo as the source).

use super::native_runtime::ensure_vips_init;
use super::{MediaBytes, MediaError, native_optional_deadline, native_status_error};
use crate::native::{self, FluxerAVOpusOut, NativeStatus, buffer::NativeBuffer};
use libc::{c_double, c_int};

/// Target bitrate for sources with two or more channels (downmixed to stereo).
pub const OPUS_STEREO_BITRATE: c_int = 96_000;
/// Target bitrate for mono sources.
pub const OPUS_MONO_BITRATE: c_int = 64_000;
pub const OPUS_CONTENT_TYPE: &str = "audio/ogg";

#[derive(Debug)]
pub struct OpusAudio {
    pub bytes: MediaBytes,
    pub channels: u32,
    pub duration_seconds: f64,
}

pub fn transcode_audio_to_opus(
    input: &[u8],
    max_duration_seconds: f64,
    max_output_bytes: usize,
    deadline_ms: Option<i64>,
) -> Result<OpusAudio, MediaError> {
    ensure_vips_init()?;
    if input.is_empty() {
        return Err(MediaError::MediaDecodeFailed);
    }
    let mut out = FluxerAVOpusOut::default();
    let rc = unsafe {
        native::fluxer_av_transcode_audio_to_opus(
            input.as_ptr().cast(),
            input.len(),
            OPUS_STEREO_BITRATE,
            OPUS_MONO_BITRATE,
            max_duration_seconds as c_double,
            max_output_bytes,
            native_optional_deadline(deadline_ms),
            &mut out,
        )
    };
    let buffer =
        unsafe { NativeBuffer::from_av_owned_with_resident_bytes(out.data, out.size, out.size) };
    if let Some(error) =
        native_status_error(NativeStatus::from_code(rc), MediaError::MediaDecodeFailed)
    {
        return Err(error);
    }
    let buffer = buffer.ok_or(MediaError::MediaEncodeFailed)?;
    let channels = u32::try_from(out.channels)
        .ok()
        .filter(|channels| matches!(channels, 1 | 2))
        .ok_or(MediaError::MediaEncodeFailed)?;
    if !(out.duration_seconds.is_finite() && out.duration_seconds > 0.0) {
        return Err(MediaError::MediaEncodeFailed);
    }
    Ok(OpusAudio {
        bytes: MediaBytes::from_native(buffer),
        channels,
        duration_seconds: out.duration_seconds,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media_process::audio_duration_seconds;

    /// A 16-bit PCM WAV of a sine tone; channel `n` is offset in pitch so stereo is not mono.
    fn sine_wav(sample_rate: u32, channels: u16, seconds: f64) -> Vec<u8> {
        let frames = (f64::from(sample_rate) * seconds) as u32;
        let data_len = frames * u32::from(channels) * 2;
        let mut wav = Vec::with_capacity(44 + data_len as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&channels.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * u32::from(channels) * 2).to_le_bytes());
        wav.extend_from_slice(&(channels * 2).to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for frame in 0..frames {
            let t = f64::from(frame) / f64::from(sample_rate);
            for channel in 0..channels {
                let pitch = 440.0 + 110.0 * f64::from(channel);
                let sample = (t * pitch * std::f64::consts::TAU).sin() * 0.5 * f64::from(i16::MAX);
                wav.extend_from_slice(&(sample as i16).to_le_bytes());
            }
        }
        wav
    }

    /// Channel count from the OpusHead identification header of the first Ogg page.
    fn opus_head_channels(ogg: &[u8]) -> u8 {
        let head = ogg
            .windows(8)
            .position(|window| window == b"OpusHead")
            .expect("OpusHead");
        ogg[head + 9]
    }

    fn transcode(input: &[u8]) -> Result<OpusAudio, MediaError> {
        transcode_audio_to_opus(input, 60.0, 8 * 1024 * 1024, None)
    }

    #[test]
    fn stereo_wav_becomes_a_much_smaller_stereo_ogg_opus() {
        let wav = sine_wav(44_100, 2, 3.0);
        let opus = transcode(&wav).expect("transcode");
        assert_eq!(&opus.bytes[..4], b"OggS");
        assert_eq!(opus_head_channels(&opus.bytes), 2);
        assert_eq!(opus.channels, 2);
        assert!(
            (opus.duration_seconds - 3.0).abs() < 0.05,
            "{}",
            opus.duration_seconds
        );
        assert!(
            opus.bytes.len() * 8 < wav.len(),
            "{} vs {}",
            opus.bytes.len(),
            wav.len()
        );
        let decoded = audio_duration_seconds(&opus.bytes, None)
            .expect("decode")
            .expect("duration");
        assert!((decoded - 3.0).abs() < 0.05, "{decoded}");
    }

    #[test]
    fn mono_wav_stays_mono() {
        let opus = transcode(&sine_wav(48_000, 1, 1.0)).expect("transcode");
        assert_eq!(opus.channels, 1);
        assert_eq!(opus_head_channels(&opus.bytes), 1);
    }

    #[test]
    fn surround_is_downmixed_to_stereo() {
        let opus = transcode(&sine_wav(48_000, 6, 0.5)).expect("transcode");
        assert_eq!(opus.channels, 2);
    }

    #[test]
    fn output_is_deterministic() {
        let wav = sine_wav(22_050, 2, 0.5);
        let first = transcode(&wav).expect("first");
        let second = transcode(&wav).expect("second");
        assert_eq!(&first.bytes[..], &second.bytes[..]);
    }

    #[test]
    fn an_existing_ogg_opus_can_be_transcoded_again() {
        let once = transcode(&sine_wav(48_000, 2, 1.0)).expect("first");
        let twice = transcode(&once.bytes).expect("second");
        assert_eq!(twice.channels, 2);
        assert!((twice.duration_seconds - 1.0).abs() < 0.05);
    }

    #[test]
    fn undecodable_input_is_rejected() {
        assert_eq!(
            transcode(b"definitely not audio, just some bytes").unwrap_err(),
            MediaError::MediaDecodeFailed
        );
        let mut truncated = sine_wav(48_000, 1, 1.0);
        truncated.truncate(40);
        assert!(transcode(&truncated).is_err());
    }

    #[test]
    fn duration_and_output_limits_are_enforced() {
        let wav = sine_wav(48_000, 1, 2.0);
        assert_eq!(
            transcode_audio_to_opus(&wav, 1.0, 8 * 1024 * 1024, None).unwrap_err(),
            MediaError::StreamTooLong
        );
        assert_eq!(
            transcode_audio_to_opus(&wav, 60.0, 64, None).unwrap_err(),
            MediaError::StreamTooLong
        );
    }
}
