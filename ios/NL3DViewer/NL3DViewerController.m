// Native, offline 3D viewer controller. Only this class is public to binary hosts.
#import "NL3DViewerController.h"
#import "Native/NL3DNativeDocument.h"
#import "Native/NL3DMetalView.h"
#import <QuartzCore/QuartzCore.h>

@interface NL3DToolbarView : UIView
@property (nonatomic, copy) NSArray<UIButton *> *actionButtons;
@property (nonatomic, strong) UIView *separator;
@end

@implementation NL3DToolbarView

- (instancetype)initWithButtons:(NSArray<UIButton *> *)buttons {
    if ((self = [super initWithFrame:CGRectZero])) {
        self.actionButtons = buttons;
        self.backgroundColor = UIColor.secondarySystemBackgroundColor;
        self.accessibilityIdentifier = @"model3d.toolbar";
        for (UIButton *button in buttons) [self addSubview:button];
        self.separator = [UIView new];
        self.separator.backgroundColor = UIColor.separatorColor;
        [self addSubview:self.separator];
    }
    return self;
}

- (CGFloat)layoutButtonsForWidth:(CGFloat)width applyFrames:(BOOL)applyFrames {
    const CGFloat horizontalInset = 8, verticalInset = 4, buttonSpacing = 4;
    CGFloat availableWidth = MAX(44, width - horizontalInset * 2);
    NSMutableArray<NSArray<UIButton *> *> *rows = [NSMutableArray new];
    NSMutableArray<UIButton *> *row = [NSMutableArray new];
    CGFloat rowWidth = 0, rowHeight = 44;
    for (UIButton *button in self.actionButtons) {
        CGSize fit = [button sizeThatFits:CGSizeMake(CGFLOAT_MAX, CGFLOAT_MAX)];
        CGFloat buttonWidth = MIN(availableWidth, MAX(44, ceil(fit.width) + 12));
        CGFloat spacing = row.count ? buttonSpacing : 0;
        if (row.count && rowWidth + spacing + buttonWidth > availableWidth) {
            [rows addObject:row.copy];
            row = [NSMutableArray new];
            rowWidth = 0;
            spacing = 0;
        }
        [row addObject:button];
        rowWidth += spacing + buttonWidth;
        rowHeight = MAX(rowHeight, ceil(fit.height) + 12);
    }
    if (row.count) [rows addObject:row.copy];
    if (applyFrames) {
        CGFloat y = verticalInset;
        for (NSArray<UIButton *> *buttons in rows) {
            CGFloat requiredWidth = buttonSpacing * MAX(0, (NSInteger)buttons.count - 1);
            for (UIButton *button in buttons) {
                requiredWidth += MIN(availableWidth, MAX(44, ceil([button sizeThatFits:CGSizeMake(CGFLOAT_MAX, CGFLOAT_MAX)].width) + 12));
            }
            CGFloat extra = buttons.count > 1 ? MAX(0, availableWidth - requiredWidth) / (buttons.count - 1) : 0;
            CGFloat x = horizontalInset;
            for (UIButton *button in buttons) {
                CGFloat bw = MIN(availableWidth, MAX(44, ceil([button sizeThatFits:CGSizeMake(CGFLOAT_MAX, CGFLOAT_MAX)].width) + 12));
                button.frame = CGRectMake(x, y, bw, rowHeight);
                x += bw + buttonSpacing + extra;
            }
            y += rowHeight + buttonSpacing;
        }
    }
    return verticalInset * 2 + rows.count * rowHeight + MAX(0, (NSInteger)rows.count - 1) * buttonSpacing;
}

- (CGSize)intrinsicContentSize {
    CGFloat width = self.bounds.size.width > 0 ? self.bounds.size.width : UIScreen.mainScreen.bounds.size.width;
    return CGSizeMake(UIViewNoIntrinsicMetric, [self layoutButtonsForWidth:width applyFrames:NO]);
}

- (void)layoutSubviews {
    [super layoutSubviews];
    CGFloat height = [self layoutButtonsForWidth:self.bounds.size.width applyFrames:YES];
    if (fabs(height - self.bounds.size.height) > 0.5) [self invalidateIntrinsicContentSize];
    CGFloat sepHeight = 1.0 / (self.window.screen.scale ?: UIScreen.mainScreen.scale);
    self.separator.frame = CGRectMake(0, self.bounds.size.height - sepHeight, self.bounds.size.width, sepHeight);
}

