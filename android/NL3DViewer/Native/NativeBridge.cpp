#include "model3d_ffi.h"
#include <GLES3/gl3.h>
#include <jni.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <string>
#include <vector>

namespace {

std::string utf8(JNIEnv *env, jstring str) {
    if (!str) return {};
    jclass stringClass = env->FindClass("java/lang/String");
    jmethodID getBytes = env->GetMethodID(stringClass, "getBytes", "(Ljava/lang/String;)[B");
    jstring enc = env->NewStringUTF("UTF-8");
    auto bytes = static_cast<jbyteArray>(env->CallObjectMethod(str, getBytes, enc));
    std::string out;
    if (bytes && !env->ExceptionCheck()) {
        jsize len = env->GetArrayLength(bytes);
        out.resize(static_cast<size_t>(len));
        if (len > 0) {
            env->GetByteArrayRegion(bytes, 0, len, reinterpret_cast<jbyte *>(out.data()));
        }
    }
    env->DeleteLocalRef(bytes);
    env->DeleteLocalRef(enc);
    env->DeleteLocalRef(stringClass);
    return out;
}

jstring javaString(JNIEnv *env, const char *str) {
    if (!str) return nullptr;
    jclass stringClass = env->FindClass("java/lang/String");
    jmethodID ctor = env->GetMethodID(stringClass, "<init>", "([BLjava/lang/String;)V");
    size_t len = std::strlen(str);
    jbyteArray bytes = env->NewByteArray(static_cast<jsize>(len));
    if (!bytes) {
        env->DeleteLocalRef(stringClass);
        return nullptr;
    }
    if (len > 0) {
        env->SetByteArrayRegion(bytes, 0, static_cast<jsize>(len), reinterpret_cast<const jbyte *>(str));
    }
    jstring enc = env->NewStringUTF("UTF-8");
    auto result = static_cast<jstring>(env->NewObject(stringClass, ctor, bytes, enc));
    env->DeleteLocalRef(bytes);
    env->DeleteLocalRef(enc);
    env->DeleteLocalRef(stringClass);
    return result;
}

void throwError(JNIEnv *env, const char *message) {
    if (env->ExceptionCheck()) return;
    jclass cls = env->FindClass("java/lang/IllegalStateException");
    jmethodID ctor = env->GetMethodID(cls, "<init>", "(Ljava/lang/String;)V");
    jstring msg = javaString(env, message ? message : "Native 3D viewer error");
    auto err = static_cast<jthrowable>(env->NewObject(cls, ctor, msg));
    env->Throw(err);
    env->DeleteLocalRef(err);
    env->DeleteLocalRef(msg);
    env->DeleteLocalRef(cls);
}

inline void *asPtr(jlong v) { return reinterpret_cast<void *>(static_cast<uintptr_t>(v)); }
inline jlong asHandle(const void *p) { return static_cast<jlong>(reinterpret_cast<uintptr_t>(p)); }

void unpackCamera(const float arr[14], Model3dCamera &cam) {
    cam.eye[0] = arr[0]; cam.eye[1] = arr[1]; cam.eye[2] = arr[2];
    cam.target[0] = arr[3]; cam.target[1] = arr[4]; cam.target[2] = arr[5];
    cam.up[0] = arr[6]; cam.up[1] = arr[7]; cam.up[2] = arr[8];
    cam.ortho_unit = arr[9];
    cam.fov_y_radians = arr[10];
    cam.near_plane = arr[11];
    cam.far_plane = arr[12];
    cam.orthographic = arr[13] > 0.5f;
}

void packCamera(const Model3dCamera &cam, float arr[14]) {
    arr[0] = cam.eye[0]; arr[1] = cam.eye[1]; arr[2] = cam.eye[2];
    arr[3] = cam.target[0]; arr[4] = cam.target[1]; arr[5] = cam.target[2];
    arr[6] = cam.up[0]; arr[7] = cam.up[1]; arr[8] = cam.up[2];
    arr[9] = cam.ortho_unit;
    arr[10] = cam.fov_y_radians;
    arr[11] = cam.near_plane;
    arr[12] = cam.far_plane;
    arr[13] = cam.orthographic ? 1.0f : 0.0f;
}

void mulMat4(const float a[16], const float b[16], float out[16]) {
    for (int col = 0; col < 4; ++col) {
        for (int row = 0; row < 4; ++row) {
            out[col * 4 + row] =
                a[row] * b[col * 4] +
                a[4 + row] * b[col * 4 + 1] +
                a[8 + row] * b[col * 4 + 2] +
                a[12 + row] * b[col * 4 + 3];
        }
    }
}

void normalize3(float v[3]) {
    float len = std::sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
    if (len > 1e-6f) {
        v[0] /= len; v[1] /= len; v[2] /= len;
    }
}

GLenum glWrapMode(uint16_t mode) {
    switch (mode) {
        case 1: return GL_CLAMP_TO_EDGE;
        case 2: return GL_MIRRORED_REPEAT;
        default: return GL_REPEAT;
    }
}

struct GrantContext {
    JNIEnv *env;
    jobject provider;
    jmethodID methodId;
};

bool invokeJavaGrantCallback(
    void *userData,
    const uint8_t publicKey32[32],
    uint8_t outGrant136[136],
    char *outError,
    size_t outErrorCapacity
) {
    auto *ctx = static_cast<GrantContext *>(userData);
    JNIEnv *env = ctx->env;
    auto writeErr = [&](const std::string &msg) {
        if (outError && outErrorCapacity > 0) {
            size_t n = std::min(msg.size(), outErrorCapacity - 1);
            std::memcpy(outError, msg.data(), n);
            outError[n] = '\0';
        }
    };

    jbyteArray pubKeyArr = env->NewByteArray(32);
    if (!pubKeyArr) {
        if (env->ExceptionCheck()) env->ExceptionClear();
        writeErr("无法分配临时公钥缓冲区");
        return false;
    }
    env->SetByteArrayRegion(pubKeyArr, 0, 32, reinterpret_cast<const jbyte *>(publicKey32));

    auto grantArr = static_cast<jbyteArray>(
        env->CallObjectMethod(ctx->provider, ctx->methodId, pubKeyArr)
    );
    env->DeleteLocalRef(pubKeyArr);

    if (env->ExceptionCheck()) {
        jthrowable ex = env->ExceptionOccurred();
        env->ExceptionClear();
        std::string msg = "文件在线授权失败";
        if (ex) {
            jclass thrCls = env->FindClass("java/lang/Throwable");
            if (thrCls) {
                jmethodID getMsg = env->GetMethodID(thrCls, "getMessage", "()Ljava/lang/String;");
                if (getMsg) {
                    auto jmsg = static_cast<jstring>(env->CallObjectMethod(ex, getMsg));
                    if (jmsg && !env->ExceptionCheck()) {
                        std::string extracted = utf8(env, jmsg);
                        if (!extracted.empty()) msg = extracted;
                    }
                    if (env->ExceptionCheck()) env->ExceptionClear();
                    env->DeleteLocalRef(jmsg);
                }
                env->DeleteLocalRef(thrCls);
            }
            env->DeleteLocalRef(ex);
        }
        writeErr(msg);
        return false;
    }

    if (!grantArr || env->GetArrayLength(grantArr) != 136) {
        if (grantArr) env->DeleteLocalRef(grantArr);
        writeErr("服务器返回的文件授权数据无效");
        return false;
    }

    env->GetByteArrayRegion(grantArr, 0, 136, reinterpret_cast<jbyte *>(outGrant136));
    env->DeleteLocalRef(grantArr);
    return true;
}

} // namespace

