// Exercise the sender's asynchronous post path without launching an application.
#define main notificationSenderMain
#import "../../native/notifications/main.m"
#undef main

@interface AuthorizedSettings : NSObject
@end
@implementation AuthorizedSettings
- (UNAuthorizationStatus)authorizationStatus { return UNAuthorizationStatusAuthorized; }
@end

@interface DelayedCenter : NSObject
@property (copy) void (^lookup)(UNNotificationSettings *);
@property NSUInteger posts;
@end
@implementation DelayedCenter
- (void)getNotificationSettingsWithCompletionHandler:(void (^)(UNNotificationSettings *))callback {
  self.lookup = callback;
}
- (void)addNotificationRequest:(UNNotificationRequest *)request withCompletionHandler:(void (^)(NSError *))callback {
  self.posts++;
  callback(nil);
}
@end

@interface TestSender : Sender
@end
@implementation TestSender
- (void)finished {
  DelayedCenter *center = (id)self.center;
  printf("%lu\n", (unsigned long)center.posts);
  exit(0);
}
@end

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc != 2 || (strcmp(argv[1], "connected") && strcmp(argv[1], "departed"))) return 2;
    int peers[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, peers) != 0) return 2;
    int noSigPipe = 1;
    if (setsockopt(peers[0], SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, sizeof(noSigPipe)) != 0) return 2;
    DelayedCenter *center = [DelayedCenter new];
    TestSender *sender = [TestSender new];
    sender.center = (id)center;
    [sender perform:@{@"op": @"post", @"id": @"00000000-0000-4000-8000-000000000001",
                      @"title": @"Example", @"body": @"Ready"} fd:peers[0]];
    if (!center.lookup || center.posts != 0) return 2;
    if (strcmp(argv[1], "departed") == 0 && close(peers[1]) != 0) return 2;
    center.lookup((id)[AuthorizedSettings new]);
    center.lookup = nil;
    dispatch_main();
  }
}
