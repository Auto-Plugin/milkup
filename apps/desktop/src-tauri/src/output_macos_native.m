// AppKit and WebKit run on the helper's main thread. Only the Rust host may
// publish to a user-selected path. PDF rendering writes inside the private cwd.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <WebKit/WebKit.h>
#include <copyfile.h>
#include <errno.h>
#include <math.h>
#include <stdbool.h>
#include <sys/stat.h>
#include <unistd.h>

extern bool milkup_output_authorize_printer(void);

int milkup_output_copy_security(int source, int stage) {
    return fcopyfile(source, stage, NULL, COPYFILE_SECURITY);
}

int milkup_output_name_equal(const uint8_t *a, size_t alen, const uint8_t *b, size_t blen) {
    @autoreleasepool {
        NSString *left = [[NSString alloc] initWithBytes:a length:alen encoding:NSUTF8StringEncoding];
        NSString *right = [[NSString alloc] initWithBytes:b length:blen encoding:NSUTF8StringEncoding];
        if (!left || !right) return -1;
        // Conservative on case-sensitive volumes too. Nonliteral comparison
        // includes canonically equivalent Unicode spellings of an absent name.
        return [left compare:right options:NSCaseInsensitiveSearch] == NSOrderedSame;
    }
}

static NSString *const documentURL = @"milkup-output://job/document";
static NSString *const policy =
    @"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; "
     "font-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; "
     "worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

@interface MilkupOutputDocument : NSObject <WKURLSchemeHandler, WKNavigationDelegate>
@property(copy) NSData *html;
@property BOOL navigated;
@property BOOL served;
@property BOOL loaded;
@property BOOL failed;
@end

@implementation MilkupOutputDocument

- (void)webView:(WKWebView *)view startURLSchemeTask:(id<WKURLSchemeTask>)task {
    NSURLRequest *request = task.request;
    if (self.served || ![request.URL.absoluteString isEqualToString:documentURL] ||
        ![request.HTTPMethod isEqualToString:@"GET"]) {
        [task didFailWithError:[NSError errorWithDomain:NSURLErrorDomain
                                                  code:NSURLErrorUnsupportedURL userInfo:nil]];
        return;
    }
    self.served = YES;
    NSDictionary *headers = @{
        @"Content-Type": @"text/html; charset=utf-8",
        @"Content-Security-Policy": policy,
        @"X-DNS-Prefetch-Control": @"off",
        @"Cache-Control": @"no-store",
        @"Referrer-Policy": @"no-referrer",
    };
    NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:request.URL
        statusCode:200 HTTPVersion:@"HTTP/1.1" headerFields:headers];
    [task didReceiveResponse:response];
    [task didReceiveData:self.html];
    [task didFinish];
}