- (void)traitCollectionDidChange:(UITraitCollection *)previousTraits {
    [super traitCollectionDidChange:previousTraits];
    if (![self.traitCollection.preferredContentSizeCategory isEqual:previousTraits.preferredContentSizeCategory]) {
        for (UIButton *button in self.actionButtons) {
            button.titleLabel.font = [UIFont preferredFontForTextStyle:UIFontTextStyleCallout];
        }
        [self invalidateIntrinsicContentSize];
        [self setNeedsLayout];
    }
}

@end

@interface NL3DViewerController () <UIGestureRecognizerDelegate>
@property (nonatomic, readwrite) NSURL *fileURL;
@property (nonatomic, copy, nullable) NL3DOnlineGrantHandler grantHandler;
@property (nonatomic, readwrite, getter=isLoading) BOOL loading;
@property (nonatomic, readwrite, nullable) NSError *lastError;
@property (nonatomic, readwrite) NSArray<NSDictionary *> *modelNodes;
@property (nonatomic, readwrite) NSArray<NSDictionary *> *modelAnimations;
@property (nonatomic, readwrite, getter=isAnimationPlaying) BOOL animationPlaying;
@property (nonatomic, readwrite) NSInteger activeAnimationIndex;
@property (nonatomic, readwrite, nullable) NSDictionary *renderStatistics;
@property (nonatomic) BOOL loadedNotified;

@property (nonatomic, strong, nullable) NL3DNativeDocument *document;
@property (nonatomic, strong, nullable) NL3DMetalView *metalView;
@property (nonatomic, strong) UIActivityIndicatorView *activity;
@property (nonatomic, strong) UILabel *errorLabel;
@property (nonatomic, strong) NL3DToolbarView *toolbar;
@property (nonatomic, strong) UIButton *viewsButton;
@property (nonatomic, strong) UIButton *nodesButton;
@property (nonatomic, strong) UIButton *projectionButton;
@property (nonatomic, strong) UIButton *sectionButton;
@property (nonatomic) BOOL sectionActive;
@property (nonatomic) NSInteger sectionAxis;
@property (nonatomic) BOOL orthographic;
@property (nonatomic) BOOL closing;
@property (nonatomic) BOOL cleanedUp;
@property (nonatomic) CFTimeInterval openedAt;
@property (nonatomic, strong, nullable) NSTimer *timeout;
@property (nonatomic) CGSize pixelSize;

@property (nonatomic, weak) UIGestureRecognizer *edgePopGesture;
@property (nonatomic, weak) UIGestureRecognizer *contentPopGesture;
@property (nonatomic, weak) UINavigationController *previewNavigationController;
@property (nonatomic) BOOL returnStateSaved;
@property (nonatomic) BOOL edgePopWasEnabled;
@property (nonatomic) BOOL contentPopWasEnabled;
@property (nonatomic) BOOL navigationWasModalInPresentation;
@property (nonatomic) BOOL viewerWasModalInPresentation;
@end

@implementation NL3DViewerController

+ (BOOL)canPreviewURL:(NSURL *)url {
    if (!url.isFileURL) return NO;
    return [self canPreviewFilename:url.lastPathComponent];
}

+ (BOOL)canPreviewFilename:(NSString *)filename {
    if (filename.length == 0) return NO;
    return model3d_can_preview_filename(filename.UTF8String);
}

- (instancetype)initWithFileURL:(NSURL *)fileURL {
    if ((self = [super initWithNibName:nil bundle:nil])) {
        _fileURL = [fileURL copy];
        _language = [NSLocale.preferredLanguages.firstObject hasPrefix:@"zh"] ? @"zh-CN" : @"en-US";
        _showsBuiltInToolbar = YES;
        _modelNodes = @[];
        _modelAnimations = @[];
        self.title = fileURL.lastPathComponent;
    }
    return self;
}

