#import "NL3DMetalView.h"
#import <simd/simd.h>
#import <ImageIO/ImageIO.h>

static NSError *NL3DMetalError(NSString *message) {
    return [NSError errorWithDomain:@"NL3DViewer.Metal"
                               code:1
                           userInfo:@{NSLocalizedDescriptionKey: message ?: @"Metal rendering error"}];
}

typedef struct {
    simd_float4x4 viewProj;
    simd_float4x4 model;
    simd_float4 cameraPos;
    simd_float4 lightDir0;
    simd_float4 lightDir1;
    simd_float4 lightDir2;
    simd_float4 sectionPlane;
    simd_float4 baseColorLinear;
    simd_float4 emissiveAndShininess;
    simd_float4 specularAndRoughness;
    simd_float4 pbrParams;
    simd_uint4  flags;
} NL3DDrawUniforms;

static simd_float4x4 MatrixFromColumnMajor(const float m[16]) {
    return simd_matrix(
        simd_make_float4(m[0], m[1], m[2], m[3]),
        simd_make_float4(m[4], m[5], m[6], m[7]),
        simd_make_float4(m[8], m[9], m[10], m[11]),
        simd_make_float4(m[12], m[13], m[14], m[15])
    );
}

@interface NL3DDisplayLinkProxy : NSObject
@property (nonatomic, weak) id target;
@property (nonatomic) SEL action;
- (void)tick:(CADisplayLink *)link;
@end

@implementation NL3DDisplayLinkProxy
- (void)tick:(CADisplayLink *)link {
    id target = self.target;
    if (target && [target respondsToSelector:self.action]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [target performSelector:self.action withObject:link];
#pragma clang diagnostic pop
    } else {
        [link invalidate];
    }
}
@end

@interface NL3DMetalView ()
@property (nonatomic, strong) id<MTLCommandQueue> commandQueue;
@property (nonatomic, strong) id<MTLRenderPipelineState> opaquePipeline;
@property (nonatomic, strong) id<MTLRenderPipelineState> transparentPipeline;
@property (nonatomic, strong) id<MTLDepthStencilState> opaqueDepthState;
@property (nonatomic, strong) id<MTLDepthStencilState> transparentDepthState;
@property (nonatomic, strong) id<MTLSamplerState> repeatSampler;
@property (nonatomic, strong) id<MTLSamplerState> clampSampler;
@property (nonatomic, strong) id<MTLTexture> fallbackWhiteTexture;

@property (nonatomic, strong, nullable) id<MTLBuffer> vertexBuffer;
@property (nonatomic, strong, nullable) id<MTLBuffer> indexBuffer;
@property (nonatomic, strong) NSArray<id<MTLTexture>> *textures;
@property (nonatomic, copy, nullable) NSDictionary *metrics;
@property (nonatomic) Model3dDocument *document;
@property (nonatomic) Model3dCamera camera;
@property (nonatomic) BOOL cameraInitialized;
@property (nonatomic) BOOL orthographicProjection;
@property (nonatomic) BOOL hasUploadedScene;
@property (nonatomic) simd_float3 bboxMin;
@property (nonatomic) simd_float3 bboxMax;
@property (nonatomic) BOOL sectionEnabled;
@property (nonatomic) NSInteger sectionAxis;
@property (nonatomic) double sectionOffset;
@property (nonatomic) BOOL hasAnimations;
@property (nonatomic) BOOL animationPlaying;
@property (nonatomic) BOOL animationLoopSuspended;
@property (nonatomic) NSInteger activeAnimationIndex;
@property (nonatomic) float animationTimeSec;
@property (nonatomic) CFTimeInterval lastAnimTimestamp;
@property (nonatomic) BOOL reportedFirstFrame;
@property (nonatomic, strong, nullable) CADisplayLink *displayLink;

@property (nonatomic) NSUInteger sceneGeneration;
@property (nonatomic) BOOL drawingInFlight;
@property (nonatomic) BOOL redrawPending;
@property (nonatomic, copy, nullable) void (^snapshotCompletion)(UIImage * _Nullable, NSError * _Nullable);
@end

@implementation NL3DMetalView