- (void)webView:(WKWebView *)view stopURLSchemeTask:(id<WKURLSchemeTask>)task {
    // startURLSchemeTask delivers the single in-memory response synchronously.
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    BOOL allow = !self.navigated && action.targetFrame.isMainFrame &&
        [action.request.URL.absoluteString isEqualToString:documentURL] &&
        [action.request.HTTPMethod isEqualToString:@"GET"];
    if (allow) self.navigated = YES;
    decide(allow ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response
    decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    BOOL allow = response.isForMainFrame && response.canShowMIMEType &&
        [response.response.URL.absoluteString isEqualToString:documentURL] &&
        [response.response.MIMEType isEqualToString:@"text/html"];
    decide(allow ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

- (void)webView:(WKWebView *)view didReceiveAuthenticationChallenge:(NSURLAuthenticationChallenge *)challenge
    completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))complete {
    complete(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    self.loaded = self.served && [view.URL.absoluteString isEqualToString:documentURL];
    self.failed = !self.loaded;
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation
    withError:(NSError *)error {
    self.failed = YES;
}

- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    self.failed = YES;
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    self.failed = YES;
}
@end

static void pumpRunLoop(void) {
    @autoreleasepool {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode
                              beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    }
}

static WKContentRuleList *requestRules(NSURL *directory) {
    // Install before creating the view. Permit one synthetic main document
    // and embedded raster images. Every other resource URL stays blocked.
    NSString *rules =
        @"[{\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}},"
         "{\"trigger\":{\"url-filter\":\"^milkup-output://job/document$\",\"resource-type\":[\"document\"]},"
         "\"action\":{\"type\":\"ignore-previous-rules\"}},"
         "{\"trigger\":{\"url-filter\":\"^data:image/png;base64,\",\"resource-type\":[\"image\"]},"
         "\"action\":{\"type\":\"ignore-previous-rules\"}},"
         "{\"trigger\":{\"url-filter\":\"^data:image/jpeg;base64,\",\"resource-type\":[\"image\"]},"
         "\"action\":{\"type\":\"ignore-previous-rules\"}},"
         "{\"trigger\":{\"url-filter\":\"^data:image/webp;base64,\",\"resource-type\":[\"image\"]},"
         "\"action\":{\"type\":\"ignore-previous-rules\"}}]";
    WKContentRuleListStore *store = [WKContentRuleListStore storeWithURL:directory];
    __block WKContentRuleList *compiled = nil;
    __block BOOL finished = NO;
    [store compileContentRuleListForIdentifier:@"milkup-static-output" encodedContentRuleList:rules
        completionHandler:^(WKContentRuleList *list, NSError *failure) {
            compiled = failure ? nil : list;
            finished = YES;
        }];
    while (!finished) pumpRunLoop();
    return compiled;
}

static NSSize paperSize(bool letter, bool landscape) {
    NSSize size = letter ? NSMakeSize(612, 792) : NSMakeSize(210 * 72 / 25.4, 297 * 72 / 25.4);
    return landscape ? NSMakeSize(size.height, size.width) : size;
}

static NSPrintInfo *printInfo(bool letter, bool landscape) {
    NSPrintInfo *info = [[NSPrintInfo alloc] initWithDictionary:@{
        NSPrintAllPages: @YES, NSPrintCopies: @1, NSPrintHeaderAndFooter: @NO,
    }];
    info.orientation = NSPaperOrientationPortrait;
    info.paperSize = paperSize(letter, false);
    info.orientation = landscape ? NSPaperOrientationLandscape : NSPaperOrientationPortrait;
    info.scalingFactor = 1;
    info.leftMargin = info.rightMargin = info.topMargin = info.bottomMargin = 0;
    info.horizontalPagination = NSPrintingPaginationModeFit;
    info.verticalPagination = NSPrintingPaginationModeAutomatic;
    return info;
}

static BOOL sameSize(CGSize actual, NSSize requested) {
    return fabs(actual.width - requested.width) <= 1 && fabs(actual.height - requested.height) <= 1;
}

static uint8_t checkPages(NSURL *file, NSSize requested) {
    struct stat st;
    if (lstat(file.fileSystemRepresentation, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0)
        return 'E';
    if (st.st_size > 64 * 1024 * 1024) return 'B';
    CGPDFDocumentRef pdf = CGPDFDocumentCreateWithURL((__bridge CFURLRef)file);
    if (!pdf) return 'G';
    size_t count = CGPDFDocumentGetNumberOfPages(pdf);
    BOOL valid = count > 0 && !CGPDFDocumentIsEncrypted(pdf);
    for (size_t n = 1; valid && n <= count; ++n) {
        CGPDFPageRef page = CGPDFDocumentGetPage(pdf, n);
        if (!page) { valid = NO; break; }
        CGSize size = CGPDFPageGetBoxRect(page, kCGPDFMediaBox).size;
        if (CGPDFPageGetRotationAngle(page) % 180 != 0) size = CGSizeMake(size.height, size.width);
        valid = sameSize(size, requested);
    }
    CGPDFDocumentRelease(pdf);
    return valid ? 'D' : 'G';
}

static uint8_t render(NSString *html, NSURL *directory, NSURL *file, bool letter, bool landscape)
    API_AVAILABLE(macos(11.0)) {
    struct stat existing;
    if (lstat(file.fileSystemRepresentation, &existing) == 0 || errno != ENOENT) return 'E';
    WKContentRuleList *rules = requestRules(directory);
    if (!rules) return 'E';
    MilkupOutputDocument *document = [MilkupOutputDocument new];
    NSString *guarded = [NSString stringWithFormat:
        @"<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"%@\">"
         "<meta http-equiv=\"x-dns-prefetch-control\" content=\"off\">%@"
         "<style>@page{size:%@ %@!important}</style>", policy, html,
         letter ? @"letter" : @"A4", landscape ? @"landscape" : @"portrait"];
    document.html = [guarded dataUsingEncoding:NSUTF8StringEncoding];

    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    config.defaultWebpagePreferences.allowsContentJavaScript = NO;
    config.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    config.allowsAirPlayForMediaPlayback = NO;
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeAll;
    [config.userContentController addContentRuleList:rules];
    [config setURLSchemeHandler:document forURLScheme:@"milkup-output"];
    NSSize size = paperSize(letter, landscape);
    NSRect frame = NSMakeRect(0, 0, size.width, size.height);
    WKWebView *view = [[WKWebView alloc] initWithFrame:frame configuration:config];
    view.navigationDelegate = document;
    view.mediaType = @"print";
    NSWindow *window = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless
                                                    backing:NSBackingStoreBuffered defer:NO];
    window.releasedWhenClosed = NO;
    window.contentView = view;
    NSURLRequest *request = [NSURLRequest requestWithURL:[NSURL URLWithString:documentURL]];
    if (![view loadRequest:request]) return 'E';
    while (!document.loaded && !document.failed) pumpRunLoop();
    if (document.failed) return 'E';

    NSPrintInfo *info = printInfo(letter, landscape);
    info.jobDisposition = NSPrintSaveJob;
    info.dictionary[NSPrintJobSavingURL] = file;
    NSPrintOperation *operation = [view printOperationWithPrintInfo:info];
    operation.showsPrintPanel = NO;
    operation.showsProgressPanel = NO;
    operation.canSpawnSeparateThread = NO;
    BOOL printed = [operation runOperation];
    [window close];
    return printed && !document.failed ? checkPages(file, size) : 'E';
}

static uint8_t selectFile(NSString *title, NSString *extension, char *path, size_t capacity) {
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.allowedFileTypes = @[extension];
    panel.allowsOtherFileTypes = NO;
    panel.nameFieldStringValue = title;
    if ([panel runModal] != NSModalResponseOK) return 'C';
    NSURL *url = panel.URL;
    if (!url.isFileURL || (url.host.length && ![url.host isEqualToString:@"localhost"]) ||
        ![url getFileSystemRepresentation:path maxLength:capacity]) return 'E';
    return 'P';
}

static uint8_t confirmOverwrite(NSString *path) {
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Replace the existing output?";
    alert.informativeText = path;
    [alert addButtonWithTitle:@"Cancel"];
    [alert addButtonWithTitle:@"Replace"];
    return [alert runModal] == NSAlertSecondButtonReturn ? 'Y' : 'C';
}

static uint8_t printPDF(NSURL *file, bool letter, bool landscape) {
    NSSize size = paperSize(letter, landscape);
    uint8_t checked = checkPages(file, size);
    if (checked != 'D') return checked;

    NSPrintInfo *info = printInfo(letter, landscape);
    info.jobDisposition = NSPrintSpoolJob;
    NSPrintPanel *panel = [NSPrintPanel printPanel];
    panel.options = NSPrintPanelShowsCopies;
    if ([panel runModalWithPrintInfo:info] != NSModalResponseOK) return 'C';

    // The panel only collects settings. It never owns a print operation or
    // document. In particular its PDF services cannot publish the user's file.
    PMPrintSession session = info.PMPrintSession;
    PMPrintSettings settings = info.PMPrintSettings;
    PMDestinationType destination;
    if (PMSessionGetDestinationType(session, settings, &destination) != noErr) return 'E';
    if (destination != kPMDestinationPrinter || ![info.jobDisposition isEqualToString:NSPrintSpoolJob])
        return 'W';
    if (!sameSize(info.paperSize, size)) return 'U';

    PMPrinter printer = NULL;
    CFURLRef device = NULL;
    if (PMSessionGetCurrentPrinter(session, &printer) != noErr || !printer ||
        PMPrinterCopyDeviceURI(printer, &device) != noErr || !device) return 'E';
    NSURL *url = CFBridgingRelease(device);
    NSArray *transports = @[@"ipp", @"ipps", @"dnssd", @"mdns", @"socket", @"lpd", @"usb", @"smb"];
    if (!url.scheme || ![transports containsObject:url.scheme.lowercaseString]) return 'U';
    if (!milkup_output_authorize_printer()) return 'C';
    OSStatus status = PMPrinterPrintWithFile(printer, settings, info.PMPageFormat, CFSTR("application/pdf"),
                                             (__bridge CFURLRef)file);
    return status == noErr ? 'T' : 'E';
}

uint8_t milkup_output_native(uint8_t mode, const uint8_t *input, size_t length, bool letter,
                             bool landscape, char *selected, size_t capacity) {
    @autoreleasepool {
        @try {
            NSApplication *app = [NSApplication sharedApplication];
            [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
            [app finishLaunching];
            if (mode != 'R') [app activateIgnoringOtherApps:YES];
            NSString *text = [[NSString alloc] initWithBytes:input length:length encoding:NSUTF8StringEncoding];
            if (!text) return 'E';
            NSURL *directory = [NSURL fileURLWithPath:NSFileManager.defaultManager.currentDirectoryPath
                                          isDirectory:YES];
            NSURL *file = [directory URLByAppendingPathComponent:@"document.pdf" isDirectory:NO];
            switch (mode) {
                case 'H': return selectFile(text, @"html", selected, capacity);
                case 'F': return selectFile(text, @"pdf", selected, capacity);
                case 'O': return confirmOverwrite(text);
                case 'T': return printPDF(file, letter, landscape);
                case 'R':
                    if (@available(macOS 11.0, *)) return render(text, directory, file, letter, landscape);
                    return 'U';
                default: return 'E';
            }
        } @catch (NSException *exception) {
            return 'E';
        }
    }
}
