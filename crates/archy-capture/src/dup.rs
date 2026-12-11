//! DXGI Desktop Duplication of one monitor, with the mouse cursor drawn in.
//!
//! Used for exclusive-fullscreen games: Windows Graphics Capture can hide the
//! cursor there (a Windows 11 24H2+ bug), duplication never does. Nothing is
//! injected into the game. Each wanted frame is copied once on the GPU into a
//! small pool of our own textures, so the desktop image is released at once.

use std::cell::{Cell, RefCell};
use std::time::{Duration, Instant};

use windows::core::{Interface, Result};
use windows::Win32::Foundation::{E_FAIL, HWND, POINT, RECT};
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BIND_RENDER_TARGET, D3D11_BOX,
    D3D11_BIND_SHADER_RESOURCE, D3D11_RESOURCE_MISC_GDI_COMPATIBLE, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_DEFAULT,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{
    IDXGIDevice, IDXGIOutput1, IDXGIOutputDuplication, IDXGIResource, IDXGISurface1,
    DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::{ClientToScreen, DeleteObject, HGDIOBJ, HMONITOR};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::UI::WindowsAndMessaging::{
    DrawIconEx, GetClientRect, GetCursorInfo, GetIconInfo, IsIconic, CURSORINFO, CURSOR_SHOWING, DI_NORMAL, HICON, ICONINFO,
};

use crate::grid::SlotGrid;
use crate::Frame;

/// Texture ring: one being filled, the rest possibly still read by the GPU.
const POOL: usize = 3;
/// Give up (the recording ends and restarts) after the duplication stays broken this long.
const GIVE_UP: Duration = Duration::from_secs(10);

struct Open {
    dupl: IDXGIOutputDuplication,
    size: (u32, u32),
    /// Monitor's top-left on the virtual desktop, and its size there (for the cursor).
    origin: (i32, i32),
    desktop: (i32, i32),
    pool: Vec<ID3D11Texture2D>,
}

struct State {
    open: Option<Open>,
    next: usize,
    /// Which frames get a copy; the recorder's pacer grid (see [`SlotGrid`]).
    grid: SlotGrid,
    broken_since: Option<Instant>,
    /// Cursor handle and its hotspot, so GetIconInfo runs once per cursor shape.
    hotspot: (isize, i32, i32),
}

pub struct Dup {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    monitor: HMONITOR,
    cursor: bool,
    /// Record just this window's area of the monitor, not the whole desktop around it.
    window: Option<HWND>,
    freq: i64,
    state: RefCell<State>,
    closed: Cell<bool>,
    pub width: u32,
    pub height: u32,
}

fn open(device: &ID3D11Device, monitor: HMONITOR) -> Result<Open> {
    let dxgi: IDXGIDevice = device.cast()?;
    let adapter = unsafe { dxgi.GetAdapter()? };
    let mut i = 0;
    loop {
        // Runs out with DXGI_ERROR_NOT_FOUND when the monitor isn't on this GPU.
        let out = unsafe { adapter.EnumOutputs(i)? };
        let desc = unsafe { out.GetDesc()? };
        i += 1;
        if desc.Monitor != monitor {
            continue;
        }
        let out1: IDXGIOutput1 = out.cast()?;
        let dupl = unsafe { out1.DuplicateOutput(device)? };
        let d = unsafe { dupl.GetDesc() };
        if d.ModeDesc.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
            return Err(E_FAIL.into()); // HDR / 10-bit desktop: let the caller use WGC
        }
        let (w, h) = (d.ModeDesc.Width, d.ModeDesc.Height);
        let r = desc.DesktopCoordinates;
        let tex = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: D3D11_RESOURCE_MISC_GDI_COMPATIBLE.0 as u32,
        };
        let mut pool = Vec::with_capacity(POOL);
        for _ in 0..POOL {
            let mut t = None;
            unsafe { device.CreateTexture2D(&tex, None, Some(&mut t))? };
            pool.push(t.ok_or_else(|| windows::core::Error::from(E_FAIL))?);
        }
        return Ok(Open {
            dupl,
            size: (w, h),
            origin: (r.left, r.top),
            desktop: ((r.right - r.left).max(1), (r.bottom - r.top).max(1)),
            pool,
        });
    }
}

/// QPC ticks to 100 ns units without overflowing.
fn to_100ns(ticks: i64, freq: i64) -> i64 {
    (ticks / freq) * 10_000_000 + (ticks % freq) * 10_000_000 / freq
}

/// The game window's client area as (left, top, width, height) in the monitor's own
/// pixels, or `None` when it is gone, minimised, tiny, or fills the monitor anyway.
fn window_area(hwnd: HWND, o: &Open) -> Option<(u32, u32, u32, u32)> {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            return None;
        }
        let mut c = RECT::default();
        GetClientRect(hwnd, &mut c).ok()?;
        let mut tl = POINT { x: 0, y: 0 };
        if !ClientToScreen(hwnd, &mut tl).as_bool() {
            return None;
        }
        crop_box((tl.x, tl.y), (c.right, c.bottom), o.origin, o.desktop, o.size)
    }
}

