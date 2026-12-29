#import <MetalKit/MetalKit.h>
#import "model3d_ffi.h"

NS_ASSUME_NONNULL_BEGIN

@interface NL3DMetalView : MTKView <MTKViewDelegate>

@property (nonatomic, copy, nullable) void (^renderCompleted)(NSDictionary * _Nullable statistics, NSError * _Nullable error);
@property (nonatomic, readonly) BOOL hasUploadedScene;
@property (nonatomic, readonly) BOOL orthographicProjection;

- (nullable instancetype)initWithFrameworkBundle:(NSBundle *)bundle error:(NSError **)error;

- (BOOL)uploadDocument:(Model3dDocument *)doc
               metrics:(nullable NSDictionary *)metrics
         hasAnimations:(BOOL)hasAnimations
                 error:(NSError **)error;

- (void)detachDocument;
- (void)releaseScene;

- (void)resetViewWithPreset:(Model3dStandardView)preset;
- (void)setOrthographic:(BOOL)orthographic;
- (void)zoomByFactor:(double)factor;
- (void)orbitByDeltaX:(CGFloat)dx deltaY:(CGFloat)dy;
- (void)panByDeltaX:(CGFloat)dx deltaY:(CGFloat)dy;
- (void)setSectionPlaneEnabled:(BOOL)enabled axis:(NSInteger)axis normalizedOffset:(double)offset;
- (void)setAnimationPlaying:(BOOL)playing;
- (void)selectAnimationAtIndex:(NSInteger)index;
- (void)pauseAnimationLoop;
- (void)resumeAnimationLoop;
- (void)requestDrawing;
- (void)takeSnapshot:(void (^)(UIImage * _Nullable image, NSError * _Nullable error))completion;

@end

NS_ASSUME_NONNULL_END