#define JNI_FN(ret, name) extern "C" JNIEXPORT ret JNICALL Java_com_itensoft_nl3dviewer_NL3DNativeBridge_##name

JNI_FN(jboolean, canPreviewFilename)(JNIEnv *env, jclass, jstring filename) {
    std::string name = utf8(env, filename);
    if (env->ExceptionCheck()) return JNI_FALSE;
    return model3d_can_preview_filename(name.c_str()) ? JNI_TRUE : JNI_FALSE;
}

JNI_FN(jstring, supportedExtensions)(JNIEnv *env, jclass) {
    return javaString(env, model3d_supported_extensions());
}

JNI_FN(jlong, cancelTokenNew)(JNIEnv *, jclass) {
    return asHandle(model3d_cancel_token_new());
}

JNI_FN(void, cancelTrigger)(JNIEnv *, jclass, jlong handle) {
    if (handle) model3d_cancel_trigger(static_cast<const Model3dCancelToken *>(asPtr(handle)));
}

JNI_FN(void, cancelTokenFree)(JNIEnv *, jclass, jlong handle) {
    if (handle) model3d_cancel_token_free(static_cast<Model3dCancelToken *>(asPtr(handle)));
}

JNI_FN(jlong, openPath)(JNIEnv *env, jclass, jstring path, jstring logicalName, jlong cancelHandle) {
    std::string filePath = utf8(env, path);
    std::string name = utf8(env, logicalName);
    if (env->ExceptionCheck()) return 0;

    Model3dOpenOptions opts{};
    opts.max_file_bytes = 256ULL * 1024ULL * 1024ULL;
    opts.max_triangles = 15000000U;
    opts.linear_deflection = 0.0f;
    opts.angular_deflection = 0.35f;
    opts.allow_sibling_files = true;

    auto *cancel = cancelHandle ? static_cast<const Model3dCancelToken *>(asPtr(cancelHandle)) : nullptr;
    Model3dDocument *doc = model3d_document_open_path(
        filePath.c_str(),
        name.empty() ? nullptr : name.c_str(),
        &opts,
        cancel
    );
    if (!doc) {
        throwError(env, model3d_last_error());
        return 0;
    }
    return asHandle(doc);
}