- (instancetype)initWithFileURL:(NSURL *)fileURL displayFileName:(nullable NSString *)displayFileName {
    if ((self = [self initWithFileURL:fileURL])) {
        if (displayFileName.length > 0) {
            _displayFileName = [displayFileName copy];
            self.title = displayFileName;
        }
    }
    return self;
}

- (instancetype)initWithProtectedFileURL:(NSURL *)fileURL
                         displayFileName:(nullable NSString *)displayFileName
                            grantHandler:(NL3DOnlineGrantHandler)grantHandler {
    if ((self = [self initWithFileURL:fileURL displayFileName:displayFileName])) {
        _grantHandler = [grantHandler copy];
    }
    return self;
}

- (BOOL)hasAnimations {
    return self.modelAnimations.count > 0;
}

- (NSString *)effectiveFileName {
    return self.displayFileName.length > 0 ? self.displayFileName : self.fileURL.lastPathComponent;
}

- (NSString *)localized:(NSString *)chinese english:(NSString *)english {
    return [self.language hasPrefix:@"zh"] ? chinese : english;
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.openedAt = CACurrentMediaTime();
    self.view.backgroundColor = self.showsBuiltInToolbar
        ? UIColor.systemBackgroundColor
        : [UIColor colorWithRed:30.0/255.0 green:41.0/255.0 blue:59.0/255.0 alpha:1.0];

    NSBundle *frameworkBundle = [NSBundle bundleForClass:NL3DViewerController.class];
    NSError *metalError = nil;
    self.metalView = [[NL3DMetalView alloc] initWithFrameworkBundle:frameworkBundle error:&metalError];

    self.activity = [[UIActivityIndicatorView alloc] initWithActivityIndicatorStyle:UIActivityIndicatorViewStyleLarge];
    self.activity.hidesWhenStopped = YES;
    if (!self.showsBuiltInToolbar) {
        self.activity.color = UIColor.whiteColor;
    }
    self.errorLabel = [UILabel new];
    self.errorLabel.numberOfLines = 0;
    self.errorLabel.textAlignment = NSTextAlignmentCenter;
    self.errorLabel.hidden = YES;
    self.errorLabel.textColor = self.showsBuiltInToolbar ? UIColor.labelColor : UIColor.whiteColor;

    [self configureToolbar];
    self.toolbar.hidden = !self.showsBuiltInToolbar;
    self.toolbar.translatesAutoresizingMaskIntoConstraints = NO;
    self.metalView.translatesAutoresizingMaskIntoConstraints = NO;
    self.activity.translatesAutoresizingMaskIntoConstraints = NO;
    self.errorLabel.translatesAutoresizingMaskIntoConstraints = NO;

    if (self.metalView) [self.view addSubview:self.metalView];
    [self.view addSubview:self.toolbar];
    [self.view addSubview:self.activity];
    [self.view addSubview:self.errorLabel];

    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [self.toolbar.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
        [self.toolbar.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [self.toolbar.topAnchor constraintEqualToAnchor:safe.topAnchor],
        [self.activity.centerXAnchor constraintEqualToAnchor:safe.centerXAnchor],
        [self.activity.centerYAnchor constraintEqualToAnchor:safe.centerYAnchor],
        [self.errorLabel.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:24],
        [self.errorLabel.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-24],
        [self.errorLabel.centerYAnchor constraintEqualToAnchor:safe.centerYAnchor],
    ]];
    if (self.metalView) {
        if (self.showsBuiltInToolbar) {
            [NSLayoutConstraint activateConstraints:@[
                [self.metalView.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
                [self.metalView.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
                [self.metalView.topAnchor constraintEqualToAnchor:self.toolbar.bottomAnchor],
                [self.metalView.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor],
            ]];
        } else {
            [NSLayoutConstraint activateConstraints:@[
                [self.metalView.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
                [self.metalView.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
                [self.metalView.topAnchor constraintEqualToAnchor:self.view.topAnchor],
                [self.metalView.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
            ]];
        }
    }
    [self updateToolbar];

    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(appWillResignActive) name:UIApplicationWillResignActiveNotification object:nil];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(appDidBecomeActive) name:UIApplicationDidBecomeActiveNotification object:nil];

    NSString *logicalName = [self effectiveFileName];
    if (!self.metalView || !self.fileURL.isFileURL || ![NSFileManager.defaultManager isReadableFileAtPath:self.fileURL.path]) {
        NSError *err = metalError ?: [NSError errorWithDomain:@"NL3DViewer"
                                                         code:1
                                                     userInfo:@{NSLocalizedDescriptionKey: [self localized:@"无法读取三维模型或渲染资源。" english:@"The 3D model or viewer resources are unavailable."]}];
        [self showError:err];
        return;
    }

    UIPanGestureRecognizer *orbitPan = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(handleOrbitPan:)];
    orbitPan.minimumNumberOfTouches = 1;
    orbitPan.maximumNumberOfTouches = 1;
    [self.metalView addGestureRecognizer:orbitPan];

    UIPanGestureRecognizer *twoFingerPan = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(handleTwoFingerPan:)];
    twoFingerPan.minimumNumberOfTouches = 2;
    twoFingerPan.maximumNumberOfTouches = 2;
    twoFingerPan.delegate = self;
    [self.metalView addGestureRecognizer:twoFingerPan];

    UIPinchGestureRecognizer *pinch = [[UIPinchGestureRecognizer alloc] initWithTarget:self action:@selector(handlePinch:)];
    pinch.delegate = self;
    [self.metalView addGestureRecognizer:pinch];

    UITapGestureRecognizer *doubleTap = [[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(resetModelView)];
    doubleTap.numberOfTapsRequired = 2;
    [self.metalView addGestureRecognizer:doubleTap];

    __weak typeof(self) weakSelf = self;
    self.metalView.renderCompleted = ^(NSDictionary *statistics, NSError *error) {
        typeof(self) self = weakSelf;
        if (!self || self.closing) return;
        if (error) {
            [self showError:error];
            return;
        }
        self.loading = NO;
        self.lastError = nil;
        [self.activity stopAnimating];
        [self.timeout invalidate];
        self.timeout = nil;
        NSMutableDictionary *merged = statistics ? [statistics mutableCopy] : [NSMutableDictionary new];
        merged[@"openedToFrameMs"] = @((CACurrentMediaTime() - self.openedAt) * 1000.0);
        self.renderStatistics = merged;
        if (!self.loadedNotified) {
            self.loadedNotified = YES;
            if (self.onLoaded) self.onLoaded(self);
        }
    };

    self.document = [NL3DNativeDocument new];
    self.loading = YES;
    [self.activity startAnimating];
    self.timeout = [NSTimer scheduledTimerWithTimeInterval:150.0 repeats:NO block:^(NSTimer *timer) {
        typeof(self) self = weakSelf;
        if (!self) return;
        [self.document cancelOpening];
        [self showError:[NSError errorWithDomain:@"NL3DViewer"
                                            code:2
                                        userInfo:@{NSLocalizedDescriptionKey: [self localized:@"模型加载超时，请返回后重试。" english:@"The 3D model took too long to load. Please reopen it."]}]];
    }];

    [self.document openURL:self.fileURL displayFileName:logicalName grantHandler:self.grantHandler completion:^(NSArray<NSDictionary *> *nodes, NSDictionary *metrics, NSArray<NSDictionary *> *animations, NSError *error) {
        typeof(self) self = weakSelf;
        if (!self || self.closing) return;
        if (error) {
            if (error.code != NSUserCancelledError) [self showError:error];
            return;
        }
        self.modelNodes = nodes ?: @[];
        self.modelAnimations = animations ?: @[];
        self->_activeAnimationIndex = 0;
        self->_animationPlaying = self.modelAnimations.count > 0;
        NSError *uploadError = nil;
        BOOL uploaded = [self.metalView uploadDocument:self.document.document metrics:metrics hasAnimations:self->_animationPlaying error:&uploadError];
        // Release large CPU vertex/index/texture arrays immediately after Metal upload.
        // Keyframe animation hierarchy is retained in Rust for continuous playback.
        [self.document releaseCPUBuffers];
        if (!uploaded) {
            [self showError:uploadError];
            return;
        }
        self.metalView.hidden = NO;
        [self updateToolbar];
        [self.metalView requestDrawing];
    }];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    if (!self.metalView || self.metalView.bounds.size.width <= 0 || self.metalView.bounds.size.height <= 0) return;
    CGFloat scale = self.view.window.screen.scale ?: UIScreen.mainScreen.scale;
    CGSize pixels = CGSizeMake(MAX(1, round(self.metalView.bounds.size.width * scale)), MAX(1, round(self.metalView.bounds.size.height * scale)));
    if (!CGSizeEqualToSize(self.pixelSize, pixels)) {
        self.pixelSize = pixels;
        self.metalView.drawableSize = pixels;
        [self.metalView requestDrawing];
    }
}

- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gestureRecognizer shouldRecognizeSimultaneouslyWithGestureRecognizer:(UIGestureRecognizer *)other {
    return ([gestureRecognizer isKindOfClass:UIPinchGestureRecognizer.class] && [other isKindOfClass:UIPanGestureRecognizer.class])
        || ([gestureRecognizer isKindOfClass:UIPanGestureRecognizer.class] && [other isKindOfClass:UIPinchGestureRecognizer.class]);
}

- (void)handleOrbitPan:(UIPanGestureRecognizer *)recognizer {
    CGPoint delta = [recognizer translationInView:self.metalView];
    [recognizer setTranslation:CGPointZero inView:self.metalView];
    [self.metalView orbitByDeltaX:delta.x deltaY:delta.y];
}

- (void)handleTwoFingerPan:(UIPanGestureRecognizer *)recognizer {
    CGPoint delta = [recognizer translationInView:self.metalView];
    [recognizer setTranslation:CGPointZero inView:self.metalView];
    [self.metalView panByDeltaX:delta.x deltaY:delta.y];
}

- (void)handlePinch:(UIPinchGestureRecognizer *)recognizer {
    if (recognizer.scale > 0 && isfinite(recognizer.scale)) {
        [self.metalView zoomByFactor:recognizer.scale];
    }
    recognizer.scale = 1.0;
}

- (void)showError:(NSError *)error {
    self.lastError = error;
    self.loading = NO;
    [self.timeout invalidate];
    self.timeout = nil;
    [self.activity stopAnimating];
    self.errorLabel.text = error.localizedDescription;
    self.errorLabel.hidden = NO;
    [self.metalView releaseScene];
    self.renderStatistics = nil;
    self.metalView.hidden = YES;
    if (self.onError) self.onError(self, error);
}

- (UIButton *)toolbarButtonWithTitle:(nullable NSString *)title symbol:(nullable NSString *)symbol action:(nullable SEL)action identifier:(NSString *)identifier {
    UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
    button.tintColor = UIColor.labelColor;
    button.accessibilityIdentifier = identifier;
    button.titleLabel.font = [UIFont preferredFontForTextStyle:UIFontTextStyleCallout];
    button.titleLabel.adjustsFontForContentSizeCategory = YES;
    if (title) [button setTitle:title forState:UIControlStateNormal];
    if (symbol) {
        UIImageSymbolConfiguration *cfg = [UIImageSymbolConfiguration configurationWithPointSize:18 weight:UIImageSymbolWeightRegular];
        [button setImage:[UIImage systemImageNamed:symbol withConfiguration:cfg] forState:UIControlStateNormal];
    }
    if (action) [button addTarget:self action:action forControlEvents:UIControlEventTouchUpInside];
    return button;
}

- (void)configureToolbar {
    self.viewsButton = [self toolbarButtonWithTitle:[self localized:@"视角" english:@"Views"] symbol:nil action:NULL identifier:@"model3d.views"];
    self.viewsButton.showsMenuAsPrimaryAction = YES;
    self.nodesButton = [self toolbarButtonWithTitle:[self localized:@"构件" english:@"Parts"] symbol:nil action:NULL identifier:@"model3d.parts"];
    self.nodesButton.showsMenuAsPrimaryAction = YES;
    self.projectionButton = [self toolbarButtonWithTitle:[self localized:@"透视" english:@"Persp"] symbol:nil action:@selector(toggleProjection) identifier:@"model3d.projection"];
    self.sectionButton = [self toolbarButtonWithTitle:[self localized:@"剖切" english:@"Section"] symbol:nil action:NULL identifier:@"model3d.section"];
    self.sectionButton.showsMenuAsPrimaryAction = YES;
    UIButton *fit = [self toolbarButtonWithTitle:[self localized:@"全图" english:@"Fit"] symbol:nil action:@selector(resetModelView) identifier:@"model3d.fit"];
    UIButton *info = [self toolbarButtonWithTitle:nil symbol:@"info.circle" action:@selector(showModelInformation) identifier:@"model3d.info"];
    info.accessibilityLabel = [self localized:@"模型信息" english:@"Model information"];
    self.toolbar = [[NL3DToolbarView alloc] initWithButtons:@[self.viewsButton, self.nodesButton, self.projectionButton, self.sectionButton, fit, info]];
}

- (void)updateToolbar {
    __weak typeof(self) weakSelf = self;
    NSArray<NSArray *> *presets = @[
        @[@(NL3DStandardViewIsometric), [self localized:@"等轴测" english:@"Isometric"]],
        @[@(NL3DStandardViewFront),     [self localized:@"前视图" english:@"Front"]],
        @[@(NL3DStandardViewRight),     [self localized:@"右视图" english:@"Right"]],
        @[@(NL3DStandardViewTop),       [self localized:@"俯视图" english:@"Top"]],
        @[@(NL3DStandardViewBack),      [self localized:@"后视图" english:@"Back"]],
        @[@(NL3DStandardViewLeft),      [self localized:@"左视图" english:@"Left"]],
        @[@(NL3DStandardViewBottom),    [self localized:@"仰视图" english:@"Bottom"]],
    ];
    NSMutableArray<UIAction *> *viewActions = [NSMutableArray new];
    for (NSArray *pair in presets) {
        NL3DStandardView preset = [pair[0] integerValue];
        [viewActions addObject:[UIAction actionWithTitle:pair[1] image:nil identifier:nil handler:^(UIAction *action) {
            [weakSelf selectStandardView:preset];
        }]];
    }
    self.viewsButton.menu = [UIMenu menuWithTitle:@"" children:viewActions];
    self.viewsButton.enabled = self.metalView.hasUploadedScene;

    NSMutableArray<UIAction *> *nodeActions = [NSMutableArray new];
    NSUInteger limit = MIN(self.modelNodes.count, 80);
    for (NSUInteger i = 0; i < limit; i++) {
        NSDictionary *node = self.modelNodes[i];
        NSNumber *nid = node[@"id"];
        NSString *name = node[@"name"] ?: nid.stringValue;
        BOOL visible = [node[@"visible"] boolValue];
        UIAction *act = [UIAction actionWithTitle:name image:nil identifier:nil handler:^(UIAction *action) {
            [weakSelf setNodeIdentifier:nid visible:!visible];
        }];
        act.state = visible ? UIMenuElementStateOn : UIMenuElementStateOff;
        [nodeActions addObject:act];
    }
    self.nodesButton.menu = [UIMenu menuWithTitle:@"" children:nodeActions];
    self.nodesButton.enabled = nodeActions.count > 0;

    [self.projectionButton setTitle:self.orthographic ? [self localized:@"正交" english:@"Ortho"] : [self localized:@"透视" english:@"Persp"]
                           forState:UIControlStateNormal];

    NSArray<UIAction *> *sectionActions = @[
        [UIAction actionWithTitle:[self localized:@"关闭剖切" english:@"Off"] image:nil identifier:nil handler:^(UIAction *a) {
            [weakSelf setSectionPlaneEnabled:NO axis:0 normalizedOffset:0.5];
        }],
        [UIAction actionWithTitle:[self localized:@"X 轴剖切" english:@"X Axis"] image:nil identifier:nil handler:^(UIAction *a) {
            [weakSelf setSectionPlaneEnabled:YES axis:0 normalizedOffset:0.5];
        }],
        [UIAction actionWithTitle:[self localized:@"Y 轴剖切" english:@"Y Axis"] image:nil identifier:nil handler:^(UIAction *a) {
            [weakSelf setSectionPlaneEnabled:YES axis:1 normalizedOffset:0.5];
        }],
        [UIAction actionWithTitle:[self localized:@"Z 轴剖切" english:@"Z Axis"] image:nil identifier:nil handler:^(UIAction *a) {
            [weakSelf setSectionPlaneEnabled:YES axis:2 normalizedOffset:0.5];
        }],
    ];
    sectionActions[0].state = !self.sectionActive ? UIMenuElementStateOn : UIMenuElementStateOff;
    for (NSInteger axis = 0; axis < 3; axis++) {
        sectionActions[axis + 1].state = (self.sectionActive && self.sectionAxis == axis) ? UIMenuElementStateOn : UIMenuElementStateOff;
    }
    self.sectionButton.menu = [UIMenu menuWithTitle:@"" children:sectionActions];
    self.sectionButton.enabled = self.metalView.hasUploadedScene;
}

- (void)toggleProjection {
    [self setOrthographicProjection:!self.orthographic];
}

- (void)resetModelView {
    [self.metalView resetViewWithPreset:MODEL3D_VIEW_ISO];
}

- (void)selectStandardView:(NL3DStandardView)standardView {
    [self.metalView resetViewWithPreset:(Model3dStandardView)standardView];
}

- (void)setOrthographicProjection:(BOOL)orthographic {
    self.orthographic = orthographic;
    [self.metalView setOrthographic:orthographic];
    [self updateToolbar];
}

- (void)zoomByFactor:(double)factor {
    [self.metalView zoomByFactor:factor];
}

- (void)setNodeIdentifier:(NSNumber *)identifier visible:(BOOL)visible {
    if (!identifier || !self.document) return;
    if ([self.document setNodeIdentifier:identifier.unsignedIntValue visible:visible]) {
        self.modelNodes = self.document.nodes;
        [self updateToolbar];
        [self.metalView requestDrawing];
    }
}

- (void)setSectionPlaneEnabled:(BOOL)enabled axis:(NSInteger)axis normalizedOffset:(double)offset {
    self.sectionActive = enabled;
    self.sectionAxis = MAX(0, MIN(2, axis));
    [self.metalView setSectionPlaneEnabled:enabled axis:self.sectionAxis normalizedOffset:offset];
    [self updateToolbar];
}

- (void)setAnimationPlaying:(BOOL)playing {
    if (!self.hasAnimations) return;
    _animationPlaying = playing;
    [self.metalView setAnimationPlaying:playing];
}

- (void)selectAnimationAtIndex:(NSInteger)index {
    if (!self.hasAnimations) return;
    NSInteger clamped = MAX(0, MIN((NSInteger)self.modelAnimations.count - 1, index));
    _activeAnimationIndex = clamped;
    [self.metalView selectAnimationAtIndex:clamped];
}

- (void)appWillResignActive {
    [self.metalView pauseAnimationLoop];
}

- (void)appDidBecomeActive {
    [self.metalView resumeAnimationLoop];
}

- (void)takeSnapshotWithCompletion:(void (^)(UIImage * _Nullable, NSError * _Nullable))completion {
    if (!self.metalView) {
        completion(nil, [NSError errorWithDomain:@"NL3DViewer" code:4 userInfo:@{NSLocalizedDescriptionKey: @"Metal view unavailable"}]);
        return;
    }
    [self.metalView takeSnapshot:completion];
}

- (void)showModelInformation {
    NSMutableArray<NSString *> *lines = [NSMutableArray new];
    [lines addObject:[self localized:@"三维模型在设备本地离线解析与渲染。" english:@"3D model is parsed and rendered locally on device."]];
    if (self.renderStatistics) {
        id fmt = self.renderStatistics[@"format"];
        id tris = self.renderStatistics[@"triangleCount"];
        id nodes = self.renderStatistics[@"nodeCount"];
        if (fmt) [lines addObject:[NSString stringWithFormat:@"%@%@", [self localized:@"格式：" english:@"Format: "], fmt]];
        if (tris) [lines addObject:[NSString stringWithFormat:@"%@%@", [self localized:@"三角面：" english:@"Triangles: "], tris]];
        if (nodes) [lines addObject:[NSString stringWithFormat:@"%@%@", [self localized:@"构件数：" english:@"Parts: "], nodes]];
        NSArray *warnings = self.renderStatistics[@"warnings"];
        for (NSString *w in warnings ?: @[]) [lines addObject:w];
    }
    if (self.lastError) [lines addObject:self.lastError.localizedDescription];
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:[self effectiveFileName]
                                                                   message:[lines componentsJoinedByString:@"\n"]
                                                            preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:[self localized:@"关闭" english:@"Close"] style:UIAlertActionStyleCancel handler:nil]];
    [self presentViewController:alert animated:YES completion:nil];
}

