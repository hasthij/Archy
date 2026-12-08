//! WASAPI capture loop for one source.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::Arc;

use windows::core::{implement, Error, Interface, Ref, Result, HSTRING};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{CloseHandle, E_FAIL, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, IAgileObject, IAgileObject_Impl, BLOB, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::Com::{CoTaskMemAlloc, CoTaskMemFree, STGM_READ};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;

use crate::aac::{AacEncoder, AacInfo};
use crate::{with_volume, AudioPacket, Source, Volume, CHANNELS, SAMPLE_RATE};

/// A gap longer than this in the device timeline (an idle output device sends
/// nothing) is filled with silence so the track stays continuous and in sync.
const GAP: i64 = 200_000; // 20 ms in 100 ns units
const MAX_FILL: i64 = 20_000_000; // never invent more than 2 s at once

#[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
struct Activated {
    /// Win32 event signalled when activation finishes (no Rust allocation on the callback thread).
    done: isize,
}

// Marker interface: the handler may be called from any thread.
impl IAgileObject_Impl for Activated_Impl {}

impl IActivateAudioInterfaceCompletionHandler_Impl for Activated_Impl {
    fn ActivateCompleted(&self, _op: Ref<IActivateAudioInterfaceAsyncOperation>) -> Result<()> {
        unsafe {
            let _ = SetEvent(HANDLE(self.done as *mut _));
        }
        Ok(())
    }
}

/// Activation objects that must outlive the process-loopback client. Windows
/// keeps using the activation parameters while the client exists and frees the
/// parameter blob itself when the operation is released, so it is allocated with
/// CoTaskMemAlloc and owned by Windows; freeing it from Rust (or too early)
/// corrupted the heap and crashed Archy when recording started.
/// Fields drop in order: the operation (which frees the blob) before the
/// PROPVARIANT that points at it.
struct ActivationData {
    _op: IActivateAudioInterfaceAsyncOperation,
    _handler: IActivateAudioInterfaceCompletionHandler,
    _prop: Box<PROPVARIANT>,
}

/// An IAudioClient that captures one process tree (Windows 10 2004+).
fn process_client(pid: u32) -> Result<(IAudioClient, ActivationData)> {
    // The blob is allocated with CoTaskMemAlloc because Windows frees it itself
    // (CoTaskMemFree) when the activation operation is released.
    let size = std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>();
    let params = unsafe { CoTaskMemAlloc(size) } as *mut AUDIOCLIENT_ACTIVATION_PARAMS;
    if params.is_null() {
        return Err(Error::new(E_FAIL, "out of memory"));
    }
    unsafe {
        params.write(AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                },
            },
        });
    }
    let prop = Box::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: params as *mut u8,
                    },
                },
                ..Default::default()
            }),
        },
    });
    let done = unsafe { CreateEventW(None, true, false, None)? };
    let handler: IActivateAudioInterfaceCompletionHandler = Activated {
        done: done.0 as isize,
    }
    .into();
    let op = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*prop),
            &handler,
        )?
    };
    let waited = unsafe { WaitForSingleObject(done, 5000) };
    unsafe {
        let _ = CloseHandle(done);
    }
    if waited != WAIT_OBJECT_0 {
        return Err(Error::new(E_FAIL, "audio activation timed out"));
    }
    let mut hr = windows::core::HRESULT(0);
    let mut unknown = None;
    unsafe { op.GetActivateResult(&mut hr, &mut unknown)? };
    hr.ok()?;
    let client: IAudioClient = unknown
        .ok_or_else(|| Error::new(E_FAIL, "no audio client"))?
        .cast()?;
    Ok((
        client,
        ActivationData {
            _op: op,
            _handler: handler,
            _prop: prop,
        },
    ))
}

/// A specific device by id, falling back to Windows' default if it's gone
/// (unplugged headset), so a missing device never stops recording.
pub(crate) fn device_client(flow: EDataFlow, id: Option<&str>) -> Result<IAudioClient> {
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let chosen = id
            .filter(|i| !i.is_empty())
            .and_then(|i| enumerator.GetDevice(&HSTRING::from(i)).ok());
        let device = match chosen {
            Some(d) => d,
            None => enumerator.GetDefaultAudioEndpoint(flow, eConsole)?,
        };
        device.Activate(CLSCTX_ALL, None)
    }
}


/// Rates tried, after the device's own, when Windows refuses to convert to 16-bit stereo at it.
/// Some interfaces (a mono 44.1 kHz Minifuse input, for one) only accept a conversion at a high rate.
const FALLBACK_RATES: [u32; 6] = [96_000, 48_000, 44_100, 192_000, 88_200, 32_000];