JNI_FN(jlong, openProtectedPath)(JNIEnv *env, jclass, jstring path, jstring logicalName, jlong cancelHandle, jobject grantProvider) {
    std::string filePath = utf8(env, path);
    std::string name = utf8(env, logicalName);
    if (env->ExceptionCheck()) return 0;
    if (!grantProvider) {
        throwError(env, "Missing online grant provider");
        return 0;
    }

    jclass providerCls = env->GetObjectClass(grantProvider);
    if (!providerCls) {
        throwError(env, "Failed to resolve online grant provider class");
        return 0;
    }
    jmethodID methodId = env->GetMethodID(providerCls, "requestGrant", "([B)[B");
    env->DeleteLocalRef(providerCls);
    if (!methodId) {
        throwError(env, "Missing requestGrant([B)[B method on OnlineGrantProvider");
        return 0;
    }

    Model3dOpenOptions opts{};
    opts.max_file_bytes = 256ULL * 1024ULL * 1024ULL;
    opts.max_triangles = 15000000U;
    opts.linear_deflection = 0.0f;
    opts.angular_deflection = 0.35f;
    opts.allow_sibling_files = false;

    GrantContext ctx{env, grantProvider, methodId};
    auto *cancel = cancelHandle ? static_cast<const Model3dCancelToken *>(asPtr(cancelHandle)) : nullptr;
    Model3dDocument *doc = model3d_document_open_protected_path(
        filePath.c_str(),
        name.empty() ? nullptr : name.c_str(),
        &opts,
        cancel,
        invokeJavaGrantCallback,
        &ctx
    );
    if (!doc) {
        throwError(env, model3d_last_error());
        return 0;
    }
    return asHandle(doc);
}

