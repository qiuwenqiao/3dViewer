// Native, offline 3D viewer controller. Only this class is public to binary hosts.
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, NL3DStandardView) {
    NL3DStandardViewIsometric = 0,
    NL3DStandardViewFront     = 1,
    NL3DStandardViewRight     = 2,
    NL3DStandardViewTop       = 3,
    NL3DStandardViewBack      = 4,
    NL3DStandardViewLeft      = 5,
    NL3DStandardViewBottom    = 6,
};

/// Called on a background worker thread with a fresh 32-byte X25519 public key.
/// Must return 136 bytes: 64-byte SWZPHX01 context header + 72-byte HPKE sealed grant.
typedef NSData * _Nullable (^NL3DOnlineGrantHandler)(NSData *publicKey32, NSError * _Nullable * _Nullable error);

@interface NL3DViewerController : UIViewController

@property (nonatomic, readonly) NSURL *fileURL;
/// Optional original filename (e.g. @"shell.sldprt") when fileURL points to an extensionless decrypted copy.
@property (nonatomic, copy, nullable) NSString *displayFileName;
@property (nonatomic, copy) NSString *language;
/// Enable only for a disposable decrypted copy. Defaults to NO.
@property (nonatomic) BOOL deleteFileOnClose;
/// Controls whether the built-in top toolbar is displayed. Defaults to YES.
/// Hosts providing a custom floating HUD can set this to NO before the view loads.
@property (nonatomic) BOOL showsBuiltInToolbar;
@property (nonatomic, readonly, getter=isLoading) BOOL loading;
@property (nonatomic, readonly, nullable) NSError *lastError;

/// Lightweight part tree, animation clips, and render statistics; no source 3D coordinates are exposed.
@property (nonatomic, readonly) NSArray<NSDictionary *> *modelNodes;
@property (nonatomic, readonly) NSArray<NSDictionary *> *modelAnimations;
@property (nonatomic, readonly) BOOL hasAnimations;
@property (nonatomic, readonly, getter=isAnimationPlaying) BOOL animationPlaying;
@property (nonatomic, readonly) NSInteger activeAnimationIndex;
@property (nonatomic, readonly, nullable) NSDictionary *renderStatistics;

/// Optional lifecycle callbacks invoked on the main thread.
@property (nonatomic, copy, nullable) void (^onLoaded)(NL3DViewerController *viewer);
@property (nonatomic, copy, nullable) void (^onError)(NL3DViewerController *viewer, NSError *error);

+ (BOOL)canPreviewURL:(NSURL *)url;
+ (BOOL)canPreviewFilename:(NSString *)filename;

- (instancetype)initWithFileURL:(NSURL *)fileURL NS_DESIGNATED_INITIALIZER;
- (instancetype)initWithFileURL:(NSURL *)fileURL
                displayFileName:(nullable NSString *)displayFileName;
- (instancetype)initWithProtectedFileURL:(NSURL *)fileURL
                         displayFileName:(nullable NSString *)displayFileName
                            grantHandler:(NL3DOnlineGrantHandler)grantHandler;
- (instancetype)initWithNibName:(nullable NSString *)name bundle:(nullable NSBundle *)bundle NS_UNAVAILABLE;
- (instancetype)initWithCoder:(NSCoder *)coder NS_UNAVAILABLE;

/// Main-thread view control API.
- (void)resetModelView;
- (void)selectStandardView:(NL3DStandardView)standardView;
- (void)setOrthographicProjection:(BOOL)orthographic;
- (void)zoomByFactor:(double)factor;
- (void)setNodeIdentifier:(NSNumber *)identifier visible:(BOOL)visible;
- (void)setSectionPlaneEnabled:(BOOL)enabled axis:(NSInteger)axis normalizedOffset:(double)offset;
- (void)setAnimationPlaying:(BOOL)playing;
- (void)selectAnimationAtIndex:(NSInteger)index;

/// Captures only the 3D canvas at its physical pixel resolution (excluding native toolbars).
- (void)takeSnapshotWithCompletion:(void (^)(UIImage * _Nullable image, NSError * _Nullable error))completion;

@end

NS_ASSUME_NONNULL_END
