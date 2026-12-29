#import <UIKit/UIKit.h>
#import <NL3DViewer/NL3DViewer.h>

static NSURL *DocsURL(NSString *name) {
    NSURL *docs = [NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
    return [docs URLByAppendingPathComponent:name];
}

static void WriteJSON(NSString *name, NSDictionary *payload) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:NSJSONWritingPrettyPrinted error:nil];
    [data writeToURL:DocsURL(name) atomically:YES];
}

static NSDictionary *AnalyzeImage(UIImage *image) {
    CGImageRef cg = image.CGImage;
    if (!cg) return @{@"valid": @NO};
    size_t w = CGImageGetWidth(cg), h = CGImageGetHeight(cg);
    if (w == 0 || h == 0) return @{@"valid": @NO};
    uint8_t *buf = calloc(w * h, 4);
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(buf, w, h, 8, w * 4, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), cg);
    CGContextRelease(ctx);
    CGColorSpaceRelease(cs);

    // Sample background at (0,0) and count pixels differing from it.
    uint8_t bgR = buf[0], bgG = buf[1], bgB = buf[2];
    size_t nonBg = 0, total = w * h;
    for (size_t i = 0; i < total; i++) {
        int dr = abs((int)buf[i * 4] - (int)bgR);
        int dg = abs((int)buf[i * 4 + 1] - (int)bgG);
        int db = abs((int)buf[i * 4 + 2] - (int)bgB);
        if (dr + dg + db > 18) nonBg++;
    }
    free(buf);
    return @{
        @"valid": @YES,
        @"width": @(w),
        @"height": @(h),
        @"nonBackgroundPixels": @(nonBg),
        @"nonBackgroundRatio": @((double)nonBg / (double)MAX((size_t)1, total)),
    };
}

static BOOL ImagesNearlyIdentical(UIImage *a, UIImage *b, double *outDiffRatio) {
    CGImageRef ca = a.CGImage, cb = b.CGImage;
    if (!ca || !cb) return NO;
    size_t w = CGImageGetWidth(ca), h = CGImageGetHeight(ca);
    if (w != CGImageGetWidth(cb) || h != CGImageGetHeight(cb) || w == 0 || h == 0) return NO;
    uint8_t *ba = calloc(w * h, 4), *bb = calloc(w * h, 4);
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef xa = CGBitmapContextCreate(ba, w, h, 8, w * 4, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGContextRef xb = CGBitmapContextCreate(bb, w, h, 8, w * 4, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGContextDrawImage(xa, CGRectMake(0, 0, w, h), ca);
    CGContextDrawImage(xb, CGRectMake(0, 0, w, h), cb);
    CGContextRelease(xa); CGContextRelease(xb); CGColorSpaceRelease(cs);
    size_t diff = 0, total = w * h;
    for (size_t i = 0; i < total; i++) {
        int d = abs((int)ba[i * 4] - (int)bb[i * 4]) + abs((int)ba[i * 4 + 1] - (int)bb[i * 4 + 1]) + abs((int)ba[i * 4 + 2] - (int)bb[i * 4 + 2]);
        if (d > 12) diff++;
    }
    free(ba); free(bb);
    double ratio = (double)diff / (double)total;
    if (outDiffRatio) *outDiffRatio = ratio;
    return ratio < 0.01;
}

@interface NL3DBinaryHost : UIResponder <UIApplicationDelegate, UIWindowSceneDelegate>
@property (nonatomic, strong) UIWindow *window;
@property (nonatomic, strong) UINavigationController *nav;
@property (nonatomic, copy) NSString *mode;
@property (nonatomic, copy) NSString *sampleName;
@property (nonatomic) BOOL finished;
@end

@implementation NL3DBinaryHost

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
    return YES;
}

- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)connectionOptions {
    UIWindowScene *ws = (UIWindowScene *)scene;
    self.window = [[UIWindow alloc] initWithWindowScene:ws];
    UIViewController *root = [UIViewController new];
    root.view.backgroundColor = UIColor.systemBackgroundColor;
    root.title = @"Host";
    self.nav = [[UINavigationController alloc] initWithRootViewController:root];
    self.window.rootViewController = self.nav;
    [self.window makeKeyAndVisible];

    NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
    self.mode = args.count > 1 ? args[1] : @"navigation";
    self.sampleName = args.count > 2 ? args[2] : @"two_parts.obj";

    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [self runCase];
    });
}

