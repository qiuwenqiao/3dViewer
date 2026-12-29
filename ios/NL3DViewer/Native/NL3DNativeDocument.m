#import "NL3DNativeDocument.h"

static NSError *NL3DNativeError(NSString *message, NSInteger code) {
    return [NSError errorWithDomain:@"NL3DViewer.Native"
                               code:code
                           userInfo:@{NSLocalizedDescriptionKey: message ?: @"Native 3D viewer error"}];
}

@interface NL3DCancellation : NSObject
@property (nonatomic, readonly) Model3dCancelToken *token;
- (void)cancel;
@end

@implementation NL3DCancellation
- (instancetype)init {
    if ((self = [super init])) {
        _token = model3d_cancel_token_new();
    }
    return self;
}
- (void)cancel {
    if (_token) model3d_cancel_trigger(_token);
}
- (void)dealloc {
    if (_token) model3d_cancel_token_free(_token);
}
@end

@interface NL3DNativeDocument ()
@property (nonatomic, strong) dispatch_queue_t preparationQueue;
@property (nonatomic, readwrite, nullable) Model3dDocument *document;
@property (nonatomic, readwrite) NSArray<NSDictionary *> *nodes;
@property (nonatomic, readwrite, nullable) NSDictionary *metrics;
@property (nonatomic, strong) NL3DCancellation *openCancellation;
@property (atomic) BOOL closed;
@end

@implementation NL3DNativeDocument

- (instancetype)init {
    if ((self = [super init])) {
        _preparationQueue = dispatch_queue_create("com.itensoft.NL3DViewer.document", DISPATCH_QUEUE_SERIAL);
        _openCancellation = [NL3DCancellation new];
        _nodes = @[];
    }
    return self;
}

- (void)openURL:(NSURL *)url
displayFileName:(nullable NSString *)displayFileName
     completion:(void (^)(NSArray<NSDictionary *> * _Nullable,
                          NSDictionary * _Nullable,
                          NSError * _Nullable))completion {
    NL3DCancellation *cancellation = self.openCancellation;
    NSString *path = url.path;
    NSString *logicalName = displayFileName.length > 0 ? displayFileName : url.lastPathComponent;
    dispatch_async(self.preparationQueue, ^{
        @autoreleasepool {
            if (self.closed) return;
            Model3dOpenOptions options = {
                .max_file_bytes = 256ULL * 1024ULL * 1024ULL,
                .max_triangles = 15000000U,
                .linear_deflection = 0.0f,
                .angular_deflection = 0.35f,
                .allow_sibling_files = true,
            };
            Model3dDocument *doc = model3d_document_open_path(
                path.UTF8String,
                logicalName.UTF8String,
                &options,
                cancellation.token
            );
            if (!doc) {
                const char *err = model3d_last_error();
                NSString *msg = err ? [NSString stringWithUTF8String:err] : @"Failed to open 3D model";
                NSInteger code = [msg isEqualToString:@"CANCELLED"] ? NSUserCancelledError : 1;
                if (!self.closed) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        if (!self.closed) completion(nil, nil, NL3DNativeError(msg, code));
                    });
                }
                return;
            }

            NSError *jsonError = nil;
            NSArray<NSDictionary *> *parsedNodes = @[];
            char *nodesJson = model3d_document_nodes_json(doc);
            if (nodesJson) {
                NSData *data = [[NSString stringWithUTF8String:nodesJson] dataUsingEncoding:NSUTF8StringEncoding];
                model3d_string_free(nodesJson);
                id obj = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:&jsonError] : nil;
                if ([obj isKindOfClass:NSArray.class]) parsedNodes = obj;
            }

            NSDictionary *parsedMetrics = nil;
            char *metricsJson = model3d_document_metrics_json(doc);
            if (metricsJson) {
                NSData *data = [[NSString stringWithUTF8String:metricsJson] dataUsingEncoding:NSUTF8StringEncoding];
                model3d_string_free(metricsJson);
                id obj = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:&jsonError] : nil;
                if ([obj isKindOfClass:NSDictionary.class]) parsedMetrics = obj;
            }

            if (self.closed) {
                model3d_document_free(doc);
                return;
            }
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self.closed) {
                    dispatch_async(self.preparationQueue, ^{
                        model3d_document_free(doc);
                    });
                    return;
                }
                self.document = doc;
                self.nodes = parsedNodes;
                self.metrics = parsedMetrics;
                completion(parsedNodes, parsedMetrics, nil);
            });
        }
    });
}

- (void)cancelOpening {
    [self.openCancellation cancel];
}

- (void)releaseCPUBuffers {
    if (self.document) {
        model3d_document_release_cpu_buffers(self.document);
    }
}

- (BOOL)setNodeIdentifier:(uint32_t)nodeId visible:(BOOL)visible {
    if (!self.document) return NO;
    BOOL changed = model3d_document_set_node_visible(self.document, nodeId, visible);
    if (changed) {
        char *nodesJson = model3d_document_nodes_json(self.document);
        if (nodesJson) {
            NSData *data = [[NSString stringWithUTF8String:nodesJson] dataUsingEncoding:NSUTF8StringEncoding];
            model3d_string_free(nodesJson);
            id obj = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
            if ([obj isKindOfClass:NSArray.class]) self.nodes = obj;
        }
    }
    return changed;
}

- (void)closeDeletingURL:(nullable NSURL *)disposableURL {
    if (self.closed) return;
    self.closed = YES;
    [self.openCancellation cancel];
    Model3dDocument *docToFree = self.document;
    self.document = NULL;
    // Queue destruction strictly after any running open call completes.
    dispatch_async(self.preparationQueue, ^{
        @autoreleasepool {
            if (docToFree) {
                model3d_document_free(docToFree);
            }
            if (disposableURL) {
                [NSFileManager.defaultManager removeItemAtURL:disposableURL error:nil];
            }
        }
    });
}

- (void)dealloc {
    if (_document) {
        model3d_document_free(_document);
        _document = NULL;
    }
}

@end
