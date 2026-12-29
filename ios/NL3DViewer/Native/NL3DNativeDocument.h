#import <Foundation/Foundation.h>
#import "model3d_ffi.h"
#import "../NL3DViewerController.h"

NS_ASSUME_NONNULL_BEGIN

@interface NL3DNativeDocument : NSObject

@property (nonatomic, readonly, nullable) Model3dDocument *document;
@property (nonatomic, readonly) NSArray<NSDictionary *> *nodes;
@property (nonatomic, readonly) NSArray<NSDictionary *> *animations;
@property (nonatomic, readonly, nullable) NSDictionary *metrics;

- (void)openURL:(NSURL *)url
displayFileName:(nullable NSString *)displayFileName
   grantHandler:(nullable NL3DOnlineGrantHandler)grantHandler
     completion:(void (^)(NSArray<NSDictionary *> * _Nullable nodes,
                          NSDictionary * _Nullable metrics,
                          NSArray<NSDictionary *> * _Nullable animations,
                          NSError * _Nullable error))completion;

- (void)cancelOpening;
- (void)releaseCPUBuffers;
- (BOOL)setNodeIdentifier:(uint32_t)nodeId visible:(BOOL)visible;

/// Cancels any active open, waits for the serial preparation queue to drain,
/// frees the Rust document handle, and optionally removes a disposable file URL.
- (void)closeDeletingURL:(nullable NSURL *)disposableURL;

@end

NS_ASSUME_NONNULL_END