/// `AUDCLNT_E_UNSUPPORTED_FORMAT`
pub(crate) const UNSUPPORTED_FORMAT: windows::core::HRESULT = windows::core::HRESULT(0x8889_0008u32 as i32);

/// Opens `client` in shared mode as 16-bit stereo, at the device's rate when Windows allows it and
/// otherwise at the first rate it accepts. Returns the rate in use (what the resampler must be told).
pub(crate) fn initialize_shared(client: &IAudioClient, flags: u32, buffer_hns: i64, rate: u32) -> Result<u32> {
    let mut failure = None;
    for r in std::iter::once(rate).chain(FALLBACK_RATES.into_iter().filter(|r| *r != rate)) {
        match unsafe { client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, buffer_hns, 0, &pcm_format(r), None) } {
            Ok(()) => return Ok(r),
            Err(e) if e.code() == UNSUPPORTED_FORMAT => failure = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(failure.expect("the ladder has at least one rate"))
}

/// 16-bit stereo at `rate`: the device's own rate, so Windows only converts
/// the sample format; Archy resamples to the encoder's rate itself.
pub(crate) fn pcm_format(rate: u32) -> WAVEFORMATEX {
    WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM as u16,
        nChannels: CHANNELS as u16,
        nSamplesPerSec: rate,
        nAvgBytesPerSec: rate * CHANNELS * 2,
        nBlockAlign: (CHANNELS * 2) as u16,
        wBitsPerSample: 16,
        cbSize: 0,
    }
}

/// A microphone or output device Windows has, for the device pickers.
#[derive(Clone, Debug)]
pub struct AudioDevice {
    pub id: String,
    pub name: String,
}

/// Id of Windows' current default microphone (`input`) or output device.
pub fn default_device_id(input: bool) -> Option<String> {
    let flow = if input { eCapture } else { eRender };
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
        let device = enumerator.GetDefaultAudioEndpoint(flow, eConsole).ok()?;
        let id = device.GetId().ok()?;
        let s = id.to_string().ok();
        CoTaskMemFree(Some(id.0 as *const _));
        s
    }
}

/// Active microphones (`input`) or output devices, by their Windows names.
pub fn list_devices(input: bool) -> Vec<AudioDevice> {
    let flow = if input { eCapture } else { eRender };
    let list = || -> Result<Vec<AudioDevice>> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let devices = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)?;
            let mut out = Vec::new();
            for i in 0..devices.GetCount()? {
                let device = devices.Item(i)?;
                let id_ptr = device.GetId()?;
                let id = id_ptr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(id_ptr.0 as *const _));
                let name = device
                    .OpenPropertyStore(STGM_READ)
                    .and_then(|store| store.GetValue(&PKEY_Device_FriendlyName))
                    .ok()
                    .and_then(|v| {
                        let p = v.Anonymous.Anonymous.Anonymous.pwszVal;
                        (!p.is_null()).then(|| p.to_string().unwrap_or_default())
                    })
                    .unwrap_or_else(|| id.clone());
                out.push(AudioDevice { id, name });
            }
            Ok(out)
        }
    };
    list().unwrap_or_default()
}

/// Error code of a track that stopped on purpose because Windows' default device changed
/// (not a failure: the track restarts on the new default at once, without an alarm).
pub const DEFAULT_CHANGED: windows::core::HRESULT = windows::core::HRESULT(0x8A5D_0001u32 as i32);
/// A track that stayed open but delivered no audio for too long; restarted quietly, like a device switch.
pub const STALLED: windows::core::HRESULT = windows::core::HRESULT(0x8A5D_0002u32 as i32);

/// A live microphone always delivers packets; none for this long means the device went deaf.
const MIC_STALL: std::time::Duration = std::time::Duration::from_secs(4);
/// An app's loopback is allowed long silences, but a session that never speaks again is rebound.
const APP_STALL: std::time::Duration = std::time::Duration::from_secs(30);

/// Watches for a track that is open but no longer delivering packets.
struct Stall {
    limit: Option<std::time::Duration>,
    last: std::time::Instant,
}

impl Stall {
    fn new(source: &Source) -> Self {
        let limit = match source {
            Source::Microphone { .. } => Some(MIC_STALL),
            Source::Process { .. } => Some(APP_STALL),
            _ => None,
        };
        Self { limit, last: std::time::Instant::now() }
    }

    fn packet(&mut self) {
        self.last = std::time::Instant::now();
    }