- (nullable instancetype)initWithFrameworkBundle:(NSBundle *)bundle error:(NSError **)error {
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    if (!device) {
        if (error) *error = NL3DMetalError(@"设备不支持 Metal / Metal is unavailable");
        return nil;
    }
    if (!(self = [super initWithFrame:CGRectZero device:device])) return nil;

    self.paused = YES;
    self.enableSetNeedsDisplay = NO;
    self.framebufferOnly = NO;
    self.delegate = self;
    self.colorPixelFormat = MTLPixelFormatBGRA8Unorm_sRGB;
    self.depthStencilPixelFormat = MTLPixelFormatDepth32Float;
    self.clearColor = MTLClearColorMake(0.013, 0.022, 0.042, 1.0); // Linear equivalent of #1e293b
    self.clearDepth = 1.0;

    if ([device supportsTextureSampleCount:4]) {
        self.sampleCount = 4;
    } else {
        self.sampleCount = 1;
    }

    self.commandQueue = [device newCommandQueue];
    if (!self.commandQueue) {
        if (error) *error = NL3DMetalError(@"无法创建 Metal 命令队列 / Cannot create Metal command queue");
        return nil;
    }

    NSURL *libURL = [bundle URLForResource:@"NL3DViewer" withExtension:@"metallib"];
    if (!libURL) {
        if (error) *error = NL3DMetalError(@"缺少着色器库 NL3DViewer.metallib / Missing NL3DViewer.metallib");
        return nil;
    }
    id<MTLLibrary> library = [device newLibraryWithURL:libURL error:error];
    if (!library) return nil;

    id<MTLFunction> vert = [library newFunctionWithName:@"model3dVertex"];
    id<MTLFunction> frag = [library newFunctionWithName:@"model3dFragment"];
    if (!vert || !frag) {
        if (error) *error = NL3DMetalError(@"着色器入口缺失 / Missing shader entry points");
        return nil;
    }

    self.opaquePipeline = [self makePipelineWithVertex:vert fragment:frag blend:NO error:error];
    if (!self.opaquePipeline) return nil;
    self.transparentPipeline = [self makePipelineWithVertex:vert fragment:frag blend:YES error:error];
    if (!self.transparentPipeline) return nil;

    MTLDepthStencilDescriptor *opaqueDepth = [MTLDepthStencilDescriptor new];
    opaqueDepth.depthCompareFunction = MTLCompareFunctionLessEqual;
    opaqueDepth.depthWriteEnabled = YES;
    self.opaqueDepthState = [device newDepthStencilStateWithDescriptor:opaqueDepth];

    MTLDepthStencilDescriptor *transDepth = [MTLDepthStencilDescriptor new];
    transDepth.depthCompareFunction = MTLCompareFunctionLessEqual;
    transDepth.depthWriteEnabled = NO;
    self.transparentDepthState = [device newDepthStencilStateWithDescriptor:transDepth];

    MTLSamplerDescriptor *repeatDesc = [MTLSamplerDescriptor new];
    repeatDesc.minFilter = MTLSamplerMinMagFilterLinear;
    repeatDesc.magFilter = MTLSamplerMinMagFilterLinear;
    repeatDesc.sAddressMode = MTLSamplerAddressModeRepeat;
    repeatDesc.tAddressMode = MTLSamplerAddressModeRepeat;
    self.repeatSampler = [device newSamplerStateWithDescriptor:repeatDesc];

    MTLSamplerDescriptor *clampDesc = [MTLSamplerDescriptor new];
    clampDesc.minFilter = MTLSamplerMinMagFilterLinear;
    clampDesc.magFilter = MTLSamplerMinMagFilterLinear;
    clampDesc.sAddressMode = MTLSamplerAddressModeClampToEdge;
    clampDesc.tAddressMode = MTLSamplerAddressModeClampToEdge;
    self.clampSampler = [device newSamplerStateWithDescriptor:clampDesc];

    MTLTextureDescriptor *whiteDesc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm_sRGB width:1 height:1 mipmapped:NO];
    whiteDesc.storageMode = MTLStorageModeShared;
    self.fallbackWhiteTexture = [device newTextureWithDescriptor:whiteDesc];
    uint8_t whitePixel[4] = {255, 255, 255, 255};
    [self.fallbackWhiteTexture replaceRegion:MTLRegionMake2D(0, 0, 1, 1) mipmapLevel:0 withBytes:whitePixel bytesPerRow:4];

    self.textures = @[];
    self.sectionOffset = 0.5;
    return self;
}

