// Drive the sender's Foundation and socket code from a plain executable. No app or notification
// center is started, so running the test never asks the user for permission.
#import <unistd.h>
#import "../../native/notifications/transport.h"

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc < 2) return 1;
    NSString *mode = @(argv[1]);
    if ([mode isEqual:@"paths"]) {
      NSURL *root = [NSURL fileURLWithPath:@"/Example/Applications"];
      NSURL *home = [NSURL fileURLWithPath:@"/Example/User/Applications"];
      NSArray *dirs = @[root, home];
      NSString *name = @"Example.app";
      NSString *child = @"Contents/Helpers/Example Notifications.app";
      for (NSURL *dir in dirs) {
        NSURL *parent = [dir URLByAppendingPathComponent:name];
        NSURL *sender = [parent URLByAppendingPathComponent:child];
        if (![installedParent(sender, dirs, name).path isEqual:parent.path]) return 2;
      }
      for (NSString *wrong in @[@"Other.app/Contents/Helpers/Example Notifications.app",
          @"Example.app/Contents/Frameworks/Example Notifications.app",
          @"Example.app/Contents/Helpers/Other.app", @".Example.update/next-x/Contents/Helpers/Example Notifications.app"]) {
        if (installedParent([root URLByAppendingPathComponent:wrong], dirs, name)) return 3;
      }
      NSString *token = @"aad3053b-b60f-4fd1-8144-7e9b030bb37b";
      NSString *base = @"test.sender://request/";
      for (NSString *invalid in @[@"test.sender://authorize", @"other://request/aad3053b-b60f-4fd1-8144-7e9b030bb37b",
          [base stringByAppendingString:@"abc"], [base stringByAppendingFormat:@"%@?op=post", token]]) {
        if (requestToken([NSURL URLWithString:invalid], @"test.sender")) return 4;
      }
      if (![requestToken([NSURL URLWithString:[base stringByAppendingString:token]], @"test.sender") isEqual:token]) return 5;
      return 0;
    }
    if (argc != 4) return 6;
    NSString *token = @(argv[2]);
    int fd = connectParent(token, [NSURL fileURLWithPath:@(argv[3])]);
    if ([mode isEqual:@"reject"]) {
      if (fd >= 0) close(fd);
      return fd < 0 ? 0 : 7;
    }
    if (fd < 0) return 8;
    NSDictionary *request = readRequest(fd, token);
    if (!request) { close(fd); return 9; }
    NSData *received = [NSJSONSerialization dataWithJSONObject:request options:0 error:NULL];
    fwrite(received.bytes, 1, received.length, stdout);
    BOOL ok = writeData(fd, [@"{\"permission\":\"authorized\"}\n" dataUsingEncoding:NSUTF8StringEncoding]);
    close(fd);
    return ok ? 0 : 10;
  }
}