- (void)didReceiveMemoryWarning {
    [super didReceiveMemoryWarning];
    if (!self.metalView.hasUploadedScene) {
        [self.document cancelOpening];
        [self showError:[NSError errorWithDomain:@"NL3DViewer"
                                            code:3
                                        userInfo:@{NSLocalizedDescriptionKey: [self localized:@"设备内存不足，已取消加载。" english:@"Loading cancelled due to low device memory."]}]];
    }
}

- (void)viewWillAppear:(BOOL)animated {
    [super viewWillAppear:animated];
    self.closing = NO;
    [self suppressReturnGestures];
    if (self.navigationController.viewControllers.firstObject == self && self.navigationController.presentingViewController) {
        self.navigationItem.leftBarButtonItem = [[UIBarButtonItem alloc] initWithTitle:[self localized:@"返回" english:@"Back"]
                                                                                 style:UIBarButtonItemStylePlain
                                                                                target:self
                                                                                action:@selector(closePreview)];
    }
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    [self suppressReturnGestures];
    [self.metalView resumeAnimationLoop];
    [self.metalView requestDrawing];
}

- (void)viewWillDisappear:(BOOL)animated {
    [super viewWillDisappear:animated];
    [self.metalView pauseAnimationLoop];
    self.closing = self.isMovingFromParentViewController
        || self.isBeingDismissed
        || self.parentViewController.isMovingFromParentViewController
        || self.parentViewController.isBeingDismissed
        || self.navigationController.isBeingDismissed;
    [self restoreReturnGestures];
}

