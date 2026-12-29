//! Serial C ABI for iOS (Metal) and Android (JNI + GLES 3.0).
//! All `extern "C"` boundaries catch panics and report errors through thread-local `model3d_last_error`.

use model3d_core::{
    Camera, CancelToken, DrawBatch, MaterialDesc, ModelDocument, NATIVE_SUPPORTED_EXTENSIONS,
    OpenOptions, SiblingDirResolver, StandardView, Vertex, can_preview_filename, open_bytes,
};
use std::cell::RefCell;
use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::ptr;
use std::sync::OnceLock;

thread_local! {
    static LAST_ERROR: RefCell<CString> = RefCell::new(CString::new("").unwrap());
}

fn set_last_error(msg: impl AsRef<str>) {
    let sanitized = msg.as_ref().replace('\0', " ");
    let cstr = CString::new(sanitized).unwrap_or_else(|_| CString::new("Unknown error").unwrap());
    LAST_ERROR.with(|slot| *slot.borrow_mut() = cstr);
}

fn clear_last_error() {
    set_last_error("");
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Model3dOpenOptions {
    pub max_file_bytes: u64,
    pub max_triangles: u32,
    pub linear_deflection: f32,
    pub angular_deflection: f32,
    pub allow_sibling_files: bool,
}

#[repr(C)]
pub struct Model3dTextureDesc {
    pub width: u32,
    pub height: u32,
    pub wrap_s: u16,
    pub wrap_t: u16,
    pub is_srgb: bool,
    pub reserved: [u8; 3],
    pub rgba8_pixels: *const u8,
    pub byte_length: usize,
}

#[repr(C)]
pub struct Model3dSceneBuffers {
    pub vertices: *const Vertex,
    pub vertex_count: usize,
    pub indices: *const u32,
    pub index_count: usize,
    pub materials: *const MaterialDesc,
    pub material_count: usize,
    pub texture_count: usize,
    pub opaque_batches: *const DrawBatch,
    pub opaque_batch_count: usize,
    pub transparent_batches: *const DrawBatch,
    pub transparent_batch_count: usize,
    pub bbox_min: [f32; 3],
    pub bbox_max: [f32; 3],
}

fn resolve_options(raw: *const Model3dOpenOptions) -> OpenOptions {
    let mut opts = OpenOptions::default();
    if let Some(o) = unsafe { raw.as_ref() } {
        if o.max_file_bytes > 0 {
            opts.max_file_bytes = o.max_file_bytes;
        }
        if o.max_triangles > 0 {
            opts.max_triangles = o.max_triangles;
        }
        if o.linear_deflection > 0.0 && o.linear_deflection.is_finite() {
            opts.linear_deflection = o.linear_deflection;
        }
        if o.angular_deflection > 0.0 && o.angular_deflection.is_finite() {
            opts.angular_deflection = o.angular_deflection;
        }
        opts.allow_sibling_files = o.allow_sibling_files;
    }
    opts
}

unsafe fn read_cstr<'a>(ptr: *const c_char) -> Option<&'a str> {
    if ptr.is_null() {
        return None;
    }
    unsafe { CStr::from_ptr(ptr) }.to_str().ok()
}

struct ReadOnlyMmap {
    ptr: *mut libc::c_void,
    len: usize,
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileMappingW(file: *mut libc::c_void, security: *mut libc::c_void,
        protect: u32, high: u32, low: u32, name: *const u16) -> *mut libc::c_void;
    fn MapViewOfFile(mapping: *mut libc::c_void, access: u32,
        high: u32, low: u32, bytes: usize) -> *mut libc::c_void;
    fn UnmapViewOfFile(address: *const libc::c_void) -> i32;
    fn CloseHandle(handle: *mut libc::c_void) -> i32;
}

impl ReadOnlyMmap {
    #[cfg(windows)]
    fn open(path: &Path, max_bytes: u64) -> Result<Self, String> {
        use std::os::windows::io::AsRawHandle;
        const PAGE_READONLY: u32 = 2;
        const FILE_MAP_READ: u32 = 4;

        let file = std::fs::File::open(path).map_err(|e| format!("Cannot open model file: {e}"))?;
        let meta = file.metadata().map_err(|e| format!("Cannot stat model file: {e}"))?;
        let size = meta.len();
        if !meta.is_file() {
            return Err("Model path is not a regular file".to_string());
        }
        if size == 0 {
            return Err("Model file is empty".to_string());
        }
        if size > max_bytes || size > isize::MAX as u64 {
            return Err(format!("Model size ({size} bytes) exceeds limit ({max_bytes} bytes)"));
        }
        let len = size as usize;
        // 视图持有映射对象的引用，文件和映射句柄可在返回前关闭。
        unsafe {
            let mapping = CreateFileMappingW(file.as_raw_handle(), ptr::null_mut(),
                PAGE_READONLY, 0, 0, ptr::null());
            if mapping.is_null() {
                return Err(format!("Cannot create model mapping: {}", std::io::Error::last_os_error()));
            }
            let view = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, len);
            let error = view.is_null().then(std::io::Error::last_os_error);
            CloseHandle(mapping);
            if let Some(e) = error {
                return Err(format!("Failed to memory-map model file: {e}"));
            }
            Ok(Self { ptr: view, len })
        }
    }

    #[cfg(unix)]
    fn open(path: &Path, max_bytes: u64) -> Result<Self, String> {
        let c_path = CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| "File path contains null byte".to_string())?;
        let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(format!(
                "Cannot open model file: {}",
                std::io::Error::last_os_error()
            ));
        }
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let stat_ok = unsafe { libc::fstat(fd, &mut st) } == 0;
        if !stat_ok {
            let err = std::io::Error::last_os_error();
            unsafe { libc::close(fd) };
            return Err(format!("Cannot stat model file: {err}"));
        }
        if ((st.st_mode as u32) & (libc::S_IFMT as u32)) != (libc::S_IFREG as u32) {
            unsafe { libc::close(fd) };
            return Err("Model path is not a regular file".to_string());
        }
        if st.st_size <= 0 {
            unsafe { libc::close(fd) };
            return Err("Model file is empty".to_string());
        }
        let size = st.st_size as u64;
        if size > max_bytes {
            unsafe { libc::close(fd) };
            return Err(format!(
                "Model size ({size} bytes) exceeds limit ({max_bytes} bytes)"
            ));
        }
        let len = size as usize;
        let mapped = unsafe {
            libc::mmap(
                ptr::null_mut(),
                len,
                libc::PROT_READ,
                libc::MAP_PRIVATE,
                fd,
                0,
            )
        };
        unsafe { libc::close(fd) };
        if mapped == libc::MAP_FAILED {
            return Err(format!(
                "Failed to memory-map model file: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(Self { ptr: mapped, len })
    }

    fn as_slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr as *const u8, self.len) }
    }
}

