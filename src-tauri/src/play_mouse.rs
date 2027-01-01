//! Native relative input avoids WebView2's unconfigurable pointer-lock banner.
use std::sync::{atomic::{AtomicBool, AtomicI32, Ordering}, Arc, Mutex};
use tauri::Emitter;

#[derive(Default)]
pub struct PlayMouse(Mutex<Option<Capture>>);
/// `motion`: all the raw motion since the capture started (see play_mouse_take); `start`: when it started, the clock its answers are
/// timed by.
struct Capture { id: String, stop: Arc<AtomicBool>, thread: Option<std::thread::JoinHandle<()>>, motion: Arc<[AtomicI32; 2]>, start: std::time::Instant }
impl Drop for Capture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() { let _ = thread.join(); }
    }
}
/// Lets a capture go without waiting on its thread here: it is told to stop at once (the cursor freed by it within a millisecond or
/// two) and joined on a thread of its own. The commands that end a capture ran on the app's main thread and joined it there, which held
/// the whole window (its drawing, its events) until the capture's thread had undone the cursor clip and its raw input and told the page:
/// the pause on leaving Play mode with Esc.
fn release(capture: Option<Capture>) {
    if let Some(c) = capture {
        c.stop.store(true, Ordering::Release);
        std::thread::spawn(move || drop(c));
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::{ffi::c_void, mem::size_of, ptr::null};
    type Hwnd = *mut c_void;
    #[repr(C)] #[derive(Default, Copy, Clone)] struct Point { x: i32, y: i32 }
    #[repr(C)] struct Rect { left: i32, top: i32, right: i32, bottom: i32 }
    #[repr(C)] struct Device { page: u16, usage: u16, flags: u32, target: Hwnd }
    #[repr(C)] #[derive(Default)] struct Message { hwnd: Hwnd, id: u32, wp: usize, lp: isize, time: u32, point: Point, private: u32 }
    #[repr(C)] #[derive(Default)] struct Header { kind: u32, size: u32, device: usize, wp: usize }
    #[repr(C)] #[derive(Default)] struct Mouse { flags: u16, pad: u16, buttons: u32, raw_buttons: u32, x: i32, y: i32, extra: u32 }
    #[repr(C)] #[derive(Default)] struct Input { header: Header, mouse: Mouse }
    #[link(name="user32")]
    extern "system" {
        fn GetCursorPos(point: *mut Point) -> i32;
        fn SetCursorPos(x: i32, y: i32) -> i32;
        fn ClientToScreen(hwnd: Hwnd, point: *mut Point) -> i32;
        fn ClipCursor(rect: *const Rect) -> i32;
        fn GetForegroundWindow() -> Hwnd;
        fn GetAsyncKeyState(key: i32) -> i16;
        fn CreateWindowExW(ex: u32, class: *const u16, name: *const u16, style: u32, x: i32, y: i32, w: i32, h: i32, parent: Hwnd, menu: Hwnd, instance: Hwnd, param: Hwnd) -> Hwnd;
        fn DestroyWindow(hwnd: Hwnd) -> i32;
        fn RegisterRawInputDevices(devices: *const Device, count: u32, size: u32) -> i32;
        fn GetRegisteredRawInputDevices(devices: *mut Device, count: *mut u32, size: u32) -> u32;
        fn PeekMessageW(msg: *mut Message, hwnd: Hwnd, min: u32, max: u32, remove: u32) -> i32;
        fn DispatchMessageW(msg: *const Message) -> isize;
        fn GetRawInputData(handle: Hwnd, command: u32, data: *mut c_void, size: *mut u32, header: u32) -> u32;
        fn MsgWaitForMultipleObjects(count: u32, handles: *const *mut c_void, wait_all: i32, ms: u32, mask: u32) -> u32;
    }

    /// `previous`: a capture this one replaces, let go of by the new thread before it registers its own raw input (so the old one's
    /// restoring of the registration cannot undo the new one's).
    pub fn start(window: tauri::WebviewWindow, x: f64, y: f64, id: String, previous: Option<Capture>) -> Result<Capture, String> {
        // (a failure lets the capture it replaces go too, without waiting on it here)
        let fail = |previous: Option<Capture>, e: String| -> Result<Capture, String> { super::release(previous); Err(e) };
        let hwnd = match window.hwnd() { Ok(h) => h.0 as usize, Err(e) => return fail(previous, e.to_string()) };
        let scale = match window.scale_factor() { Ok(s) => s, Err(e) => return fail(previous, e.to_string()) };
        let mut center = Point { x: (x * scale) as i32, y: (y * scale) as i32 };
        let mut saved = Point::default();
        let focused = unsafe { GetForegroundWindow() as usize == hwnd && GetCursorPos(&mut saved) != 0 && ClientToScreen(hwnd as Hwnd, &mut center) != 0 };
        if !focused { return fail(previous, "The viewer must be focused to capture the mouse".into()); }
        let stop = Arc::new(AtomicBool::new(false));
        let running = stop.clone();
        let capture_id = id.clone();
        let motion: Arc<[AtomicI32; 2]> = Arc::new([AtomicI32::new(0), AtomicI32::new(0)]);
        let moved = motion.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        if let Some(p) = &previous { p.stop.store(true, Ordering::Release); }
        let thread = std::thread::spawn(move || unsafe {
            drop(previous);
            // A thread-owned message-only window receives raw motion even with a stationary cursor.
            let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let sink = CreateWindowExW(0, class.as_ptr(), null(), 0, 0, 0, 0, 0, -3isize as Hwnd, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut());
            let mut count = 0;
            GetRegisteredRawInputDevices(std::ptr::null_mut(), &mut count, size_of::<Device>() as u32);
            let mut devices: Vec<Device> = (0..count).map(|_| Device { page: 0, usage: 0, flags: 0, target: std::ptr::null_mut() }).collect();
            let previous = if count > 0 && GetRegisteredRawInputDevices(devices.as_mut_ptr(), &mut count, size_of::<Device>() as u32) != u32::MAX {
                devices.into_iter().find(|d| d.page == 1 && d.usage == 2)
            } else { None };
            let device = Device { page: 1, usage: 2, flags: 0x100, target: sink }; // RIDEV_INPUTSINK
            if sink.is_null() || RegisterRawInputDevices(&device, 1, size_of::<Device>() as u32) == 0 {
                if !sink.is_null() { DestroyWindow(sink); }
                let _ = ready_tx.send(Err("Could not register native mouse input".to_string()));
                return;
            }
            let rect = Rect { left: center.x, top: center.y, right: center.x + 1, bottom: center.y + 1 };
            let locked = SetCursorPos(center.x, center.y) != 0 && ClipCursor(&rect) != 0;
            let _ = ready_tx.send(if locked { Ok(()) } else { Err("Could not lock the cursor".into()) });
            while locked && !running.load(Ordering::Acquire) {
                if GetForegroundWindow() as usize != hwnd || GetAsyncKeyState(0x1b) < 0 { break; }
                let mut msg = Message::default();
                while PeekMessageW(&mut msg, sink, 0, 0, 1) != 0 {
                    if msg.id == 0xff { // WM_INPUT
                        let mut input = Input::default();
                        let mut bytes = size_of::<Input>() as u32;
                        let read = GetRawInputData(msg.lp as Hwnd, 0x10000003, &mut input as *mut _ as *mut c_void, &mut bytes, size_of::<Header>() as u32);
                        if read == size_of::<Input>() as u32 && input.header.kind == 0 {
                            if input.mouse.flags & 1 == 0 {
                                moved[0].fetch_add(input.mouse.x, Ordering::AcqRel);
                                moved[1].fetch_add(input.mouse.y, Ordering::AcqRel);
                            }
                            if input.mouse.buttons & 0x400 != 0 { // RI_MOUSE_WHEEL, signed WHEEL_DELTA units
                                let wheel = (input.mouse.buttons >> 16) as u16 as i16;
                                let _ = window.emit("play-mouse-wheel", (&id, wheel));
                            }
                            let buttons = input.mouse.buttons & 0x3f; // left/right/middle down/up
                            if buttons != 0 { let _ = window.emit("play-mouse-buttons", (&id, buttons)); }
                        }
                    }
                    DispatchMessageW(&msg);
                }
                // (woken as soon as more input comes, not on a sleep: a 1 ms sleep lasts a whole timer tick, 15.6 ms on Windows unless
                // something has asked for a finer one, and the motion came in lumps of that, so some frames turned twice and some not at all)
                MsgWaitForMultipleObjects(0, null(), 0, 4, 0x04ff); // QS_ALLINPUT
            }
            ClipCursor(null());
            SetCursorPos(saved.x, saved.y);
            let remove = Device { page: 1, usage: 2, flags: 1, target: std::ptr::null_mut() };
            RegisterRawInputDevices(previous.as_ref().unwrap_or(&remove), 1, size_of::<Device>() as u32);
            DestroyWindow(sink);
            let _ = window.emit("play-mouse-released", &id);
        });
        let capture = Capture { id: capture_id, stop, thread: Some(thread), motion, start: std::time::Instant::now() };
        ready_rx.recv().map_err(|e| e.to_string())??;
        Ok(capture)
    }
}

#[tauri::command]
pub fn play_mouse_start(window: tauri::WebviewWindow, state: tauri::State<PlayMouse>, x: f64, y: f64, id: String) -> Result<(), String> {
    let mut capture = state.0.lock().map_err(|e| e.to_string())?;
    let previous = capture.take();
    #[cfg(windows)] { *capture = Some(win::start(window, x, y, id, previous)?); Ok(()) }
    #[cfg(not(windows))] { release(previous); let _ = (window, x, y, id); Err("Native play input requires Windows".into()) }
}

/// All the raw mouse motion so far (x, y counts) and when it was read (ms since the capture started), for the capture `id`: the page
/// turns the view by it as it was a moment ago, in step with its frames however late each answer comes back.
#[tauri::command]
// (async: off the main thread, which may be busy, so a frame's take is never held up)
pub async fn play_mouse_take(state: tauri::State<'_, PlayMouse>, id: String) -> Result<[f64; 3], String> {
    let Ok(capture) = state.0.lock() else { return Ok([-1.0, 0.0, 0.0]) };
    Ok(match capture.as_ref().filter(|c| c.id == id) {
        Some(c) => [c.start.elapsed().as_secs_f64() * 1000.0, c.motion[0].load(Ordering::Acquire) as f64, c.motion[1].load(Ordering::Acquire) as f64],
        None => [-1.0, 0.0, 0.0],
    })
}

#[tauri::command]
pub fn play_mouse_stop(state: tauri::State<PlayMouse>, id: String) {
    // (taken out under the lock, let go of after it, without waiting: see release)
    let taken = match state.0.lock() {
        Ok(mut capture) if capture.as_ref().is_some_and(|c| c.id == id) => capture.take(),
        _ => None,
    };
    release(taken);
}