- (void)viewDidDisappear:(BOOL)animated {
    [super viewDidDisappear:animated];
    if (self.closing) {
        [self cleanupDocument];
    }
}

- (void)closePreview {
    [self dismissViewControllerAnimated:YES completion:nil];
}

- (void)suppressReturnGestures {
    if (!self.returnStateSaved) {
        self.previewNavigationController = self.navigationController;
        self.edgePopGesture = self.navigationController.interactivePopGestureRecognizer;
        if (@available(iOS 26.0, *)) {
            self.contentPopGesture = self.navigationController.interactiveContentPopGestureRecognizer;
        }
        self.edgePopWasEnabled = self.edgePopGesture.enabled;
        self.contentPopWasEnabled = self.contentPopGesture.enabled;
        self.navigationWasModalInPresentation = self.navigationController.modalInPresentation;
        self.viewerWasModalInPresentation = self.modalInPresentation;
        self.returnStateSaved = YES;
    }
    self.edgePopGesture.enabled = NO;
    self.contentPopGesture.enabled = NO;
    self.previewNavigationController.modalInPresentation = YES;
    self.modalInPresentation = YES;
}

- (void)restoreReturnGestures {
    if (!self.returnStateSaved) return;
    self.edgePopGesture.enabled = self.edgePopWasEnabled;
    self.contentPopGesture.enabled = self.contentPopWasEnabled;
    self.previewNavigationController.modalInPresentation = self.navigationWasModalInPresentation;
    self.modalInPresentation = self.viewerWasModalInPresentation;
    self.returnStateSaved = NO;
}

- (void)cleanupDocument {
    if (self.cleanedUp) return;
    self.cleanedUp = YES;
    [self.timeout invalidate];
    self.timeout = nil;
    [self.metalView detachDocument];
    [self.metalView releaseScene];
    self.grantHandler = nil;
    NSURL *disposable = self.deleteFileOnClose ? self.fileURL : nil;
    [self.document closeDeletingURL:disposable];
    self.document = nil;
}

- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [self.timeout invalidate];
    [self restoreReturnGestures];
    if (!self.cleanedUp) {
        NSURL *disposable = self.deleteFileOnClose ? self.fileURL : nil;
        [self.document closeDeletingURL:disposable];
    }
}

@end