unsafe impl Send for ReadOnlyMmap {}

impl AsRef<[u8]> for ReadOnlyMmap {
    fn as_ref(&self) -> &[u8] {
        self.as_slice()
    }
}

impl Drop for ReadOnlyMmap {
    fn drop(&mut self) {
        if !self.ptr.is_null() && self.len > 0 {
            unsafe {
                #[cfg(windows)]
                UnmapViewOfFile(self.ptr);
                #[cfg(unix)]
                libc::munmap(self.ptr, self.len);
            }
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_last_error() -> *const c_char {
    LAST_ERROR.with(|slot| slot.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_string_free(str_ptr: *mut c_char) {
    if !str_ptr.is_null() {
        let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
            drop(CString::from_raw(str_ptr));
        }));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_can_preview_filename(utf8_filename: *const c_char) -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(name) = (unsafe { read_cstr(utf8_filename) }) else {
            return false;
        };
        can_preview_filename(name)
    }))
    .unwrap_or(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_supported_extensions() -> *const c_char {
    static EXTS: OnceLock<CString> = OnceLock::new();
    EXTS.get_or_init(|| {
        CString::new(NATIVE_SUPPORTED_EXTENSIONS.join(",")).unwrap()
    })
    .as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_cancel_token_new() -> *mut CancelToken {
    Box::into_raw(Box::new(CancelToken::new()))
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_cancel_trigger(token: *const CancelToken) {
    if let Some(t) = unsafe { token.as_ref() } {
        t.trigger();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_cancel_token_free(token: *mut CancelToken) {
    if !token.is_null() {
        unsafe { drop(Box::from_raw(token)) };
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_open_path(
    utf8_file_path: *const c_char,
    utf8_logical_filename: *const c_char,
    options: *const Model3dOpenOptions,
    cancel_token: *const CancelToken,
) -> *mut ModelDocument {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let Some(path_str) = (unsafe { read_cstr(utf8_file_path) }) else {
            set_last_error("Invalid or null UTF-8 file path");
            return ptr::null_mut();
        };
        let opts = resolve_options(options);
        let cancel = unsafe { cancel_token.as_ref() };
        let path = Path::new(path_str);
        let logical = unsafe { read_cstr(utf8_logical_filename) }
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(path_str)
            });

        let mapped = match ReadOnlyMmap::open(path, opts.max_file_bytes) {
            Ok(m) => m,
            Err(e) => {
                set_last_error(e);
                return ptr::null_mut();
            }
        };

        let resolver = if opts.allow_sibling_files {
            path.parent()
                .and_then(|dir| SiblingDirResolver::new(dir, opts.max_file_bytes))
        } else {
            None
        };
        let res_ref = resolver
            .as_ref()
            .map(|r| r as &dyn model3d_core::ResourceResolver);

        match open_bytes(mapped.as_slice(), logical, &opts, res_ref, cancel) {
            Ok(doc) => Box::into_raw(Box::new(doc)),
            Err(e) => {
                set_last_error(e);
                ptr::null_mut()
            }
        }
    }))
    .unwrap_or_else(|_| {
        set_last_error("Internal panic while opening 3D model path");
        ptr::null_mut()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_open_bytes(
    bytes: *const u8,
    length: usize,
    utf8_logical_filename: *const c_char,
    options: *const Model3dOpenOptions,
    cancel_token: *const CancelToken,
) -> *mut ModelDocument {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        if bytes.is_null() || length == 0 {
            set_last_error("Null or empty model byte buffer");
            return ptr::null_mut();
        }
        let Some(logical) = (unsafe { read_cstr(utf8_logical_filename) }) else {
            set_last_error("Invalid or null logical filename");
            return ptr::null_mut();
        };
        let opts = resolve_options(options);
        let cancel = unsafe { cancel_token.as_ref() };
        let slice = unsafe { std::slice::from_raw_parts(bytes, length) };
        match open_bytes(slice, logical, &opts, None, cancel) {
            Ok(doc) => Box::into_raw(Box::new(doc)),
            Err(e) => {
                set_last_error(e);
                ptr::null_mut()
            }
        }
    }))
    .unwrap_or_else(|_| {
        set_last_error("Internal panic while opening 3D model bytes");
        ptr::null_mut()
    })
}

pub type Model3dOnlineGrantCallback = extern "C" fn(
    user_data: *mut std::ffi::c_void,
    public_key_32: *const u8,
    out_grant_136: *mut u8,
    out_error: *mut c_char,
    out_error_capacity: usize,
) -> bool;

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_open_protected_path(
    utf8_file_path: *const c_char,
    utf8_logical_filename: *const c_char,
    options: *const Model3dOpenOptions,
    cancel_token: *const CancelToken,
    grant_callback: Option<Model3dOnlineGrantCallback>,
    user_data: *mut std::ffi::c_void,
) -> *mut ModelDocument {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let Some(path_str) = (unsafe { read_cstr(utf8_file_path) }) else {
            set_last_error("Invalid or null UTF-8 file path");
            return ptr::null_mut();
        };
        let Some(callback) = grant_callback else {
            set_last_error("Missing online grant callback");
            return ptr::null_mut();
        };
        let opts = resolve_options(options);
        let cancel = unsafe { cancel_token.as_ref() };
        if cancel.is_some_and(CancelToken::is_cancelled) {
            set_last_error("CANCELLED");
            return ptr::null_mut();
        }
        let path = Path::new(path_str);
        let logical = unsafe { read_cstr(utf8_logical_filename) }
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(path_str)
            });

        #[cfg(not(any(target_os = "android", target_os = "ios", target_os = "windows")))]
        {
            let _ = (callback, user_data, opts, logical, path);
            set_last_error("Phoenix native decryption is not linked on this target");
            return ptr::null_mut();
        }

        #[cfg(any(target_os = "android", target_os = "ios", target_os = "windows"))]
        {
            // Phoenix ciphertext carries a 512 B .. 16 MiB header before the plaintext body.
            let max_cipher_bytes = opts.max_file_bytes.saturating_add(16 * 1024 * 1024);
            let mapped = match ReadOnlyMmap::open(path, max_cipher_bytes) {
                Ok(m) => m,
                Err(e) => {
                    set_last_error(e);
                    return ptr::null_mut();
                }
            };

            let mut callback_error: Option<String> = None;
            let source = match phoenix_io::FileSource::open_online(
                mapped,
                opts.max_file_bytes as usize,
                |public_key| {
                    if public_key.len() != 32 {
                        callback_error = Some("无效的临时公钥长度".to_string());
                        return Err("GRANT_CALLBACK_FAILED");
                    }
                    let mut grant = [0u8; 136];
                    let mut err_buf = [0u8; 512];
                    let ok = callback(
                        user_data,
                        public_key.as_ptr(),
                        grant.as_mut_ptr(),
                        err_buf.as_mut_ptr() as *mut c_char,
                        err_buf.len(),
                    );
                    if !ok {
                        let msg = unsafe { CStr::from_ptr(err_buf.as_ptr() as *const c_char) }
                            .to_str()
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        if !msg.is_empty() {
                            callback_error = Some(msg);
                        }
                        return Err("GRANT_CALLBACK_FAILED");
                    }
                    Ok(grant)
                },
            ) {
                Ok(src) => src,
                Err(err) => {
                    if let Some(msg) = callback_error {
                        set_last_error(msg);
                    } else {
                        set_last_error(err);
                    }
                    return ptr::null_mut();
                }
            };

            if cancel.is_some_and(CancelToken::is_cancelled) {
                set_last_error("CANCELLED");
                return ptr::null_mut();
            }

            let mut plain = zeroize::Zeroizing::new(vec![0u8; source.size()]);
            if let Err(e) = source.read(0, &mut plain) {
                set_last_error(format!("受控模型解密失败: {e}"));
                return ptr::null_mut();
            }
            drop(source);

            match open_bytes(&plain, logical, &opts, None, cancel) {
                Ok(doc) => Box::into_raw(Box::new(doc)),
                Err(e) => {
                    set_last_error(e);
                    ptr::null_mut()
                }
            }
        }
    }))
    .unwrap_or_else(|_| {
        set_last_error("Internal panic while opening protected 3D model path");
        ptr::null_mut()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_release_cpu_buffers(doc: *mut ModelDocument) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if let Some(d) = unsafe { doc.as_mut() } {
            d.release_cpu_buffers();
        }
    }));
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_free(doc: *mut ModelDocument) {
    if !doc.is_null() {
        let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
            drop(Box::from_raw(doc));
        }));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_scene_buffers(
    doc: *const ModelDocument,
    out_buffers: *mut Model3dSceneBuffers,
) -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let (Some(d), Some(out)) = (unsafe { doc.as_ref() }, unsafe { out_buffers.as_mut() }) else {
            set_last_error("Null pointer passed to model3d_document_scene_buffers");
            return false;
        };
        *out = Model3dSceneBuffers {
            vertices: if d.vertices.is_empty() { ptr::null() } else { d.vertices.as_ptr() },
            vertex_count: d.vertices.len(),
            indices: if d.indices.is_empty() { ptr::null() } else { d.indices.as_ptr() },
            index_count: d.indices.len(),
            materials: if d.materials.is_empty() { ptr::null() } else { d.materials.as_ptr() },
            material_count: d.materials.len(),
            texture_count: d.textures.len(),
            opaque_batches: if d.opaque_batches.is_empty() { ptr::null() } else { d.opaque_batches.as_ptr() },
            opaque_batch_count: d.opaque_batches.len(),
            transparent_batches: if d.transparent_batches.is_empty() { ptr::null() } else { d.transparent_batches.as_ptr() },
            transparent_batch_count: d.transparent_batches.len(),
            bbox_min: d.bbox_min,
            bbox_max: d.bbox_max,
        };
        true
    }))
    .unwrap_or(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_texture(
    doc: *const ModelDocument,
    index: usize,
    out_tex: *mut Model3dTextureDesc,
) -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let (Some(d), Some(out)) = (unsafe { doc.as_ref() }, unsafe { out_tex.as_mut() }) else {
            set_last_error("Null pointer passed to model3d_document_texture");
            return false;
        };
        let Some(tex) = d.textures.get(index) else {
            set_last_error("Texture index out of bounds");
            return false;
        };
        *out = Model3dTextureDesc {
            width: tex.width,
            height: tex.height,
            wrap_s: tex.wrap_s,
            wrap_t: tex.wrap_t,
            is_srgb: tex.is_srgb,
            reserved: [0; 3],
            rgba8_pixels: tex.rgba8_pixels.as_ptr(),
            byte_length: tex.rgba8_pixels.len(),
        };
        true
    }))
    .unwrap_or(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_nodes_json(doc: *const ModelDocument) -> *mut c_char {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let Some(d) = (unsafe { doc.as_ref() }) else {
            set_last_error("Null document");
            return ptr::null_mut();
        };
        match serde_json::to_string(&d.nodes) {
            Ok(json) => CString::new(json).map(CString::into_raw).unwrap_or(ptr::null_mut()),
            Err(e) => {
                set_last_error(e.to_string());
                ptr::null_mut()
            }
        }
    }))
    .unwrap_or(ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_metrics_json(doc: *const ModelDocument) -> *mut c_char {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let Some(d) = (unsafe { doc.as_ref() }) else {
            set_last_error("Null document");
            return ptr::null_mut();
        };
        match serde_json::to_string(&d.metrics) {
            Ok(json) => CString::new(json).map(CString::into_raw).unwrap_or(ptr::null_mut()),
            Err(e) => {
                set_last_error(e.to_string());
                ptr::null_mut()
            }
        }
    }))
    .unwrap_or(ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_animations_json(doc: *const ModelDocument) -> *mut c_char {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let Some(d) = (unsafe { doc.as_ref() }) else {
            set_last_error("Null document");
            return ptr::null_mut();
        };
        let clips = d.animation_clips_info();
        match serde_json::to_string(&clips) {
            Ok(json) => CString::new(json).map(CString::into_raw).unwrap_or(ptr::null_mut()),
            Err(e) => {
                set_last_error(e.to_string());
                ptr::null_mut()
            }
        }
    }))
    .unwrap_or(ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_set_animation_time(
    doc: *mut ModelDocument,
    clip_index: u32,
    time_seconds: f32,
) -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let Some(d) = (unsafe { doc.as_mut() }) else {
            set_last_error("Null document");
            return false;
        };
        d.set_animation_time(clip_index as usize, time_seconds)
    }))
    .unwrap_or(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_set_node_visible(
    doc: *mut ModelDocument,
    node_id: u32,
    visible: bool,
) -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let Some(d) = (unsafe { doc.as_mut() }) else {
            set_last_error("Null document");
            return false;
        };
        d.set_node_visible(node_id, visible)
    }))
    .unwrap_or(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_fit_camera(
    doc: *const ModelDocument,
    preset: u32,
    viewport_width: u32,
    viewport_height: u32,
    orthographic: bool,
    out_camera: *mut Camera,
) -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let (Some(d), Some(out)) = (unsafe { doc.as_ref() }, unsafe { out_camera.as_mut() }) else {
            set_last_error("Null pointer passed to model3d_document_fit_camera");
            return false;
        };
        *out = d.fit_camera(
            StandardView::from_u32(preset),
            viewport_width,
            viewport_height,
            orthographic,
        );
        true
    }))
    .unwrap_or(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_camera_matrices(
    doc: *const ModelDocument,
    camera: *const Camera,
    viewport_width: u32,
    viewport_height: u32,
    out_view_matrix: *mut f32,
    out_proj_matrix: *mut f32,
) -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        clear_last_error();
        let (Some(d), Some(cam)) = (unsafe { doc.as_ref() }, unsafe { camera.as_ref() }) else {
            set_last_error("Null pointer passed to model3d_camera_matrices");
            return false;
        };
        if out_view_matrix.is_null() || out_proj_matrix.is_null() {
            set_last_error("Null output matrix pointer");
            return false;
        }
        let (view, proj) = d.camera_matrices(cam, viewport_width, viewport_height);
        unsafe {
            ptr::copy_nonoverlapping(view.as_ptr(), out_view_matrix, 16);
            ptr::copy_nonoverlapping(proj.as_ptr(), out_proj_matrix, 16);
        }
        true
    }))
    .unwrap_or(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn model3d_document_sort_transparent(
    doc: *const ModelDocument,
    camera: *const Camera,
    out_sorted_indices: *mut u32,
    capacity: usize,
) -> usize {
    catch_unwind(AssertUnwindSafe(|| {
        let (Some(d), Some(cam)) = (unsafe { doc.as_ref() }, unsafe { camera.as_ref() }) else {
            return 0;
        };
        if out_sorted_indices.is_null() || capacity == 0 {
            return 0;
        }
        let slice = unsafe { std::slice::from_raw_parts_mut(out_sorted_indices, capacity) };
        d.sort_transparent(cam, slice)
    }))
    .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn repo_fixture(rel: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("tests/fixtures")
            .join(rel)
    }

    fn sample_ascii_stl() -> &'static [u8] {
        b"solid unit_cube
facet normal 0 0 1
  outer loop
    vertex 0 0 10
    vertex 10 0 10
    vertex 10 10 10
  endloop
endfacet
facet normal 0 0 1
  outer loop
    vertex 0 0 10
    vertex 10 10 10
    vertex 0 10 10
  endloop
endfacet
endsolid unit_cube"
    }

    #[test]
    fn opens_stl_via_c_abi_and_releases_cpu_buffers() {
        let name = CString::new("cube.stl").unwrap();
        let data = sample_ascii_stl();
        let doc = model3d_document_open_bytes(data.as_ptr(), data.len(), name.as_ptr(), ptr::null(), ptr::null());
        assert!(!doc.is_null(), "STL failed: {:?}", unsafe { CStr::from_ptr(model3d_last_error()) });

        let mut bufs: Model3dSceneBuffers = unsafe { std::mem::zeroed() };
        assert!(model3d_document_scene_buffers(doc, &mut bufs));
        assert_eq!(bufs.vertex_count, 6);
        assert_eq!(bufs.index_count, 6);
        assert_eq!(bufs.opaque_batch_count, 1);
        // Z-up (0..10, 0..10, 10) -> Y-up (x:0..10, y:10, z:-10..0)
        assert!((bufs.bbox_min[1] - 10.0).abs() < 1e-4);
        assert!((bufs.bbox_min[2] - (-10.0)).abs() < 1e-4);

        let mut cam: Camera = unsafe { std::mem::zeroed() };
        assert!(model3d_document_fit_camera(doc, 0, 800, 600, true, &mut cam));
        assert!(cam.ortho_unit > 0.0);

        let mut view = [0.0f32; 16];
        let mut proj = [0.0f32; 16];
        assert!(model3d_camera_matrices(doc, &cam, 800, 600, view.as_mut_ptr(), proj.as_mut_ptr()));
        assert!(view.iter().all(|v| v.is_finite()));
        assert!(proj.iter().all(|v| v.is_finite()));

        // Releasing CPU buffers keeps batches, nodes, and camera working.
        model3d_document_release_cpu_buffers(doc);
        assert!(model3d_document_scene_buffers(doc, &mut bufs));
        assert_eq!(bufs.vertex_count, 0);
        assert_eq!(bufs.opaque_batch_count, 1);
        assert!(model3d_document_fit_camera(doc, 1, 800, 600, false, &mut cam));

        model3d_document_free(doc);
    }

    #[test]
    fn parses_all_pure_rust_formats_and_transparent_sorting() {
        let opts = OpenOptions::default();

        // 1. OBJ with two groups
        let obj = b"o PartA\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\no PartB\nv 0 0 2\nv 1 0 2\nv 0 1 2\nf 4 5 6\n";
        let doc = open_bytes(obj, "two_parts.obj", &opts, None, None).unwrap();
        assert_eq!(doc.nodes.len(), 2);
        assert_eq!(doc.opaque_batches.len(), 2);

        // 2. PLY ASCII with vertex colors
        let ply = b"ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0 255 0 0\n1 0 0 0 255 0\n0 1 0 0 0 255\n3 0 1 2\n";
        let doc = open_bytes(ply, "tri.ply", &opts, None, None).unwrap();
        assert_eq!(doc.metrics.triangle_count, 1);

        // 3. OFF with inline comment and transparent face
        let off = b"OFF # comment\n4 2 0\n0 0 0\n1 0 0\n0 1 0\n0 0 5\n3 0 1 2 255 0 0 128 # half alpha\n3 0 1 3 0 255 0 255\n";
        let doc = open_bytes(off, "mixed.off", &opts, None, None).unwrap();
        assert_eq!(doc.opaque_batches.len(), 1);
        assert_eq!(doc.transparent_batches.len(), 1);

        // 4. dotbim JSON with transparent elements sorted back-to-front
        let bim = br#"{
          "schema_version":"1.1.0",
          "meshes":[{"mesh_id":0,"coordinates":[0,0,0, 1,0,0, 0,1,0],"indices":[0,1,2]}],
          "elements":[
            {"mesh_id":0,"vector":{"x":0,"y":0,"z":0},"color":{"r":255,"g":0,"b":0,"a":120},"type":"Near"},
            {"mesh_id":0,"vector":{"x":0,"y":10,"z":0},"color":{"r":0,"g":0,"b":255,"a":120},"type":"Far"}
          ]
        }"#;
        let doc = open_bytes(bim, "scene.bim", &opts, None, None).unwrap();
        assert_eq!(doc.transparent_batches.len(), 2);
        // After Z-up -> Y-up, Near is at z=0, Far is at z=-10. Eye at z=+20 looking toward -Z: Far is farther!
        let cam = Camera {
            eye: [0.0, 0.0, 20.0],
            target: [0.0, 0.0, -5.0],
            up: [0.0, 1.0, 0.0],
            ortho_unit: 0.1,
            fov_y_radians: 0.785,
            near_plane: 0.1,
            far_plane: 100.0,
            orthographic: false,
        };
        let mut order = [0u32; 4];
        let count = doc.sort_transparent(&cam, &mut order);
        assert_eq!(count, 2);
        assert_eq!(order[0], 1, "Farther transparent batch must draw first");
        assert_eq!(order[1], 0);

        // 5. AMF raw XML
        let amf = br#"<amf unit="millimeter"><object id="0"><mesh><vertices>
          <vertex><coordinates><x>0</x><y>0</y><z>0</z></coordinates></vertex>
          <vertex><coordinates><x>2</x><y>0</y><z>0</z></coordinates></vertex>
          <vertex><coordinates><x>0</x><y>2</y><z>0</z></coordinates></vertex>
        </vertices><volume><triangle><v1>0</v1><v2>1</v2><v3>2</v3></triangle></volume></mesh></object></amf>"#;
        let doc = open_bytes(amf, "part.amf", &opts, None, None).unwrap();
        assert_eq!(doc.metrics.triangle_count, 1);

        // 6. VRML97 (.wrl)
        let wrl = b"#VRML V2.0 utf8\nTransform { translation 1 2 3 children [ Shape { appearance Appearance { material Material { diffuseColor 0.2 0.6 0.9 } } geometry Box { size 2 2 2 } } ] }\n";
        let doc = open_bytes(wrl, "box.wrl", &opts, None, None).unwrap();
        assert_eq!(doc.metrics.triangle_count, 12);

        // 7. Collada (.dae) with Z_UP
        let dae = br##"<COLLADA version="1.4.1"><asset><up_axis>Z_UP</up_axis></asset>
          <library_geometries><geometry id="g1"><mesh>
            <source id="p"><float_array id="pa" count="9">0 0 0 1 0 0 0 1 0</float_array></source>
            <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
            <triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>
          </mesh></geometry></library_geometries>
          <library_visual_scenes><visual_scene id="s"><node id="n1"><instance_geometry url="#g1"/></node></visual_scene></library_visual_scenes>
        </COLLADA>"##;
        let doc = open_bytes(dae, "tri.dae", &opts, None, None).unwrap();
        assert_eq!(doc.metrics.triangle_count, 1);

        // 8. GLB binary container with linear COLOR_0 preservation
        let mut bin = Vec::new();
        for f in [0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0] {
            bin.extend_from_slice(&f.to_le_bytes());
        }
        // Linear color [0.5, 0.25, 0.125] must NOT be converted again
        for f in [0.5f32, 0.25, 0.125, 0.5, 0.25, 0.125, 0.5, 0.25, 0.125] {
            bin.extend_from_slice(&f.to_le_bytes());
        }
        let mut json_bytes = format!(
            r#"{{"asset":{{"version":"2.0"}},"buffers":[{{"byteLength":{}}}],"bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":36}},{{"buffer":0,"byteOffset":36,"byteLength":36}}],"accessors":[{{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3"}},{{"bufferView":1,"componentType":5126,"count":3,"type":"VEC3"}}],"meshes":[{{"primitives":[{{"attributes":{{"POSITION":0,"COLOR_0":1}}}}]}}],"nodes":[{{"mesh":0}}],"scenes":[{{"nodes":[0]}}],"scene":0}}"#,
            bin.len()
        )
        .into_bytes();
        while json_bytes.len() % 4 != 0 {
            json_bytes.push(b' ');
        }
        while bin.len() % 4 != 0 {
            bin.push(0);
        }
        let total_len = (12 + 8 + json_bytes.len() + 8 + bin.len()) as u32;
        let mut glb = Vec::with_capacity(total_len as usize);
        glb.extend_from_slice(b"glTF");
        glb.extend_from_slice(&2u32.to_le_bytes());
        glb.extend_from_slice(&total_len.to_le_bytes());
        glb.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
        glb.extend_from_slice(&0x4E4F534Au32.to_le_bytes());
        glb.extend_from_slice(&json_bytes);
        glb.extend_from_slice(&(bin.len() as u32).to_le_bytes());
        glb.extend_from_slice(&0x004E4942u32.to_le_bytes());
        glb.extend_from_slice(&bin);
        let doc = open_bytes(&glb, "linear.glb", &opts, None, None).unwrap();
        assert!((doc.vertices[0].linear_color[0] - 0.5).abs() < 1e-5);
        assert!((doc.vertices[0].linear_color[1] - 0.25).abs() < 1e-5);

        // 9. Binary 3DS minimal mesh
        let mut tri_verts = Vec::new();
        tri_verts.extend_from_slice(&0x4110u16.to_le_bytes());
        tri_verts.extend_from_slice(&(6u32 + 2 + 36).to_le_bytes());
        tri_verts.extend_from_slice(&3u16.to_le_bytes());
        for f in [0.0f32, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 2.0, 0.0] {
            tri_verts.extend_from_slice(&f.to_le_bytes());
        }
        let mut tri_faces = Vec::new();
        tri_faces.extend_from_slice(&0x4120u16.to_le_bytes());
        tri_faces.extend_from_slice(&(6u32 + 2 + 8).to_le_bytes());
        tri_faces.extend_from_slice(&1u16.to_le_bytes());
        for u in [0u16, 1, 2, 0] {
            tri_faces.extend_from_slice(&u.to_le_bytes());
        }
        let mut trimesh = Vec::new();
        trimesh.extend_from_slice(&0x4100u16.to_le_bytes());
        trimesh.extend_from_slice(&((6 + tri_verts.len() + tri_faces.len()) as u32).to_le_bytes());
        trimesh.extend_from_slice(&tri_verts);
        trimesh.extend_from_slice(&tri_faces);
        let mut obj_chunk = Vec::new();
        obj_chunk.extend_from_slice(&0x4000u16.to_le_bytes());
        obj_chunk.extend_from_slice(&((6 + 5 + trimesh.len()) as u32).to_le_bytes());
        obj_chunk.extend_from_slice(b"Box0\0");
        obj_chunk.extend_from_slice(&trimesh);
        let mut edit3ds = Vec::new();
        edit3ds.extend_from_slice(&0x3D3Du16.to_le_bytes());
        edit3ds.extend_from_slice(&((6 + obj_chunk.len()) as u32).to_le_bytes());
        edit3ds.extend_from_slice(&obj_chunk);
        let mut raw_3ds = Vec::new();
        raw_3ds.extend_from_slice(&0x4D4Du16.to_le_bytes());
        raw_3ds.extend_from_slice(&((6 + edit3ds.len()) as u32).to_le_bytes());
        raw_3ds.extend_from_slice(&edit3ds);
        let doc = open_bytes(&raw_3ds, "mesh.3ds", &opts, None, None).unwrap();
        assert_eq!(doc.metrics.triangle_count, 1);

        // 10. ASCII FBX minimal triangle
        let fbx = b"; FBX 7.4.0 project file\nFBXHeaderExtension:  {\n    FBXHeaderVersion: 1003\n    FBXVersion: 7400\n}\nObjects:  {\n    Geometry: 100, \"Geometry::Tri\", \"Mesh\" {\n        Vertices: *9 {\n            a: 0,0,0,10,0,0,0,10,0\n        }\n        PolygonVertexIndex: *3 {\n            a: 0,1,-3\n        }\n    }\n    Model: 200, \"Model::TriNode\", \"Mesh\" {\n        Version: 232\n    }\n}\nConnections:  {\n    C: \"OO\",100,200\n    C: \"OO\",200,0\n}\n";
        let doc = open_bytes(fbx, "tri.fbx", &opts, None, None).unwrap();
        assert_eq!(doc.metrics.triangle_count, 1);
    }

    #[test]
    fn opens_mapped_file_and_checks_size_limit() {
        let path = repo_fixture("3mf/038_lib3mf_RadialRadiator.3mf");
        let size = path.metadata().unwrap().len();
        assert!(ReadOnlyMmap::open(&path, size - 1).is_err());
        let name = CString::new(path.to_str().unwrap()).unwrap();
        let doc = model3d_document_open_path(name.as_ptr(), ptr::null(), ptr::null(), ptr::null());
        assert!(!doc.is_null(), "3MF failed: {:?}", unsafe { CStr::from_ptr(model3d_last_error()) });
        let mut buffers: Model3dSceneBuffers = unsafe { std::mem::zeroed() };
        assert!(model3d_document_scene_buffers(doc, &mut buffers));
        assert!(buffers.index_count >= 36);
        model3d_document_free(doc);
    }

    #[test]
    fn parses_real_repo_sldprt_and_3mf_fixtures() {
        let opts = OpenOptions::default();

        // Real 3MF fixture
        let path_3mf = repo_fixture("3mf/038_lib3mf_RadialRadiator.3mf");
        {
            let bytes = std::fs::read(&path_3mf).unwrap();
            let doc = open_bytes(&bytes, "038_lib3mf_RadialRadiator.3mf", &opts, None, None).unwrap();
            assert!(doc.metrics.triangle_count >= 12);
        }

        // Real SolidWorks opaque fixture
        let path_ball = repo_fixture("ball-tip.sldprt");
        {
            let bytes = std::fs::read(&path_ball).unwrap();
            let doc = open_bytes(&bytes, "ball-tip.sldprt", &opts, None, None).unwrap();
            assert!(doc.metrics.triangle_count > 10);
        }

        // Real SolidWorks glass/transparent fixture
        let path_glass = repo_fixture("glass-box.sldprt");
        {
            let bytes = std::fs::read(&path_glass).unwrap();
            let doc = open_bytes(&bytes, "glass-box.sldprt", &opts, None, None).unwrap();
            assert!(doc.metrics.triangle_count > 10);
            assert!(
                !doc.transparent_batches.is_empty(),
                "Expected transparent batches for glass-box.sldprt"
            );
        }
    }

    #[test]
    fn evaluates_gltf_keyframe_animations_after_cpu_buffer_release() {
        let mut bin = Vec::new();
        // Positions (3 vertices): 36 bytes at offset 0
        for f in [0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0] {
            bin.extend_from_slice(&f.to_le_bytes());
        }
        // Keyframe times [0.0, 2.0]: 8 bytes at offset 36
        for f in [0.0f32, 2.0] {
            bin.extend_from_slice(&f.to_le_bytes());
        }
        // Translation keyframes [0,0,0] -> [10,0,0]: 24 bytes at offset 44
        for f in [0.0f32, 0.0, 0.0, 10.0, 0.0, 0.0] {
            bin.extend_from_slice(&f.to_le_bytes());
        }
        // Rotation keyframes identity -> 90 deg around Z: 32 bytes at offset 68
        let s45 = std::f32::consts::FRAC_1_SQRT_2;
        for f in [0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, s45, s45] {
            bin.extend_from_slice(&f.to_le_bytes());
        }
        let mut json_bytes = format!(
            r#"{{"asset":{{"version":"2.0"}},"buffers":[{{"byteLength":{}}}],"bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":36}},{{"buffer":0,"byteOffset":36,"byteLength":8}},{{"buffer":0,"byteOffset":44,"byteLength":24}},{{"buffer":0,"byteOffset":68,"byteLength":32}}],"accessors":[{{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3"}},{{"bufferView":1,"componentType":5126,"count":2,"type":"SCALAR"}},{{"bufferView":2,"componentType":5126,"count":2,"type":"VEC3"}},{{"bufferView":3,"componentType":5126,"count":2,"type":"VEC4"}}],"meshes":[{{"primitives":[{{"attributes":{{"POSITION":0}}}}]}}],"nodes":[{{"name":"Rotor","mesh":0}}],"scenes":[{{"nodes":[0]}}],"scene":0,"animations":[{{"name":"Spin","samplers":[{{"input":1,"output":2,"interpolation":"LINEAR"}},{{"input":1,"output":3,"interpolation":"LINEAR"}}],"channels":[{{"sampler":0,"target":{{"node":0,"path":"translation"}}}},{{"sampler":1,"target":{{"node":0,"path":"rotation"}}}}]}}]}}"#,
            bin.len()
        )
        .into_bytes();
        while json_bytes.len() % 4 != 0 {
            json_bytes.push(b' ');
        }
        while bin.len() % 4 != 0 {
            bin.push(0);
        }
        let total_len = (12 + 8 + json_bytes.len() + 8 + bin.len()) as u32;
        let mut glb = Vec::with_capacity(total_len as usize);
        glb.extend_from_slice(b"glTF");
        glb.extend_from_slice(&2u32.to_le_bytes());
        glb.extend_from_slice(&total_len.to_le_bytes());
        glb.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
        glb.extend_from_slice(&0x4E4F534Au32.to_le_bytes());
        glb.extend_from_slice(&json_bytes);
        glb.extend_from_slice(&(bin.len() as u32).to_le_bytes());
        glb.extend_from_slice(&0x004E4942u32.to_le_bytes());
        glb.extend_from_slice(&bin);

        let name = CString::new("engine.glb").unwrap();
        let doc = model3d_document_open_bytes(glb.as_ptr(), glb.len(), name.as_ptr(), ptr::null(), ptr::null());
        assert!(!doc.is_null(), "GLB failed: {:?}", unsafe { CStr::from_ptr(model3d_last_error()) });

        let anim_ptr = model3d_document_animations_json(doc);
        assert!(!anim_ptr.is_null());
        let anim_str = unsafe { CStr::from_ptr(anim_ptr) }.to_str().unwrap().to_string();
        model3d_string_free(anim_ptr);
        assert!(anim_str.contains("\"Spin\""), "Unexpected animations JSON: {anim_str}");

        // Release CPU buffers first (just like Android GL upload does), then animate!
        model3d_document_release_cpu_buffers(doc);
        assert!(model3d_document_set_animation_time(doc, 0, 1.0));
        let mut bufs: Model3dSceneBuffers = unsafe { std::mem::zeroed() };
        assert!(model3d_document_scene_buffers(doc, &mut bufs));
        assert_eq!(bufs.opaque_batch_count, 1);
        let batch = unsafe { *bufs.opaque_batches };
        // At t = 1.0 (halfway between 0 and 2), translation X must be 5.0 and rotation 45 deg around Z.
        assert!((batch.world_transform[12] - 5.0).abs() < 1e-4, "tx={}", batch.world_transform[12]);
        assert!((batch.world_transform[0] - s45).abs() < 1e-3, "m00={}", batch.world_transform[0]);
        assert!((batch.world_transform[1] - s45).abs() < 1e-3, "m01={}", batch.world_transform[1]);

        model3d_document_free(doc);
    }

    #[test]
    fn respects_cancellation_and_rejects_unlinked_cpp_formats() {
        let token = model3d_cancel_token_new();
        model3d_cancel_trigger(token);
        let name = CString::new("cube.stl").unwrap();
        let data = sample_ascii_stl();
        let doc = model3d_document_open_bytes(data.as_ptr(), data.len(), name.as_ptr(), ptr::null(), token);
        assert!(doc.is_null());
        let err = unsafe { CStr::from_ptr(model3d_last_error()) }.to_str().unwrap();
        assert_eq!(err, "CANCELLED");
        model3d_cancel_token_free(token);

        let stp = CString::new("gear.step").unwrap();
        let doc = model3d_document_open_bytes(b"ISO-10303-21;".as_ptr(), 13, stp.as_ptr(), ptr::null(), ptr::null());
        assert!(doc.is_null());
        let err = unsafe { CStr::from_ptr(model3d_last_error()) }.to_str().unwrap();
        assert!(err.contains("OpenCASCADE"), "Unexpected step error: {err}");
    }
}