JNI_FN(void, documentFree)(JNIEnv *, jclass, jlong docHandle) {
    if (docHandle) model3d_document_free(static_cast<Model3dDocument *>(asPtr(docHandle)));
}

JNI_FN(void, releaseCpuBuffers)(JNIEnv *, jclass, jlong docHandle) {
    if (docHandle) model3d_document_release_cpu_buffers(static_cast<Model3dDocument *>(asPtr(docHandle)));
}

JNI_FN(jstring, nodesJson)(JNIEnv *env, jclass, jlong docHandle) {
    if (!docHandle) return javaString(env, "[]");
    char *json = model3d_document_nodes_json(static_cast<const Model3dDocument *>(asPtr(docHandle)));
    if (!json) {
        throwError(env, model3d_last_error());
        return nullptr;
    }
    jstring result = javaString(env, json);
    model3d_string_free(json);
    return result;
}

JNI_FN(jstring, metricsJson)(JNIEnv *env, jclass, jlong docHandle) {
    if (!docHandle) return javaString(env, "{}");
    char *json = model3d_document_metrics_json(static_cast<const Model3dDocument *>(asPtr(docHandle)));
    if (!json) {
        throwError(env, model3d_last_error());
        return nullptr;
    }
    jstring result = javaString(env, json);
    model3d_string_free(json);
    return result;
}

JNI_FN(jstring, animationsJson)(JNIEnv *env, jclass, jlong docHandle) {
    if (!docHandle) return javaString(env, "[]");
    char *json = model3d_document_animations_json(static_cast<const Model3dDocument *>(asPtr(docHandle)));
    if (!json) {
        throwError(env, model3d_last_error());
        return nullptr;
    }
    jstring result = javaString(env, json);
    model3d_string_free(json);
    return result;
}

JNI_FN(jboolean, setAnimationTime)(JNIEnv *, jclass, jlong docHandle, jint clipIndex, jfloat timeSeconds) {
    if (!docHandle || clipIndex < 0) return JNI_FALSE;
    return model3d_document_set_animation_time(
        static_cast<Model3dDocument *>(asPtr(docHandle)),
        static_cast<uint32_t>(clipIndex),
        static_cast<float>(timeSeconds)
    ) ? JNI_TRUE : JNI_FALSE;
}

JNI_FN(jboolean, setNodeVisible)(JNIEnv *, jclass, jlong docHandle, jint nodeId, jboolean visible) {
    if (!docHandle) return JNI_FALSE;
    return model3d_document_set_node_visible(
        static_cast<Model3dDocument *>(asPtr(docHandle)),
        static_cast<uint32_t>(nodeId),
        visible == JNI_TRUE
    ) ? JNI_TRUE : JNI_FALSE;
}

JNI_FN(jboolean, fitCamera)(JNIEnv *env, jclass, jlong docHandle, jint preset, jint width, jint height, jboolean ortho, jfloatArray outCam) {
    if (!docHandle || !outCam || env->GetArrayLength(outCam) < 14) return JNI_FALSE;
    Model3dCamera cam{};
    if (!model3d_document_fit_camera(
            static_cast<const Model3dDocument *>(asPtr(docHandle)),
            static_cast<uint32_t>(preset),
            static_cast<uint32_t>(std::max(1, width)),
            static_cast<uint32_t>(std::max(1, height)),
            ortho == JNI_TRUE,
            &cam)) {
        return JNI_FALSE;
    }
    float packed[14];
    packCamera(cam, packed);
    env->SetFloatArrayRegion(outCam, 0, 14, packed);
    return JNI_TRUE;
}