- (void)finishWithResult:(NSDictionary *)result {
    if (self.finished) return;
    self.finished = YES;
    WriteJSON(@"result.json", result);
}

- (void)waitForViewer:(NL3DViewerController *)viewer
             deadline:(CFTimeInterval)deadline
           completion:(void (^)(BOOL loaded, NSError * _Nullable error))completion {
    if (!viewer.isLoading && (viewer.renderStatistics != nil || viewer.lastError != nil)) {
        completion(viewer.lastError == nil && viewer.renderStatistics != nil, viewer.lastError);
        return;
    }
    if (CACurrentMediaTime() > deadline) {
        completion(NO, [NSError errorWithDomain:@"BinaryTest" code:99 userInfo:@{NSLocalizedDescriptionKey: @"Timed out waiting for NL3DViewer"}]);
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.15 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [self waitForViewer:viewer deadline:deadline completion:completion];
    });
}

- (NSURL *)bundledSampleURL:(NSString *)name {
    return [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:name];
}

- (void)runCase {
    WriteJSON(@"progress.json", @{@"stage": @"starting", @"mode": self.mode, @"sample": self.sampleName});

    if ([self.mode isEqualToString:@"invalid"]) {
        NSURL *bad = DocsURL(@"corrupt.stl");
        [@"not valid stl content" writeToURL:bad atomically:YES encoding:NSUTF8StringEncoding error:nil];
        NL3DViewerController *viewer = [[NL3DViewerController alloc] initWithFileURL:bad];
        [self.nav pushViewController:viewer animated:NO];
        [self waitForViewer:viewer deadline:CACurrentMediaTime() + 15 completion:^(BOOL loaded, NSError *error) {
            BOOL ok = (!loaded && error != nil && error.localizedDescription.length > 0);
            [self finishWithResult:@{@"ok": @(ok), @"errorMessage": error.localizedDescription ?: @""}];
        }];
        return;
    }

    if ([self.mode isEqualToString:@"delete"]) {
        NSURL *src = [self bundledSampleURL:self.sampleName];
        NSURL *copy = DocsURL(@"disposable_copy.bin");
        [NSFileManager.defaultManager removeItemAtURL:copy error:nil];
        [NSFileManager.defaultManager copyItemAtURL:src toURL:copy error:nil];
        NL3DViewerController *viewer = [[NL3DViewerController alloc] initWithFileURL:copy displayFileName:self.sampleName];
        viewer.deleteFileOnClose = YES;
        [self.nav pushViewController:viewer animated:NO];
        [self waitForViewer:viewer deadline:CACurrentMediaTime() + 30 completion:^(BOOL loaded, NSError *error) {
            if (!loaded) {
                [self finishWithResult:@{@"ok": @NO, @"error": error.localizedDescription ?: @"Load failed"}];
                return;
            }
            [self.nav popViewControllerAnimated:NO];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.8 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                BOOL stillExists = [NSFileManager.defaultManager fileExistsAtPath:copy.path];
                [self finishWithResult:@{@"ok": @(!stillExists), @"deleted": @(!stillExists)}];
            });
        }];
        return;
    }

    if ([self.mode isEqualToString:@"modal"]) {
        NSURL *src = [self bundledSampleURL:self.sampleName];
        NL3DViewerController *viewer = [[NL3DViewerController alloc] initWithFileURL:src];
        UINavigationController *modalNav = [[UINavigationController alloc] initWithRootViewController:viewer];
        [self.nav presentViewController:modalNav animated:NO completion:^{
            [self waitForViewer:viewer deadline:CACurrentMediaTime() + 30 completion:^(BOOL loaded, NSError *error) {
                BOOL locked = viewer.modalInPresentation && modalNav.modalInPresentation;
                [modalNav dismissViewControllerAnimated:NO completion:^{
                    BOOL restored = !modalNav.modalInPresentation;
                    [self finishWithResult:@{@"ok": @(loaded && locked && restored), @"locked": @(locked), @"restored": @(restored)}];
                }];
            }];
        }];
        return;
    }

    if ([self.mode isEqualToString:@"cancel"]) {
        NSURL *src = [self bundledSampleURL:self.sampleName];
        NL3DViewerController *first = [[NL3DViewerController alloc] initWithFileURL:src];
        [self.nav pushViewController:first animated:NO];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.05 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            [self.nav popViewControllerAnimated:NO];
            NL3DViewerController *second = [[NL3DViewerController alloc] initWithFileURL:src];
            [self.nav pushViewController:second animated:NO];
            [self waitForViewer:second deadline:CACurrentMediaTime() + 30 completion:^(BOOL loaded, NSError *error) {
                [self finishWithResult:@{@"ok": @(loaded), @"statistics": second.renderStatistics ?: @{}, @"error": error.localizedDescription ?: @""}];
            }];
        });
        return;
    }

    BOOL origPopEnabled = ![self.mode isEqualToString:@"disabled"];
    self.nav.interactivePopGestureRecognizer.enabled = origPopEnabled;
    NSURL *src = [self bundledSampleURL:self.sampleName];
    NL3DViewerController *viewer = [[NL3DViewerController alloc] initWithFileURL:src];
    viewer.language = @"zh-CN";
    [self.nav pushViewController:viewer animated:NO];

    [self waitForViewer:viewer deadline:CACurrentMediaTime() + 30 completion:^(BOOL loaded, NSError *error) {
        if (!loaded) {
            [self finishWithResult:@{@"ok": @NO, @"error": error.localizedDescription ?: @"Load failed"}];
            return;
        }
        BOOL popDisabledDuringPreview = !self.nav.interactivePopGestureRecognizer.enabled;
        [viewer takeSnapshotWithCompletion:^(UIImage *initialImg, NSError *snapErr) {
            if (!initialImg || snapErr) {
                [self finishWithResult:@{@"ok": @NO, @"error": snapErr.localizedDescription ?: @"Initial snapshot failed"}];
                return;
            }
            [UIImagePNGRepresentation(initialImg) writeToURL:DocsURL(@"initial.png") atomically:YES];
            NSDictionary *initialStats = AnalyzeImage(initialImg);

            // Exercise controls: Front view, Ortho, Zoom, Section, Node toggle, then Reset.
            [viewer selectStandardView:NL3DStandardViewFront];
            [viewer setOrthographicProjection:YES];
            [viewer zoomByFactor:1.5];
            [viewer setSectionPlaneEnabled:YES axis:0 normalizedOffset:0.5];
            NSNumber *firstNodeId = viewer.modelNodes.firstObject[@"id"];
            if (firstNodeId) [viewer setNodeIdentifier:firstNodeId visible:NO];

            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.25 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                [viewer takeSnapshotWithCompletion:^(UIImage *mutatedImg, NSError *mErr) {
                    if (mutatedImg) [UIImagePNGRepresentation(mutatedImg) writeToURL:DocsURL(@"mutated.png") atomically:YES];
                    if (firstNodeId) [viewer setNodeIdentifier:firstNodeId visible:YES];
                    [viewer setSectionPlaneEnabled:NO axis:0 normalizedOffset:0.5];
                    [viewer setOrthographicProjection:NO];
                    [viewer resetModelView];

                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.25 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                        [viewer takeSnapshotWithCompletion:^(UIImage *resetImg, NSError *rErr) {
                            if (!resetImg || rErr) {
                                [self finishWithResult:@{@"ok": @NO, @"error": rErr.localizedDescription ?: @"Reset snapshot failed"}];
                                return;
                            }
                            [UIImagePNGRepresentation(resetImg) writeToURL:DocsURL(@"reset.png") atomically:YES];
                            double resetDiff = 1.0;
                            BOOL resetMatched = ImagesNearlyIdentical(initialImg, resetImg, &resetDiff);
                            double nonBgRatio = [initialStats[@"nonBackgroundRatio"] doubleValue];

                            [self.nav popViewControllerAnimated:NO];
                            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                                BOOL popRestored = (self.nav.interactivePopGestureRecognizer.enabled == origPopEnabled);
                                BOOL ok = (nonBgRatio > 0.01) && popDisabledDuringPreview && popRestored && resetMatched;
                                [self finishWithResult:@{
                                    @"ok": @(ok),
                                    @"popDisabledDuringPreview": @(popDisabledDuringPreview),
                                    @"popRestored": @(popRestored),
                                    @"resetMatched": @(resetMatched),
                                    @"resetDiffRatio": @(resetDiff),
                                    @"initialImage": initialStats,
                                    @"nodeCount": @(viewer.modelNodes.count),
                                    @"statistics": viewer.renderStatistics ?: @{},
                                }];
                            });
                        }];
                    });
                }];
            });
        }];
    }];
}

@end

int main(int argc, char *argv[]) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass(NL3DBinaryHost.class));
    }
}