/// `tl`: client area's top-left on the desktop, `client`: its size, `origin`/`desktop`: the
/// monitor's place and size there, `size`: the monitor's real pixels.
fn crop_box(tl: (i32, i32), client: (i32, i32), origin: (i32, i32), desktop: (i32, i32), size: (u32, u32)) -> Option<(u32, u32, u32, u32)> {
    let sx = size.0 as f32 / desktop.0 as f32;
    let sy = size.1 as f32 / desktop.1 as f32;
    let at = |v: i32, o: i32, k: f32, max: u32| (((v - o) as f32 * k).round() as i32).clamp(0, max as i32);
    let (left, top) = (at(tl.0, origin.0, sx, size.0), at(tl.1, origin.1, sy, size.1));
    let (right, bottom) = (at(tl.0 + client.0, origin.0, sx, size.0), at(tl.1 + client.1, origin.1, sy, size.1));
    let (w, h) = ((right - left) as u32, (bottom - top) as u32);
    // A fullscreen game: the whole monitor, no copy offset needed.
    if w < 64 || h < 64 || (w == size.0 && h == size.1) {
        return None;
    }
    Some((left as u32, top as u32, w, h))
}

#[cfg(test)]
mod tests {
    use super::crop_box;

    #[test]
    fn windowed_game_is_cropped_to_its_area() {
        let b = crop_box((320, 180), (1280, 720), (0, 0), (1920, 1080), (1920, 1080));
        assert_eq!(b, Some((320, 180, 1280, 720)));
    }

    #[test]
    fn fullscreen_or_tiny_windows_use_the_whole_monitor() {
        assert_eq!(crop_box((0, 0), (1920, 1080), (0, 0), (1920, 1080), (1920, 1080)), None);
        assert_eq!(crop_box((10, 10), (32, 32), (0, 0), (1920, 1080), (1920, 1080)), None);
    }

    #[test]
    fn crop_follows_a_second_monitor_and_stays_inside_it() {
        // Monitor at x=1920; window hangs 100 px off its right edge.
        let b = crop_box((3340, 100), (600, 400), (1920, 0), (1920, 1080), (1920, 1080));
        assert_eq!(b, Some((1420, 100, 500, 400)));
    }

    #[test]
    fn dpi_scaled_desktop_maps_to_real_pixels() {
        let b = crop_box((100, 100), (640, 360), (0, 0), (1280, 720), (1920, 1080));
        assert_eq!(b, Some((150, 150, 960, 540)));
    }
}


impl Dup {
    pub fn start(device: &ID3D11Device, monitor: HMONITOR, cursor: bool, window: Option<HWND>, min_interval: Duration) -> Result<Self> {
        let o = open(device, monitor)?;
        let (width, height) = window
            .and_then(|w| window_area(w, &o))
            .map_or(o.size, |(_, _, w, h)| (w, h));
        let mut freq = 0i64;
        unsafe { QueryPerformanceFrequency(&mut freq)? };
        let context = unsafe { device.GetImmediateContext()? };
        Ok(Self {
            device: device.clone(),
            context,
            monitor,
            cursor,
            window,
            freq: freq.max(1),
            state: RefCell::new(State {
                open: Some(o),
                next: 0,
                grid: SlotGrid::new((min_interval.as_nanos() / 100) as i64),
                broken_since: None,
                hotspot: (0, 0, 0),
            }),
            closed: Cell::new(false),
            width,
            height,
        })
    }

    pub fn is_closed(&self) -> bool {
        self.closed.get()
    }

    /// Moves the frame-slot grid onto the recorder's (see [`SlotGrid`]).
    pub fn align_grid(&self, origin: i64, interval: i64) {
        self.state.borrow_mut().grid.align(origin, interval);
    }

    pub fn latest(&self) -> Result<Option<Frame>> {
        self.next(Duration::ZERO)
    }