    fn stalled(&self) -> bool {
        self.limit.is_some_and(|l| self.last.elapsed() >= l)
    }

    fn error() -> Error {
        Error::new(STALLED, "the track stopped delivering audio")
    }
}

#[cfg(test)]
mod stall_tests {
    use super::*;

    #[test]
    fn only_mic_and_app_tracks_can_stall() {
        let mut s = Stall::new(&Source::Microphone { device: None });
        assert!(!s.stalled());
        s.last -= MIC_STALL;
        assert!(s.stalled());
        s.packet();
        assert!(!s.stalled());
        let mut sys = Stall::new(&Source::System { device: None });
        sys.last -= APP_STALL * 10;
        assert!(!sys.stalled());
        let mut app = Stall::new(&Source::Process { pid: 1 });
        app.last -= MIC_STALL * 2;
        assert!(!app.stalled());
        app.last -= APP_STALL;
        assert!(app.stalled());
    }
}

/// True when the default device is now a different one than at start.
/// `now` None (nothing could be read) never counts as a change.
fn default_moved(start: &Option<String>, now: Option<String>) -> bool {
    now.is_some() && now != *start
}

/// Follows Windows' default microphone / speakers while a track uses "the default":
/// plug in a headset or change the default in Windows and the track moves with it.
pub struct DefaultWatch {
    input: bool,
    start: Option<String>,
    last: std::time::Instant,
}

impl DefaultWatch {
    pub fn new(input: bool) -> Self {
        Self { input, start: default_device_id(input), last: std::time::Instant::now() }
    }

    /// Checked at most once a second (a cheap lookup).
    pub fn changed(&mut self) -> bool {
        if self.last.elapsed() < std::time::Duration::from_secs(1) {
            return false;
        }
        self.last = std::time::Instant::now();
        default_moved(&self.start, default_device_id(self.input))
    }

    /// Looks right now (no one-second wait): used when a track just failed, to tell a switch from a real death.
    pub fn moved_now(&mut self) -> bool {
        self.last = std::time::Instant::now();
        default_moved(&self.start, default_device_id(self.input))
    }

    pub fn error() -> Error {
        Error::new(DEFAULT_CHANGED, "the default device changed")
    }
}

#[cfg(test)]
mod default_tests {
    use super::default_moved;

    #[test]
    fn a_different_default_counts_as_a_change() {
        assert!(default_moved(&Some("a".into()), Some("b".into())));
        assert!(default_moved(&None, Some("b".into())));
    }

    #[test]
    fn same_or_unreadable_default_is_no_change() {
        assert!(!default_moved(&Some("a".into()), Some("a".into())));
        assert!(!default_moved(&Some("a".into()), None));
        assert!(!default_moved(&None, None));
    }
}

/// Runs one source. If it fails while following Windows' default device and that default has
/// just changed, the failure is reported as a switch (`DEFAULT_CHANGED`), not a death.
pub fn run(
    filter: Option<crate::denoise::Filter>,
    source: Source,
    kbps: u32,
    volume: &Volume,
    stop: &Arc<AtomicBool>,
    ready: &SyncSender<Result<AacInfo>>,
    on_packet: &mut dyn FnMut(AudioPacket),
) -> Result<()> {
    let mut watch = match &source {
        Source::System { device: None } => Some(DefaultWatch::new(false)),
        Source::Microphone { device: None } => Some(DefaultWatch::new(true)),
        _ => None,
    };
    let result = run_on(filter, source, kbps, volume, stop, ready, on_packet, &mut watch);
    match result {
        Err(e) if e.code() != DEFAULT_CHANGED && watch.as_mut().is_some_and(DefaultWatch::moved_now) => Err(DefaultWatch::error()),
        other => other,
    }
}

