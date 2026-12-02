#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>
#import <sys/socket.h>
#import <unistd.h>
#import "transport.h"

static NSString *permissionName(UNAuthorizationStatus status) {
  switch (status) {
    case UNAuthorizationStatusNotDetermined: return @"notDetermined";
    case UNAuthorizationStatusDenied: return @"denied";
    case UNAuthorizationStatusAuthorized: case UNAuthorizationStatusProvisional: return @"authorized";
    default: return @"unavailable";
  }
}

@interface Sender : NSObject <NSApplicationDelegate, UNUserNotificationCenterDelegate>
@property (strong) NSBundle *parent;
@property (strong) UNUserNotificationCenter *center;
@property (strong) NSMutableSet<NSString *> *handledClicks;
@property NSUInteger pending;
@property NSUInteger generation;
@end

@implementation Sender

- (void)exitAfter:(NSTimeInterval)delay {
  NSUInteger ticket = ++self.generation;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    if (ticket == self.generation) [NSApp terminate:nil];
  });
}

- (void)started {
  self.pending++;
  // An authorization sheet can outlive its parent. A stuck OS operation must not leave a sender
  // running across every future update.
  [self exitAfter:100];
}

- (void)finished {
  self.pending--;
  [self exitAfter:self.pending ? 100 : 1];
}

- (void)reply:(int)fd permission:(NSString *)permission error:(NSString *)error {
  NSDictionary *result = error ? @{@"error": error} : @{@"permission": permission};
  NSMutableData *data = [[NSJSONSerialization dataWithJSONObject:result options:0 error:NULL] mutableCopy];
  [data appendBytes:"\n" length:1];
  writeData(fd, data);
  close(fd);
  [self finished];
}

- (void)applicationWillFinishLaunching:(NSNotification *)note {
  NSBundle *sender = NSBundle.mainBundle;
  NSURL *userApps = [NSFileManager.defaultManager.homeDirectoryForCurrentUser URLByAppendingPathComponent:@"Applications"];
  NSURL *url = installedParent(sender.bundleURL, @[[NSURL fileURLWithPath:@"/Applications"], userApps],
    [sender objectForInfoDictionaryKey:@"ParentBundleName"]);
  NSBundle *parent = url ? [NSBundle bundleWithURL:url] : nil;
  if ([parent.bundleIdentifier isEqual:[sender objectForInfoDictionaryKey:@"ParentIdentifier"]]) {
    self.parent = parent;
    self.handledClicks = [NSMutableSet set];
    self.center = UNUserNotificationCenter.currentNotificationCenter;
    self.center.delegate = self;
  }
  // A launch from Notification Center can finish before its activation reaches the delegate.
  [self exitAfter:4];
}

- (void)applicationDidFinishLaunching:(NSNotification *)note {
  id response = note.userInfo[NSApplicationLaunchUserNotificationKey];
  if ([response respondsToSelector:@selector(actionIdentifier)] && [response respondsToSelector:@selector(notification)]) {
    [self clicked:response];
  }
}

- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
  if (!self.parent) return;
  for (NSURL *url in urls) {
    NSString *token = requestToken(url, NSBundle.mainBundle.bundleIdentifier);
    if (!token || self.pending >= 4) continue;
    [self started];
    NSURL *executable = self.parent.executableURL;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      int fd = connectParent(token, executable);
      NSDictionary *request = fd >= 0 ? readRequest(fd, token) : nil;
      dispatch_async(dispatch_get_main_queue(), ^{
        if (fd < 0) { [self finished]; return; }
        [self perform:request fd:fd];
      });
    });
  }
}