JNI_FN(jintArray, uploadSceneToGL)(JNIEnv *env, jclass, jlong docHandle, jint vbo, jint ibo, jfloatArray outBbox6) {
    if (!docHandle) {
        throwError(env, "Null 3D document handle");
        return nullptr;
    }
    auto *doc = static_cast<Model3dDocument *>(asPtr(docHandle));
    Model3dSceneBuffers bufs{};
    if (!model3d_document_scene_buffers(doc, &bufs) || !bufs.vertices || !bufs.indices || bufs.vertex_count == 0 || bufs.index_count == 0) {
        throwError(env, "Model buffers unavailable for GL upload");
        return nullptr;
    }

    glBindBuffer(GL_ARRAY_BUFFER, static_cast<GLuint>(vbo));
    glBufferData(GL_ARRAY_BUFFER, static_cast<GLsizeiptr>(bufs.vertex_count * sizeof(Model3dVertex)), bufs.vertices, GL_STATIC_DRAW);

    glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, static_cast<GLuint>(ibo));
    glBufferData(GL_ELEMENT_ARRAY_BUFFER, static_cast<GLsizeiptr>(bufs.index_count * sizeof(uint32_t)), bufs.indices, GL_STATIC_DRAW);

    if (outBbox6 && env->GetArrayLength(outBbox6) >= 6) {
        float bb[6] = {
            bufs.bbox_min[0], bufs.bbox_min[1], bufs.bbox_min[2],
            bufs.bbox_max[0], bufs.bbox_max[1], bufs.bbox_max[2],
        };
        env->SetFloatArrayRegion(outBbox6, 0, 6, bb);
    }

    std::vector<jint> texIds(bufs.texture_count, 0);
    if (bufs.texture_count > 0) {
        std::vector<GLuint> glTex(bufs.texture_count, 0);
        glGenTextures(static_cast<GLsizei>(bufs.texture_count), glTex.data());
        for (size_t i = 0; i < bufs.texture_count; ++i) {
            Model3dTextureDesc td{};
            if (!model3d_document_texture(doc, i, &td) || !td.rgba8_pixels || td.width == 0 || td.height == 0) {
                glDeleteTextures(1, &glTex[i]);
                texIds[i] = 0;
                continue;
            }
            glBindTexture(GL_TEXTURE_2D, glTex[i]);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, static_cast<GLint>(glWrapMode(td.wrap_s)));
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, static_cast<GLint>(glWrapMode(td.wrap_t)));
            GLint internalFmt = td.is_srgb ? GL_SRGB8_ALPHA8 : GL_RGBA8;
            glTexImage2D(GL_TEXTURE_2D, 0, internalFmt, static_cast<GLsizei>(td.width), static_cast<GLsizei>(td.height), 0, GL_RGBA, GL_UNSIGNED_BYTE, td.rgba8_pixels);
            texIds[i] = static_cast<jint>(glTex[i]);
        }
    }

    // Release CPU vertex/index/texture memory immediately after GLES upload completes.
    model3d_document_release_cpu_buffers(doc);

    jintArray result = env->NewIntArray(static_cast<jsize>(texIds.size()));
    if (result && !texIds.empty()) {
        env->SetIntArrayRegion(result, 0, static_cast<jsize>(texIds.size()), texIds.data());
    }
    return result;
}