- (nullable id<MTLRenderPipelineState>)makePipelineWithVertex:(id<MTLFunction>)vert
                                                     fragment:(id<MTLFunction>)frag
                                                        blend:(BOOL)blend
                                                        error:(NSError **)error {
    MTLRenderPipelineDescriptor *desc = [MTLRenderPipelineDescriptor new];
    desc.vertexFunction = vert;
    desc.fragmentFunction = frag;
    desc.rasterSampleCount = self.sampleCount;
    desc.depthAttachmentPixelFormat = self.depthStencilPixelFormat;
    MTLRenderPipelineColorAttachmentDescriptor *color = desc.colorAttachments[0];
    color.pixelFormat = self.colorPixelFormat;
    color.blendingEnabled = blend;
    color.sourceRGBBlendFactor = MTLBlendFactorSourceAlpha;
    color.destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    color.sourceAlphaBlendFactor = MTLBlendFactorOne;
    color.destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    return [self.device newRenderPipelineStateWithDescriptor:desc error:error];
}

- (BOOL)uploadDocument:(Model3dDocument *)doc
               metrics:(nullable NSDictionary *)metrics
         hasAnimations:(BOOL)hasAnimations
                 error:(NSError **)error {
    if (!doc) {
        if (error) *error = NL3DMetalError(@"空三维文档句柄 / Null 3D document");
        return NO;
    }
    Model3dSceneBuffers bufs = {0};
    if (!model3d_document_scene_buffers(doc, &bufs) || bufs.vertex_count == 0 || bufs.index_count == 0) {
        if (error) *error = NL3DMetalError(@"模型不含可绘制三角面 / Model has no renderable triangles");
        return NO;
    }

    size_t vBytes = bufs.vertex_count * sizeof(Model3dVertex);
    size_t iBytes = bufs.index_count * sizeof(uint32_t);
    if (vBytes > self.device.maxBufferLength || iBytes > self.device.maxBufferLength) {
        if (error) *error = NL3DMetalError(@"模型缓冲超过 GPU 内存上限 / Model buffer exceeds GPU limit");
        return NO;
    }

    id<MTLBuffer> vbo = [self.device newBufferWithBytes:bufs.vertices length:vBytes options:MTLResourceStorageModeShared];
    id<MTLBuffer> ibo = [self.device newBufferWithBytes:bufs.indices length:iBytes options:MTLResourceStorageModeShared];
    if (!vbo || !ibo) {
        if (error) *error = NL3DMetalError(@"无法分配 GPU 顶点/索引缓冲 / Failed to allocate GPU buffers");
        return NO;
    }

    NSMutableArray<id<MTLTexture>> *uploadedTextures = [NSMutableArray arrayWithCapacity:bufs.texture_count];
    for (size_t i = 0; i < bufs.texture_count; i++) {
        Model3dTextureDesc texDesc = {0};
        if (!model3d_document_texture(doc, i, &texDesc) || !texDesc.rgba8_pixels || texDesc.width == 0 || texDesc.height == 0) {
            [uploadedTextures addObject:self.fallbackWhiteTexture];
            continue;
        }
        MTLPixelFormat fmt = texDesc.is_srgb ? MTLPixelFormatRGBA8Unorm_sRGB : MTLPixelFormatRGBA8Unorm;
        MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:fmt width:texDesc.width height:texDesc.height mipmapped:NO];
        td.storageMode = MTLStorageModeShared;
        id<MTLTexture> tex = [self.device newTextureWithDescriptor:td];
        if (!tex) {
            [uploadedTextures addObject:self.fallbackWhiteTexture];
            continue;
        }
        [tex replaceRegion:MTLRegionMake2D(0, 0, texDesc.width, texDesc.height)
               mipmapLevel:0
                 withBytes:texDesc.rgba8_pixels
               bytesPerRow:(NSUInteger)texDesc.width * 4];
        [uploadedTextures addObject:tex];
    }

    self.vertexBuffer = vbo;
    self.indexBuffer = ibo;
    self.textures = uploadedTextures;
    self.metrics = metrics;
    self.document = doc;
    self.bboxMin = simd_make_float3(bufs.bbox_min[0], bufs.bbox_min[1], bufs.bbox_min[2]);
    self.bboxMax = simd_make_float3(bufs.bbox_max[0], bufs.bbox_max[1], bufs.bbox_max[2]);
    self.hasUploadedScene = YES;
    self.hasAnimations = hasAnimations;
    self.animationPlaying = hasAnimations;
    self.activeAnimationIndex = 0;
    self.animationTimeSec = 0.0f;
    self.lastAnimTimestamp = 0.0;
    self.reportedFirstFrame = NO;
    self.sceneGeneration++;

    [self updateDisplayLinkState];
    [self resetViewWithPreset:MODEL3D_VIEW_ISO];
    return YES;
}

