#ifndef SWZ_MODEL3D_FFI_H
#define SWZ_MODEL3D_FFI_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct Model3dDocument      Model3dDocument;
typedef struct Model3dCancelToken   Model3dCancelToken;

/* ---------- 1. Error handling, format check & cancellation ---------- */

/** Returns the calling thread's last UTF-8 error message (borrowed; valid until next FFI call on this thread). */
const char* model3d_last_error(void);

/** Frees a heap-allocated UTF-8 string returned by Rust (safe with NULL). */
void model3d_string_free(char* str);

/** Returns true if filename extension is natively previewable in this build. */
bool model3d_can_preview_filename(const char* utf8_filename);

/** Returns a static comma-separated list of natively supported extensions (e.g. "stl,obj,..."). */
const char* model3d_supported_extensions(void);

/** Atomic cancellation token safe to trigger from another thread while parsing runs. */
Model3dCancelToken* model3d_cancel_token_new(void);
void model3d_cancel_trigger(const Model3dCancelToken* token);
void model3d_cancel_token_free(Model3dCancelToken* token);

/* ---------- 2. Document open, limits & lifecycle ---------- */

typedef struct Model3dOpenOptions {
    uint64_t max_file_bytes;       /* Default 256 MiB when 0 */
    uint32_t max_triangles;        /* Default 15,000,000 when 0 */
    float    linear_deflection;    /* Adaptive when <= 0 */
    float    angular_deflection;   /* Default 0.35 rad when <= 0 */
    bool     allow_sibling_files;  /* Read-only sibling .mtl/.bin/textures within same dir */
} Model3dOpenOptions;

Model3dDocument* model3d_document_open_path(
    const char*               utf8_file_path,
    const char*               utf8_logical_filename,
    const Model3dOpenOptions* options,
    const Model3dCancelToken* cancel_token
);

Model3dDocument* model3d_document_open_bytes(
    const uint8_t*            bytes,
    size_t                    length,
    const char*               utf8_logical_filename,
    const Model3dOpenOptions* options,
    const Model3dCancelToken* cancel_token
);

/**
 * Online authorization callback for Phoenix-protected ciphertext files.
 * Called once per open on the worker thread with a fresh 32-byte X25519 public key.
 * Must write 136 bytes (64-byte SWZPHX01 context + 72-byte HPKE sealed grant) into out_grant_136
 * and return true, or write an optional UTF-8 error message into out_error and return false.
 */
typedef bool (*Model3dOnlineGrantCallback)(
    void*          user_data,
    const uint8_t  public_key_32[32],
    uint8_t        out_grant_136[136],
    char*          out_error,
    size_t         out_error_capacity
);

Model3dDocument* model3d_document_open_protected_path(
    const char*                utf8_file_path,
    const char*                utf8_logical_filename,
    const Model3dOpenOptions*  options,
    const Model3dCancelToken*  cancel_token,
    Model3dOnlineGrantCallback grant_callback,
    void*                      user_data
);

/** Releases large CPU vertex/index/texture buffers after GPU upload, retaining node tree & batch metadata. */
void model3d_document_release_cpu_buffers(Model3dDocument* doc);

/** Destroys the document handle after all borrowed pointers and queued operations have completed. */
void model3d_document_free(Model3dDocument* doc);

/* ---------- 3. Contiguous GPU buffer descriptors (zero-copy upload) ---------- */

typedef struct Model3dVertex {
    float position[3];
    float normal[3];
    float uv[2];
    float linear_color[4];
} Model3dVertex;

typedef enum Model3dShadingModel {
    MODEL3D_SHADING_PHONG    = 0,
    MODEL3D_SHADING_PHYSICAL = 1,
    MODEL3D_SHADING_UNLIT    = 2
} Model3dShadingModel;

