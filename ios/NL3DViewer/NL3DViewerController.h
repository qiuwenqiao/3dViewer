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

@interface NL3DViewerController : UIViewController

@property (nonatomic, readonly) NSURL *fileURL;
/// Optional original filename (e.g. @"shell.sldprt") when fileURL points to an extensionless decrypted copy.
@property (nonatomic, copy, nullable) NSString *displayFileName;
@property (nonatomic, copy) NSString *language;
/// Enable only for a disposable decrypted copy. Defaults to NO.
@property (nonatomic) BOOL deleteFileOnClose;
@property (nonatomic, readonly, getter=isLoading) BOOL loading;
@property (nonatomic, readonly, nullable) NSError *lastError;

/// Lightweight part tree and render statistics; no source 3D coordinates are exposed.
@property (nonatomic, readonly) NSArray<NSDictionary *> *modelNodes;
@property (nonatomic, readonly, nullable) NSDictionary *renderStatistics;

+ (BOOL)canPreviewURL:(NSURL *)url;
+ (BOOL)canPreviewFilename:(NSString *)filename;

- (instancetype)initWithFileURL:(NSURL *)fileURL NS_DESIGNATED_INITIALIZER;
- (instancetype)initWithFileURL:(NSURL *)fileURL
                displayFileName:(nullable NSString *)displayFileName;
- (instancetype)initWithNibName:(nullable NSString *)name bundle:(nullable NSBundle *)bundle NS_UNAVAILABLE;
- (instancetype)initWithCoder:(NSCoder *)coder NS_UNAVAILABLE;

/// Main-thread view control API.
- (void)resetModelView;
- (void)selectStandardView:(NL3DStandardView)standardView;
- (void)setOrthographicProjection:(BOOL)orthographic;
- (void)zoomByFactor:(double)factor;
- (void)setNodeIdentifier:(NSNumber *)identifier visible:(BOOL)visible;
- (void)setSectionPlaneEnabled:(BOOL)enabled axis:(NSInteger)axis normalizedOffset:(double)offset;

/// Captures only the 3D canvas at its physical pixel resolution (excluding native toolbars).
- (void)takeSnapshotWithCompletion:(void (^)(UIImage * _Nullable image, NSError * _Nullable error))completion;

@end

NS_ASSUME_NONNULL_END