- (void)perform:(NSDictionary *)r fd:(int)fd {
  NSString *op = r[@"op"];
  if (![@[@"status", @"authorize", @"remove", @"post"] containsObject:op ?: NSNull.null]) {
    [self reply:fd permission:nil error:@"Unrecognized notification request."];
    return;
  }
  if ([op isEqual:@"post"] && !(isUUID(r[@"id"]) && [r[@"title"] isKindOfClass:NSString.class] &&
                               [r[@"body"] isKindOfClass:NSString.class])) {
    [self reply:fd permission:nil error:@"Invalid notification content."];
    return;
  }
  if ([op isEqual:@"remove"]) {
    NSArray *ids = r[@"ids"];
    BOOL valid = [ids isKindOfClass:NSArray.class] && ids.count <= 128;
    if (valid) for (id value in ids) { if (!isUUID(value)) { valid = NO; break; } }
    if (!valid) { [self reply:fd permission:nil error:@"Invalid notification identifiers."]; return; }
    [self.center removePendingNotificationRequestsWithIdentifiers:ids];
    [self.center removeDeliveredNotificationsWithIdentifiers:ids];
  }
  void (^check)(NSError *) = ^(NSError *authorizationError) {
    [self.center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
      dispatch_async(dispatch_get_main_queue(), ^{
        NSString *status = permissionName(settings.authorizationStatus);
        if (authorizationError && ![status isEqual:@"denied"]) {
          [self reply:fd permission:nil error:authorizationError.localizedDescription];
        } else if ([op isEqual:@"post"] && [status isEqual:@"authorized"]) {
          char byte;
          if (recv(fd, &byte, 1, MSG_DONTWAIT | MSG_PEEK) == -1 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            [self post:r fd:fd];
          } else {
            [self reply:fd permission:nil error:@"The notification request was canceled."];
          }
        } else {
          [self reply:fd permission:status error:nil];
        }
      });
    }];
  };
  if ([op isEqual:@"authorize"]) {
    [self.center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
      completionHandler:^(BOOL granted, NSError *err) { check(err); }];
  } else check(nil);
}

- (void)post:(NSDictionary *)r fd:(int)fd {
  UNMutableNotificationContent *content = [UNMutableNotificationContent new];
  content.title = r[@"title"];
  content.body = r[@"body"];
  content.sound = UNNotificationSound.defaultSound;
  UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:r[@"id"] content:content trigger:nil];
  __weak Sender *owner = self;
  [self.center addNotificationRequest:request withCompletionHandler:^(NSError *err) {
    dispatch_async(dispatch_get_main_queue(), ^{ [owner reply:fd permission:@"authorized" error:err.localizedDescription]; });
  }];
}

- (void)clicked:(UNNotificationResponse *)response {
  NSString *identifier = response.notification.request.identifier;
  if (!self.parent || ![response.actionIdentifier isEqual:UNNotificationDefaultActionIdentifier] ||
      !isUUID(identifier) || [self.handledClicks containsObject:identifier]) return;
  [self.handledClicks addObject:identifier];
  NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"%@.notification://reveal/%@",
    self.parent.bundleIdentifier.lowercaseString, identifier]];
  [self started];
  NSWorkspaceOpenConfiguration *config = NSWorkspaceOpenConfiguration.configuration;
  // Focusing a window marks its panes read. The parent claims this click before it focuses the destination.
  config.activates = NO;
  config.createsNewApplicationInstance = NO;
  [NSWorkspace.sharedWorkspace openURLs:@[url] withApplicationAtURL:self.parent.bundleURL configuration:config
    completionHandler:^(NSRunningApplication *app, NSError *err) {
      dispatch_async(dispatch_get_main_queue(), ^{ [self finished]; });
    }];
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)note
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))done {
  done(UNNotificationPresentationOptionList | UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))done {
  dispatch_async(dispatch_get_main_queue(), ^{ [self clicked:response]; done(); });
}
@end

int main(void) {
  @autoreleasepool {
    NSApplication *app = NSApplication.sharedApplication;
    __attribute__((objc_precise_lifetime)) Sender *delegate = [Sender new];
    app.delegate = delegate;
    [app run];
  }
  return 0;
}