typedef struct Model3dMaterialDesc {
    float    base_color_linear[4];
    float    emissive_linear[3];
    float    specular_linear[3];
    float    metallic;
    float    roughness;
    float    shininess;
    float    alpha_cutoff;
    int32_t  base_color_tex_index;
    int32_t  normal_tex_index;
    uint32_t shading_model;
    bool     is_transparent;
    bool     double_sided;
    uint8_t  reserved[2];
} Model3dMaterialDesc;

typedef struct Model3dTextureDesc {
    uint32_t       width;
    uint32_t       height;
    uint16_t       wrap_s;
    uint16_t       wrap_t;
    bool           is_srgb;
    uint8_t        reserved[3];
    const uint8_t* rgba8_pixels;
    size_t         byte_length;
} Model3dTextureDesc;

typedef struct Model3dDrawBatch {
    uint32_t node_id;
    uint32_t material_index;
    uint32_t first_index;
    uint32_t index_count;
    float    world_transform[16];
    float    sphere_center[3];
    float    sphere_radius;
    bool     is_transparent;
    bool     visible;
    uint8_t  reserved[2];
} Model3dDrawBatch;

typedef struct Model3dSceneBuffers {
    const Model3dVertex*       vertices;
    size_t                     vertex_count;
    const uint32_t*            indices;
    size_t                     index_count;
    const Model3dMaterialDesc* materials;
    size_t                     material_count;
    size_t                     texture_count;
    const Model3dDrawBatch*    opaque_batches;
    size_t                     opaque_batch_count;
    const Model3dDrawBatch*    transparent_batches;
    size_t                     transparent_batch_count;
    float                      bbox_min[3];
    float                      bbox_max[3];
} Model3dSceneBuffers;

bool model3d_document_scene_buffers(
    const Model3dDocument* doc,
    Model3dSceneBuffers*   out_buffers
);

bool model3d_document_texture(
    const Model3dDocument* doc,
    size_t                 index,
    Model3dTextureDesc*    out_tex
);

/* ---------- 4. Nodes, metrics, camera & per-frame transparent depth sorting ---------- */

char* model3d_document_nodes_json(const Model3dDocument* doc);
char* model3d_document_metrics_json(const Model3dDocument* doc);
char* model3d_document_animations_json(const Model3dDocument* doc);
bool model3d_document_set_node_visible(Model3dDocument* doc, uint32_t node_id, bool visible);
bool model3d_document_set_animation_time(Model3dDocument* doc, uint32_t clip_index, float time_seconds);

typedef enum Model3dStandardView {
    MODEL3D_VIEW_ISO    = 0,
    MODEL3D_VIEW_FRONT  = 1,
    MODEL3D_VIEW_RIGHT  = 2,
    MODEL3D_VIEW_TOP    = 3,
    MODEL3D_VIEW_BACK   = 4,
    MODEL3D_VIEW_LEFT   = 5,
    MODEL3D_VIEW_BOTTOM = 6
} Model3dStandardView;

typedef struct Model3dCamera {
    float eye[3];
    float target[3];
    float up[3];
    float ortho_unit;
    float fov_y_radians;
    float near_plane;
    float far_plane;
    bool  orthographic;
} Model3dCamera;

bool model3d_document_fit_camera(
    const Model3dDocument* doc,
    uint32_t               preset,
    uint32_t               viewport_width,
    uint32_t               viewport_height,
    bool                   orthographic,
    Model3dCamera*         out_camera
);

bool model3d_camera_matrices(
    const Model3dDocument* doc,
    const Model3dCamera*   camera,
    uint32_t               viewport_width,
    uint32_t               viewport_height,
    float                  out_view_matrix[16],
    float                  out_proj_matrix[16]
);

size_t model3d_document_sort_transparent(
    const Model3dDocument* doc,
    const Model3dCamera*   camera,
    uint32_t*              out_sorted_indices,
    size_t                 capacity
);

#ifdef __cplusplus
}
#endif

#endif /* SWZ_MODEL3D_FFI_H */