- (void)detachDocument {
    self.document = NULL;
    [self stopDisplayLink];
}

- (void)releaseScene {
    self.sceneGeneration++;
    [self stopDisplayLink];
    self.document = NULL;
    self.vertexBuffer = nil;
    self.indexBuffer = nil;
    self.textures = @[];
    self.metrics = nil;
    self.hasUploadedScene = NO;
    self.hasAnimations = NO;
    self.animationPlaying = NO;
    self.activeAnimationIndex = 0;
    self.animationTimeSec = 0.0f;
    self.lastAnimTimestamp = 0.0;
    self.reportedFirstFrame = NO;
    self.cameraInitialized = NO;
    self.redrawPending = NO;
    if (self.snapshotCompletion) {
        void (^cb)(UIImage *, NSError *) = self.snapshotCompletion;
        self.snapshotCompletion = nil;
        cb(nil, NL3DMetalError(@"预览已关闭 / Preview closed"));
    }
}

- (void)dealloc {
    [_displayLink invalidate];
    _displayLink = nil;
}

- (void)stopDisplayLink {
    if (self.displayLink) {
        [self.displayLink invalidate];
        self.displayLink = nil;
    }
    self.lastAnimTimestamp = 0.0;
}

- (void)updateDisplayLinkState {
    BOOL shouldRun = self.hasUploadedScene && self.document && self.hasAnimations
        && self.animationPlaying && !self.animationLoopSuspended;
    if (shouldRun) {
        if (!self.displayLink) {
            NL3DDisplayLinkProxy *proxy = [NL3DDisplayLinkProxy new];
            proxy.target = self;
            proxy.action = @selector(handleDisplayLinkTick:);
            self.displayLink = [CADisplayLink displayLinkWithTarget:proxy selector:@selector(tick:)];
            [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
        }
        self.displayLink.paused = NO;
    } else {
        [self stopDisplayLink];
    }
}

- (void)handleDisplayLinkTick:(CADisplayLink *)link {
    if (!self.hasUploadedScene || !self.document || !self.hasAnimations || !self.animationPlaying || self.animationLoopSuspended) {
        return;
    }
    [self requestDrawing];
}

- (void)setAnimationPlaying:(BOOL)playing {
    self->_animationPlaying = self.hasAnimations && playing;
    self.lastAnimTimestamp = 0.0;
    [self updateDisplayLinkState];
    [self requestDrawing];
}

- (void)selectAnimationAtIndex:(NSInteger)index {
    self.activeAnimationIndex = MAX(0, index);
    self.animationTimeSec = 0.0f;
    self.lastAnimTimestamp = 0.0;
    [self requestDrawing];
}

- (void)pauseAnimationLoop {
    self.animationLoopSuspended = YES;
    [self updateDisplayLinkState];
}

- (void)resumeAnimationLoop {
    self.animationLoopSuspended = NO;
    self.lastAnimTimestamp = 0.0;
    [self updateDisplayLinkState];
    if (self.hasUploadedScene && self.document) {
        [self requestDrawing];
    }
}

- (CGSize)effectiveDrawableSize {
    CGSize ds = self.drawableSize;
    if (ds.width > 1 && ds.height > 1) return ds;
    CGFloat scale = self.window.screen.scale ?: UIScreen.mainScreen.scale;
    return CGSizeMake(MAX(1, round(self.bounds.size.width * scale)), MAX(1, round(self.bounds.size.height * scale)));
}

- (void)resetViewWithPreset:(Model3dStandardView)preset {
    if (!self.document) return;
    CGSize ds = [self effectiveDrawableSize];
    Model3dCamera cam = {0};
    if (model3d_document_fit_camera(self.document, (uint32_t)preset, (uint32_t)ds.width, (uint32_t)ds.height, self.orthographicProjection, &cam)) {
        self.camera = cam;
        self.cameraInitialized = YES;
        [self requestDrawing];
    }
}

- (void)setOrthographic:(BOOL)orthographic {
    self.orthographicProjection = orthographic;
    if (self.cameraInitialized) {
        Model3dCamera cam = self.camera;
        cam.orthographic = orthographic;
        // Synchronize ortho_unit with current perspective distance so switching feels seamless.
        simd_float3 eye = simd_make_float3(cam.eye[0], cam.eye[1], cam.eye[2]);
        simd_float3 target = simd_make_float3(cam.target[0], cam.target[1], cam.target[2]);
        float dist = MAX(simd_length(eye - target), 1e-4f);
        CGSize ds = [self effectiveDrawableSize];
        if (orthographic) {
            float worldH = 2.0f * dist * tanf(cam.fov_y_radians * 0.5f);
            cam.ortho_unit = MAX(worldH / MAX((float)ds.height, 1.0f), 1e-6f);
        } else {
            float worldH = cam.ortho_unit * MAX((float)ds.height, 1.0f);
            float newDist = MAX(worldH / (2.0f * tanf(cam.fov_y_radians * 0.5f)), 1e-4f);
            simd_float3 dir = simd_normalize(eye - target);
            simd_float3 newEye = target + dir * newDist;
            cam.eye[0] = newEye.x; cam.eye[1] = newEye.y; cam.eye[2] = newEye.z;
        }
        self.camera = cam;
        [self requestDrawing];
    }
}

- (void)zoomByFactor:(double)factor {
    if (!self.cameraInitialized || !isfinite(factor) || factor <= 0.0) return;
    Model3dCamera cam = self.camera;
    simd_float3 eye = simd_make_float3(cam.eye[0], cam.eye[1], cam.eye[2]);
    simd_float3 target = simd_make_float3(cam.target[0], cam.target[1], cam.target[2]);
    simd_float3 delta = eye - target;
    float dist = simd_length(delta);
    float diag = simd_length(self.bboxMax - self.bboxMin);
    float minDist = MAX(diag * 0.05f, 1e-3f);
    float maxDist = MAX(diag * 40.0f, 100.0f);
    float newDist = MIN(maxDist, MAX(minDist, (float)(dist / factor)));
    simd_float3 dir = dist > 1e-6f ? (delta / dist) : simd_make_float3(0, 0, 1);
    simd_float3 newEye = target + dir * newDist;
    cam.eye[0] = newEye.x; cam.eye[1] = newEye.y; cam.eye[2] = newEye.z;
    cam.ortho_unit = MAX(1e-6f, MIN(maxDist, (float)(cam.ortho_unit / factor)));
    self.camera = cam;
    [self requestDrawing];
}

- (void)orbitByDeltaX:(CGFloat)dx deltaY:(CGFloat)dy {
    if (!self.cameraInitialized) return;
    Model3dCamera cam = self.camera;
    simd_float3 eye = simd_make_float3(cam.eye[0], cam.eye[1], cam.eye[2]);
    simd_float3 target = simd_make_float3(cam.target[0], cam.target[1], cam.target[2]);
    simd_float3 up = simd_normalize(simd_make_float3(cam.up[0], cam.up[1], cam.up[2]));
    simd_float3 offset = eye - target;
    float dist = MAX(simd_length(offset), 1e-4f);
    simd_float3 dir = offset / dist;

    float yaw = (float)(-dx * 0.008);
    float pitch = (float)(-dy * 0.008);

    // Rotate around world Y axis.
    simd_quatf qYaw = simd_quaternion(yaw, simd_make_float3(0, 1, 0));
    dir = simd_act(qYaw, dir);
    up = simd_act(qYaw, up);

    // Rotate around camera right axis.
    simd_float3 right = simd_cross(up, dir);
    if (simd_length_squared(right) < 1e-6f) right = simd_make_float3(1, 0, 0);
    right = simd_normalize(right);
    simd_quatf qPitch = simd_quaternion(pitch, right);
    dir = simd_normalize(simd_act(qPitch, dir));
    up = simd_normalize(simd_cross(dir, right));

    simd_float3 newEye = target + dir * dist;
    cam.eye[0] = newEye.x; cam.eye[1] = newEye.y; cam.eye[2] = newEye.z;
    cam.up[0] = up.x; cam.up[1] = up.y; cam.up[2] = up.z;
    self.camera = cam;
    [self requestDrawing];
}

- (void)panByDeltaX:(CGFloat)dx deltaY:(CGFloat)dy {
    if (!self.cameraInitialized) return;
    Model3dCamera cam = self.camera;
    simd_float3 eye = simd_make_float3(cam.eye[0], cam.eye[1], cam.eye[2]);
    simd_float3 target = simd_make_float3(cam.target[0], cam.target[1], cam.target[2]);
    simd_float3 up = simd_normalize(simd_make_float3(cam.up[0], cam.up[1], cam.up[2]));
    simd_float3 forward = simd_normalize(target - eye);
    simd_float3 right = simd_normalize(simd_cross(forward, up));
    simd_float3 trueUp = simd_normalize(simd_cross(right, forward));

    CGFloat scale = self.window.screen.scale ?: UIScreen.mainScreen.scale;
    float pxDX = (float)(dx * scale);
    float pxDY = (float)(dy * scale);
    float worldPerPixel;
    if (cam.orthographic) {
        worldPerPixel = cam.ortho_unit;
    } else {
        CGSize ds = [self effectiveDrawableSize];
        float dist = MAX(simd_length(target - eye), 1e-4f);
        worldPerPixel = (2.0f * dist * tanf(cam.fov_y_radians * 0.5f)) / MAX((float)ds.height, 1.0f);
    }

    simd_float3 shift = (-right * pxDX + trueUp * pxDY) * worldPerPixel;
    eye += shift;
    target += shift;
    cam.eye[0] = eye.x; cam.eye[1] = eye.y; cam.eye[2] = eye.z;
    cam.target[0] = target.x; cam.target[1] = target.y; cam.target[2] = target.z;
    self.camera = cam;
    [self requestDrawing];
}

- (void)setSectionPlaneEnabled:(BOOL)enabled axis:(NSInteger)axis normalizedOffset:(double)offset {
    self.sectionEnabled = enabled;
    self.sectionAxis = MAX(0, MIN(2, axis));
    self.sectionOffset = MAX(0.0, MIN(1.0, offset));
    [self requestDrawing];
}

- (void)requestDrawing {
    if (!self.hasUploadedScene || !self.document || !self.window) return;
    self.redrawPending = YES;
    if (!self.drawingInFlight) {
        self.redrawPending = NO;
        [self draw];
    }
}

- (void)drawInMTKView:(MTKView *)view {
    if (self.drawingInFlight || !self.hasUploadedScene || !self.document || !self.cameraInitialized) return;
    MTLRenderPassDescriptor *pass = self.currentRenderPassDescriptor;
    id<CAMetalDrawable> drawable = self.currentDrawable;
    if (!pass || !drawable) {
        self.redrawPending = YES;
        return;
    }

    if (self.hasAnimations) {
        if (self.animationPlaying && !self.animationLoopSuspended) {
            CFTimeInterval now = CACurrentMediaTime();
            if (self.lastAnimTimestamp > 0.0) {
                float dt = (float)MIN(now - self.lastAnimTimestamp, 0.1);
                if (dt > 0.0f) {
                    self.animationTimeSec += dt;
                }
            }
            self.lastAnimTimestamp = now;
        }
        model3d_document_set_animation_time(self.document, (uint32_t)MAX(0, self.activeAnimationIndex), self.animationTimeSec);
    }

    Model3dSceneBuffers bufs = {0};
    if (!model3d_document_scene_buffers(self.document, &bufs)) return;

    uint32_t w = (uint32_t)drawable.texture.width;
    uint32_t h = (uint32_t)drawable.texture.height;
    float viewArr[16], projArr[16];
    if (!model3d_camera_matrices(self.document, &_camera, w, h, viewArr, projArr)) return;

    simd_float4x4 viewMat = MatrixFromColumnMajor(viewArr);
    simd_float4x4 projMat = MatrixFromColumnMajor(projArr);
    simd_float4x4 viewProj = simd_mul(projMat, viewMat);

    // Camera-attached studio 3-point lighting directions in world space.
    simd_float3 camRight = simd_normalize(simd_make_float3(viewArr[0], viewArr[4], viewArr[8]));
    simd_float3 camUp = simd_normalize(simd_make_float3(viewArr[1], viewArr[5], viewArr[9]));
    simd_float3 camBack = simd_normalize(simd_make_float3(viewArr[2], viewArr[6], viewArr[10]));
    simd_float3 light0 = simd_normalize(camBack * 0.72f + camRight * 0.45f + camUp * 0.52f);
    simd_float3 light1 = simd_normalize(camBack * 0.45f - camRight * 0.75f + camUp * 0.25f);
    simd_float3 light2 = simd_normalize(-camBack * 0.50f + camUp * 0.85f);

    simd_float4 sectionPlane = simd_make_float4(1, 0, 0, 0);
    if (self.sectionEnabled) {
        int a = (int)self.sectionAxis;
        float bmin[3] = {self.bboxMin.x, self.bboxMin.y, self.bboxMin.z};
        float bmax[3] = {self.bboxMax.x, self.bboxMax.y, self.bboxMax.z};
        float pos = bmin[a] + (bmax[a] - bmin[a]) * (float)self.sectionOffset;
        sectionPlane = simd_make_float4(a == 0 ? 1.0f : 0.0f, a == 1 ? 1.0f : 0.0f, a == 2 ? 1.0f : 0.0f, pos);
    }

    id<MTLCommandBuffer> command = [self.commandQueue commandBuffer];
    if (!command) return;
    id<MTLRenderCommandEncoder> encoder = [command renderCommandEncoderWithDescriptor:pass];
    if (!encoder) return;

    [encoder setVertexBuffer:self.vertexBuffer offset:0 atIndex:0];
    [encoder setFrontFacingWinding:MTLWindingCounterClockwise];

    NSUInteger drawnBatches = 0;
    void (^drawBatch)(const Model3dDrawBatch *) = ^(const Model3dDrawBatch *batch) {
        if (!batch->visible || batch->index_count == 0) return;
        Model3dMaterialDesc mat = bufs.materials[batch->material_index < bufs.material_count ? batch->material_index : 0];
        [encoder setCullMode:mat.double_sided ? MTLCullModeNone : MTLCullModeBack];

        NL3DDrawUniforms u;
        u.viewProj = viewProj;
        u.model = MatrixFromColumnMajor(batch->world_transform);
        u.cameraPos = simd_make_float4(self->_camera.eye[0], self->_camera.eye[1], self->_camera.eye[2], 1.0f);
        u.lightDir0 = simd_make_float4(light0, 0.0f);
        u.lightDir1 = simd_make_float4(light1, 0.0f);
        u.lightDir2 = simd_make_float4(light2, 0.0f);
        u.sectionPlane = sectionPlane;
        u.baseColorLinear = simd_make_float4(mat.base_color_linear[0], mat.base_color_linear[1], mat.base_color_linear[2], mat.base_color_linear[3]);
        u.emissiveAndShininess = simd_make_float4(mat.emissive_linear[0], mat.emissive_linear[1], mat.emissive_linear[2], mat.shininess);
        u.specularAndRoughness = simd_make_float4(mat.specular_linear[0], mat.specular_linear[1], mat.specular_linear[2], mat.roughness);
        BOOL hasTex = mat.base_color_tex_index >= 0 && (NSUInteger)mat.base_color_tex_index < self.textures.count;
        u.pbrParams = simd_make_float4(mat.metallic, mat.alpha_cutoff, (float)mat.shading_model, hasTex ? 1.0f : 0.0f);
        u.flags = simd_make_uint4(mat.double_sided ? 1u : 0u, self.sectionEnabled ? 1u : 0u, 0u, 0u);

        [encoder setVertexBytes:&u length:sizeof(u) atIndex:1];
        [encoder setFragmentBytes:&u length:sizeof(u) atIndex:1];
        id<MTLTexture> tex = hasTex ? self.textures[(NSUInteger)mat.base_color_tex_index] : self.fallbackWhiteTexture;
        [encoder setFragmentTexture:tex atIndex:0];
        [encoder setFragmentSamplerState:self.repeatSampler atIndex:0];
        [encoder drawIndexedPrimitives:MTLPrimitiveTypeTriangle
                            indexCount:batch->index_count
                             indexType:MTLIndexTypeUInt32
                           indexBuffer:self.indexBuffer
                     indexBufferOffset:(NSUInteger)batch->first_index * sizeof(uint32_t)];
    };

    // Pass 1: Opaque batches (depth write ON, blend OFF).
    [encoder setRenderPipelineState:self.opaquePipeline];
    [encoder setDepthStencilState:self.opaqueDepthState];
    for (size_t i = 0; i < bufs.opaque_batch_count; i++) {
        if (bufs.opaque_batches[i].visible) drawnBatches++;
        drawBatch(&bufs.opaque_batches[i]);
    }

    // Pass 2: Transparent batches sorted Back-to-Front (depth write OFF, alpha blend ON).
    if (bufs.transparent_batch_count > 0) {
        uint32_t *sorted = malloc(bufs.transparent_batch_count * sizeof(uint32_t));
        if (sorted) {
            size_t count = model3d_document_sort_transparent(self.document, &_camera, sorted, bufs.transparent_batch_count);
            [encoder setRenderPipelineState:self.transparentPipeline];
            [encoder setDepthStencilState:self.transparentDepthState];
            for (size_t i = 0; i < count; i++) {
                uint32_t idx = sorted[i];
                if (idx < bufs.transparent_batch_count) {
                    drawnBatches++;
                    drawBatch(&bufs.transparent_batches[idx]);
                }
            }
            free(sorted);
        }
    }

    [encoder endEncoding];

    void (^snapshot)(UIImage *, NSError *) = self.snapshotCompletion;
    self.snapshotCompletion = nil;
    NSUInteger rowBytes = (((NSUInteger)w * 4 + 255) / 256) * 256;
    id<MTLBuffer> screenshot = nil;
    if (snapshot) {
        screenshot = [self.device newBufferWithLength:rowBytes * h options:MTLResourceStorageModeShared];
        if (screenshot) {
            id<MTLBlitCommandEncoder> blit = [command blitCommandEncoder];
            [blit copyFromTexture:drawable.texture
                      sourceSlice:0
                      sourceLevel:0
                     sourceOrigin:MTLOriginMake(0, 0, 0)
                       sourceSize:MTLSizeMake(w, h, 1)
                         toBuffer:screenshot
                destinationOffset:0
           destinationBytesPerRow:rowBytes
         destinationBytesPerImage:rowBytes * h];
            [blit endEncoding];
        }
    }

    NSMutableDictionary *stats = self.metrics ? [self.metrics mutableCopy] : [NSMutableDictionary new];
    stats[@"drawnBatchCount"] = @(drawnBatches);
    stats[@"orthographic"] = @(self.camera.orthographic);
    stats[@"viewportPixels"] = @[@(w), @(h)];
    stats[@"sampleCount"] = @(self.sampleCount);
    NSUInteger generation = self.sceneGeneration;

    BOOL shouldNotifyCompleted = !self.reportedFirstFrame || !self.animationPlaying;
    self.reportedFirstFrame = YES;

    [command presentDrawable:drawable];
    self.drawingInFlight = YES;
    __weak typeof(self) weakSelf = self;
    [command addCompletedHandler:^(id<MTLCommandBuffer> completed) {
        UIImage *image = nil;
        NSError *err = completed.error;
        if (snapshot && !err) {
            if (screenshot) {
                CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
                CGContextRef ctx = CGBitmapContextCreate(
                    screenshot.contents, w, h, 8, rowBytes, cs,
                    kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little
                );
                CGImageRef cg = ctx ? CGBitmapContextCreateImage(ctx) : NULL;
                if (cg) {
                    image = [UIImage imageWithCGImage:cg];
                    CGImageRelease(cg);
                }
                if (ctx) CGContextRelease(ctx);
                if (cs) CGColorSpaceRelease(cs);
            } else {
                err = NL3DMetalError(@"无法分配截图缓冲 / Cannot allocate snapshot memory");
            }
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            typeof(self) self = weakSelf;
            if (!self) {
                if (snapshot) snapshot(nil, NL3DMetalError(@"预览已关闭 / Preview closed"));
                return;
            }
            self.drawingInFlight = NO;
            if (generation == self.sceneGeneration && self.renderCompleted && (shouldNotifyCompleted || err != nil)) {
                self.renderCompleted(stats, err);
            }
            if (snapshot) snapshot(image, err);
            if (self.redrawPending) [self requestDrawing];
        });
    }];
    [command commit];
}

- (void)mtkView:(MTKView *)view drawableSizeWillChange:(CGSize)size {
    if (self.hasUploadedScene && self.document && !self.cameraInitialized && size.width > 1 && size.height > 1) {
        [self resetViewWithPreset:MODEL3D_VIEW_ISO];
    } else {
        [self requestDrawing];
    }
}

- (void)takeSnapshot:(void (^)(UIImage * _Nullable, NSError * _Nullable))completion {
    if (!self.hasUploadedScene || !self.document) {
        completion(nil, NL3DMetalError(@"三维模型尚未显示 / 3D model is not ready"));
        return;
    }
    if (self.snapshotCompletion) {
        completion(nil, NL3DMetalError(@"截图进行中 / Snapshot is in progress"));
        return;
    }
    self.snapshotCompletion = completion;
    [self requestDrawing];
}

@end