    /// Waits up to `timeout` for a wanted frame. `None`: nothing new in that time
    /// (or the duplication is being rebuilt after a mode change / alt-tab).
    pub fn next(&self, timeout: Duration) -> Result<Option<Frame>> {
        let deadline = Instant::now() + timeout;
        let mut st = self.state.borrow_mut();
        loop {
            if st.open.is_none() {
                match open(&self.device, self.monitor) {
                    Ok(o) => {
                        st.open = Some(o);
                        st.broken_since = None;
                    }
                    Err(_) => {
                        let since = *st.broken_since.get_or_insert_with(Instant::now);
                        if since.elapsed() > GIVE_UP {
                            self.closed.set(true);
                        }
                        std::thread::sleep(timeout.min(Duration::from_millis(200)));
                        return Ok(None);
                    }
                }
            }
            let left = deadline.saturating_duration_since(Instant::now());
            let ms = left.as_micros().div_ceil(1000).max(1) as u32;
            let dupl = st.open.as_ref().expect("opened above").dupl.clone();
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut res: Option<IDXGIResource> = None;
            match unsafe { dupl.AcquireNextFrame(ms, &mut info, &mut res) } {
                Ok(()) => {}
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
                Err(_) => {
                    // Access lost (mode change, alt-tab, another app took it): rebuild.
                    st.open = None;
                    st.broken_since.get_or_insert_with(Instant::now);
                    return Ok(None);
                }
            }
            st.broken_since = None;
            let t = if info.LastPresentTime != 0 {
                to_100ns(info.LastPresentTime, self.freq)
            } else {
                let mut now = 0i64;
                unsafe { let _ = QueryPerformanceCounter(&mut now); }
                to_100ns(now, self.freq)
            };
            // Cursor-only updates are useless without the cursor; frames closer than
            // the wanted interval would only be thrown away, so skip their copy.
            let cursor_only = info.LastPresentTime == 0;
            // On a fixed grid, not "gap since the last kept frame": that aliased a 144 Hz
            // game down to ~48 fps (every 3rd present) and made the clip judder.
            let too_soon = !st.grid.wants(t);
            if (cursor_only && !self.cursor) || too_soon {
                unsafe { let _ = dupl.ReleaseFrame(); }
                if Instant::now() >= deadline {
                    return Ok(None);
                }
                continue;
            }
            let mut area = (0u32, 0u32);
            let copied = (|| -> Result<(ID3D11Texture2D, u32, u32)> {
                let tex: ID3D11Texture2D = res.ok_or_else(|| windows::core::Error::from(E_FAIL))?.cast()?;
                let idx = st.next;
                let o = st.open.as_ref().expect("opened above");
                let dst = o.pool[idx].clone();
                let (w, h) = o.size;
                // Only the window's part of the screen, placed at the top-left: the
                // converter already treats the top-left (width, height) as the picture.
                if let Some((l, t, cw, ch)) = self.window.and_then(|win| window_area(win, o)) {
                    let b = D3D11_BOX { left: l, top: t, front: 0, right: l + cw, bottom: t + ch, back: 1 };
                    area = (l, t);
                    unsafe { self.context.CopySubresourceRegion(&dst, 0, 0, 0, 0, &tex, 0, Some(&b)); self.context.Flush(); }
                    return Ok((dst, cw, ch));
                }
                unsafe { self.context.CopyResource(&dst, &tex); self.context.Flush(); }
                Ok((dst, w, h))
            })();
            unsafe { let _ = dupl.ReleaseFrame(); }
            let (dst, w, h) = copied?;
            st.next = (st.next + 1) % POOL;
            st.grid.take(t);
            if self.cursor {
                self.draw_cursor(&mut st, &dst, area);
            }
            return Ok(Some(Frame { _frame: None, texture: dst, time: t, content_width: w, content_height: h }));
        }
    }

    /// Draws the cursor (when Windows says it's showing) onto `dst`.
    fn draw_cursor(&self, st: &mut State, dst: &ID3D11Texture2D, area: (u32, u32)) {
        unsafe {
            let mut ci = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
            if GetCursorInfo(&mut ci).is_err() || ci.flags.0 & CURSOR_SHOWING.0 == 0 || ci.hCursor.is_invalid() {
                return;
            }
            let Some(o) = st.open.as_ref() else { return };
            let key = ci.hCursor.0 as isize;
            if st.hotspot.0 != key {
                let mut ii = ICONINFO::default();
                let hot = if GetIconInfo(HICON(ci.hCursor.0), &mut ii).is_ok() {
                    for b in [ii.hbmMask, ii.hbmColor] {
                        if !b.is_invalid() {
                            let _ = DeleteObject(HGDIOBJ(b.0));
                        }
                    }
                    (ii.xHotspot as i32, ii.yHotspot as i32)
                } else {
                    (0, 0)
                };
                st.hotspot = (key, hot.0, hot.1);
            }
            let (hx, hy) = (st.hotspot.1, st.hotspot.2);
            // The desktop rectangle can be DPI-virtualised; scale to the real pixels.
            let sx = o.size.0 as f32 / o.desktop.0 as f32;
            let sy = o.size.1 as f32 / o.desktop.1 as f32;
            let x = ((ci.ptScreenPos.x - o.origin.0) as f32 * sx) as i32 - hx - area.0 as i32;
            let y = ((ci.ptScreenPos.y - o.origin.1) as f32 * sy) as i32 - hy - area.1 as i32;
            let Ok(surface) = dst.cast::<IDXGISurface1>() else { return };
            if let Ok(hdc) = surface.GetDC(false) {
                let _ = DrawIconEx(hdc, x, y, HICON(ci.hCursor.0), 0, 0, 0, None, DI_NORMAL);
                let _ = surface.ReleaseDC(None);
            }
        }
    }
}