JNI_FN(jint, drawSceneGL)(
    JNIEnv *env,
    jclass,
    jlong docHandle,
    jint program,
    jint vao,
    jfloatArray camArr,
    jint viewportW,
    jint viewportH,
    jintArray textureIds,
    jint fallbackWhiteTex,
    jboolean sectionEnabled,
    jint sectionAxis,
    jfloat sectionOffset
) {
    if (!docHandle || !camArr || env->GetArrayLength(camArr) < 14) return 0;
    auto *doc = static_cast<const Model3dDocument *>(asPtr(docHandle));
    Model3dSceneBuffers bufs{};
    if (!model3d_document_scene_buffers(doc, &bufs)) return 0;

    float rawCam[14];
    env->GetFloatArrayRegion(camArr, 0, 14, rawCam);
    Model3dCamera cam{};
    unpackCamera(rawCam, cam);

    float view[16], proj[16], viewProj[16];
    if (!model3d_camera_matrices(doc, &cam, static_cast<uint32_t>(std::max(1, viewportW)), static_cast<uint32_t>(std::max(1, viewportH)), view, proj)) {
        return 0;
    }
    mulMat4(proj, view, viewProj);

    // Camera-attached 3-point studio lighting matching display.metal exactly.
    float camRight[3] = {view[0], view[4], view[8]};
    float camUp[3] = {view[1], view[5], view[9]};
    float camBack[3] = {view[2], view[6], view[10]};
    normalize3(camRight); normalize3(camUp); normalize3(camBack);
    float light0[3] = {
        camBack[0] * 0.72f + camRight[0] * 0.45f + camUp[0] * 0.52f,
        camBack[1] * 0.72f + camRight[1] * 0.45f + camUp[1] * 0.52f,
        camBack[2] * 0.72f + camRight[2] * 0.45f + camUp[2] * 0.52f,
    };
    float light1[3] = {
        camBack[0] * 0.45f - camRight[0] * 0.75f + camUp[0] * 0.25f,
        camBack[1] * 0.45f - camRight[1] * 0.75f + camUp[1] * 0.25f,
        camBack[2] * 0.45f - camRight[2] * 0.75f + camUp[2] * 0.25f,
    };
    float light2[3] = {
        -camBack[0] * 0.50f + camUp[0] * 0.85f,
        -camBack[1] * 0.50f + camUp[1] * 0.85f,
        -camBack[2] * 0.50f + camUp[2] * 0.85f,
    };
    normalize3(light0); normalize3(light1); normalize3(light2);

    GLuint prog = static_cast<GLuint>(program);
    glUseProgram(prog);
    glBindVertexArray(static_cast<GLuint>(vao));

    glUniformMatrix4fv(glGetUniformLocation(prog, "uViewProj"), 1, GL_FALSE, viewProj);
    glUniform3fv(glGetUniformLocation(prog, "uCameraPos"), 1, cam.eye);
    glUniform3fv(glGetUniformLocation(prog, "uLightDir0"), 1, light0);
    glUniform3fv(glGetUniformLocation(prog, "uLightDir1"), 1, light1);
    glUniform3fv(glGetUniformLocation(prog, "uLightDir2"), 1, light2);

    int axis = std::max(0, std::min(2, static_cast<int>(sectionAxis)));
    float secDist = bufs.bbox_min[axis] + (bufs.bbox_max[axis] - bufs.bbox_min[axis]) * std::max(0.0f, std::min(1.0f, sectionOffset));
    glUniform4f(glGetUniformLocation(prog, "uSectionPlane"), axis == 0 ? 1.0f : 0.0f, axis == 1 ? 1.0f : 0.0f, axis == 2 ? 1.0f : 0.0f, secDist);
    glUniform1i(glGetUniformLocation(prog, "uSectionEnabled"), sectionEnabled == JNI_TRUE ? 1 : 0);

    GLint locModel = glGetUniformLocation(prog, "uModel");
    GLint locBase = glGetUniformLocation(prog, "uBaseColorLinear");
    GLint locEmissive = glGetUniformLocation(prog, "uEmissiveLinear");
    GLint locSpecular = glGetUniformLocation(prog, "uSpecularLinear");
    GLint locMetallic = glGetUniformLocation(prog, "uMetallic");
    GLint locRoughness = glGetUniformLocation(prog, "uRoughness");
    GLint locShininess = glGetUniformLocation(prog, "uShininess");
    GLint locAlphaCutoff = glGetUniformLocation(prog, "uAlphaCutoff");
    GLint locShading = glGetUniformLocation(prog, "uShadingModel");
    GLint locDoubleSided = glGetUniformLocation(prog, "uDoubleSided");
    GLint locHasBaseTex = glGetUniformLocation(prog, "uHasBaseTex");
    glUniform1i(glGetUniformLocation(prog, "uBaseTex"), 0);

    std::vector<jint> texVec;
    if (textureIds) {
        jsize n = env->GetArrayLength(textureIds);
        texVec.resize(static_cast<size_t>(n));
        if (n > 0) env->GetIntArrayRegion(textureIds, 0, n, texVec.data());
    }

    auto det3x3 = [](const float m[16]) -> float {
        return m[0] * (m[5] * m[10] - m[6] * m[9])
             - m[1] * (m[4] * m[10] - m[6] * m[8])
             + m[2] * (m[4] * m[9]  - m[5] * m[8]);
    };

    jint drawn = 0;
    auto drawBatch = [&](const Model3dDrawBatch &batch) {
        if (!batch.visible || batch.index_count == 0) return;
        const Model3dMaterialDesc &mat = bufs.materials[batch.material_index < bufs.material_count ? batch.material_index : 0];
        if (mat.double_sided) {
            glDisable(GL_CULL_FACE);
        } else {
            glEnable(GL_CULL_FACE);
            glCullFace(GL_BACK);
            glFrontFace(det3x3(batch.world_transform) < 0.0f ? GL_CW : GL_CCW);
        }
        glUniformMatrix4fv(locModel, 1, GL_FALSE, batch.world_transform);
        glUniform4fv(locBase, 1, mat.base_color_linear);
        glUniform3fv(locEmissive, 1, mat.emissive_linear);
        glUniform3fv(locSpecular, 1, mat.specular_linear);
        glUniform1f(locMetallic, mat.metallic);
        glUniform1f(locRoughness, mat.roughness);
        glUniform1f(locShininess, mat.shininess);
        glUniform1f(locAlphaCutoff, mat.alpha_cutoff);
        glUniform1i(locShading, static_cast<GLint>(mat.shading_model));
        glUniform1i(locDoubleSided, mat.double_sided ? 1 : 0);

        bool hasTex = mat.base_color_tex_index >= 0 && static_cast<size_t>(mat.base_color_tex_index) < texVec.size() && texVec[static_cast<size_t>(mat.base_color_tex_index)] != 0;
        glUniform1i(locHasBaseTex, hasTex ? 1 : 0);
        glActiveTexture(GL_TEXTURE0);
        glBindTexture(GL_TEXTURE_2D, hasTex ? static_cast<GLuint>(texVec[static_cast<size_t>(mat.base_color_tex_index)]) : static_cast<GLuint>(fallbackWhiteTex));

        const void *offsetPtr = reinterpret_cast<const void *>(static_cast<uintptr_t>(batch.first_index) * sizeof(uint32_t));
        glDrawElements(GL_TRIANGLES, static_cast<GLsizei>(batch.index_count), GL_UNSIGNED_INT, offsetPtr);
        drawn++;
    };

    // Pass 1: Opaque batches (depth test ON, depth write ON, blend OFF).
    glEnable(GL_DEPTH_TEST);
    glDepthFunc(GL_LEQUAL);
    glDepthMask(GL_TRUE);
    glDisable(GL_BLEND);
    for (size_t i = 0; i < bufs.opaque_batch_count; ++i) {
        drawBatch(bufs.opaque_batches[i]);
    }

    // Pass 2: Transparent batches sorted Back-to-Front (depth write OFF, alpha blend ON).
    if (bufs.transparent_batch_count > 0) {
        std::vector<uint32_t> sorted(bufs.transparent_batch_count);
        size_t count = model3d_document_sort_transparent(doc, &cam, sorted.data(), sorted.size());
        glDepthMask(GL_FALSE);
        glEnable(GL_BLEND);
        glBlendFuncSeparate(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA, GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
        for (size_t i = 0; i < count; ++i) {
            if (sorted[i] < bufs.transparent_batch_count) {
                drawBatch(bufs.transparent_batches[sorted[i]]);
            }
        }
        glDepthMask(GL_TRUE);
    }
    glFrontFace(GL_CCW);

    return drawn;
}