#[allow(clippy::too_many_arguments)]
fn run_on(
    mut filter: Option<crate::denoise::Filter>,
    source: Source,
    kbps: u32,
    volume: &Volume,
    stop: &Arc<AtomicBool>,
    ready: &SyncSender<Result<AacInfo>>,
    on_packet: &mut dyn FnMut(AudioPacket),
    watch: &mut Option<DefaultWatch>,
) -> Result<()> {
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
    crate::audio_thread();
    // `activation` must outlive `client` (see ActivationData); both are dropped
    // explicitly, client first, at the end.
    let mut stall = Stall::new(&source);
    let (client, loopback, activation) = match source {
        Source::System { device } => (device_client(eRender, device.as_deref())?, true, None),
        Source::Process { pid } => {
            let (client, data) = process_client(pid)?;
            (client, true, Some(data))
        }
        Source::Microphone { device } => (device_client(eCapture, device.as_deref())?, false, None),
        Source::Mix { .. } => unreachable!("mixed sources run in mix::run"),
    };
    // Capture at the device's own rate (process loopback has no mix format: it takes the encoder's).
    let mut rate = if activation.is_some() { SAMPLE_RATE } else { crate::resample::device_rate(&client) };
    let mut resampled: Vec<i16> = Vec::new();
    let mut flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK
        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
        | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    if loopback {
        flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
    }
    let event = unsafe { CreateEventW(None, false, false, None)? };
    let result = (|| -> Result<()> {
        unsafe {
            // 200 ms buffer: generous, so a busy PC never loses audio.
            rate = if activation.is_some() {
                client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2_000_000, 0, &pcm_format(rate), None)?;
                rate
            } else {
                initialize_shared(&client, flags, 2_000_000, rate)?
            };
            client.SetEventHandle(event)?;
        }
        let mut resampler = crate::resample::Resampler::new(rate);
        let capture: IAudioCaptureClient = unsafe { client.GetService()? };
        let mut encoder = AacEncoder::new(kbps)?;
        let _ = ready.send(Ok(encoder.info.clone()));
        unsafe { client.Start()? };

        let frame_time = |frames: i64| frames * 10_000_000 / rate as i64;
        let mut next_time: Option<i64> = None;
        let mut silence: Vec<i16> = Vec::new();
        let mut scaled: Vec<i16> = Vec::new();
        let mut filtered: Vec<i16> = Vec::new();
        let mut emit = |data: &[u8], time: i64, duration: i64| {
            on_packet(AudioPacket {
                data,
                time,
                duration,
            })
        };
        while !stop.load(Ordering::Acquire) {
            if watch.as_mut().is_some_and(DefaultWatch::changed) {
                unsafe { let _ = client.Stop(); }
                return Err(DefaultWatch::error());
            }
            if stall.stalled() {
                unsafe { let _ = client.Stop(); }
                return Err(Stall::error());
            }
            // System loopback goes quiet (no events) when nothing plays; the timeout keeps us responsive.
            let _ = unsafe { WaitForSingleObject(event, 100) } == WAIT_OBJECT_0;
            loop {
                let pending = unsafe { capture.GetNextPacketSize()? };
                if pending == 0 {
                    break;
                }
                stall.packet();
                let mut data = std::ptr::null_mut();
                let mut frames = 0u32;
                let mut bflags = 0u32;
                let mut qpc = 0u64;
                unsafe {
                    capture.GetBuffer(&mut data, &mut frames, &mut bflags, None, Some(&mut qpc))?
                };
                let time = qpc as i64;
                // Fill timeline gaps with silence so the track stays continuous.
                if let Some(expected) = next_time {
                    let gap = time - expected;
                    if gap > GAP {
                        let fill = (gap.min(MAX_FILL) * SAMPLE_RATE as i64 / 10_000_000) as usize
                            * CHANNELS as usize;
                        silence.clear();
                        silence.resize(fill, 0);
                        encoder.encode(&silence, expected, &mut emit)?;
                    }
                }
                let samples = frames as usize * CHANNELS as usize;
                if bflags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data.is_null() {
                    silence.clear();
                    silence.resize(samples, 0);
                    if let Some(r) = resampler.as_mut() {
                        resampled.clear();
                        r.process(&silence, &mut resampled);
                        encoder.encode(&resampled, time, &mut emit)?;
                    } else {
                        encoder.encode(&silence, time, &mut emit)?;
                    }
                } else {
                    let mut pcm = unsafe { std::slice::from_raw_parts(data as *const i16, samples) };
                    if let Some(r) = resampler.as_mut() {
                        resampled.clear();
                        r.process(pcm, &mut resampled);
                        pcm = &resampled;
                    }
                    if let Some(f) = filter.as_mut().filter(|f| f.active()) {
                        filtered.clear();
                        filtered.extend_from_slice(pcm);
                        f.process(&mut filtered, CHANNELS as usize);
                        pcm = &filtered;
                    }
                    let pcm = with_volume(pcm, volume.load(Ordering::Relaxed), &mut scaled);
                    encoder.encode(pcm, time, &mut emit)?;
                }
                unsafe { capture.ReleaseBuffer(frames)? };
                next_time = Some(time + frame_time(frames as i64));
            }
        }
        unsafe {
            let _ = client.Stop();
        }
        Ok(())
    })();
    unsafe {
        let _ = CloseHandle(event);
    }
    drop(client);
    drop(activation);
    result
}

