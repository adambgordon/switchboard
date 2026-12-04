#import "transport.h"
#import <CommonCrypto/CommonDigest.h>
#import <libproc.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>

BOOL isUUID(id value) {
  if (![value isKindOfClass:NSString.class] || [value length] != 36) return NO;
  NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:value];
  return uuid && [uuid.UUIDString caseInsensitiveCompare:value] == NSOrderedSame;
}

NSString *requestToken(NSURL *url, NSString *senderId) {
  NSString *prefix = [senderId.lowercaseString stringByAppendingString:@"://request/"];
  if (![url.absoluteString hasPrefix:prefix]) return nil;
  NSString *token = [url.absoluteString substringFromIndex:prefix.length];
  return isUUID(token) ? token : nil;
}

NSURL *installedParent(NSURL *sender, NSArray<NSURL *> *directories, NSString *bundleName) {
  if (!bundleName.length || ![bundleName.lastPathComponent isEqualToString:bundleName]) return nil;
  NSString *senderName = [[bundleName stringByDeletingPathExtension] stringByAppendingString:@" Notifications.app"];
  NSString *actual = sender.URLByStandardizingPath.URLByResolvingSymlinksInPath.path;
  for (NSURL *dir in directories) {
    NSURL *parent = [dir.URLByResolvingSymlinksInPath URLByAppendingPathComponent:bundleName isDirectory:YES];
    NSString *expected = [NSString pathWithComponents:@[parent.path, @"Contents", @"Helpers", senderName]];
    if ([actual isEqualToString:expected]) return parent;
  }
  return nil;
}

static NSString *socketLeaf(NSString *token) {
  unsigned char bytes[CC_SHA256_DIGEST_LENGTH];
  NSData *data = [token dataUsingEncoding:NSUTF8StringEncoding];
  CC_SHA256(data.bytes, (CC_LONG)data.length, bytes);
  NSMutableString *name = [NSMutableString stringWithString:@"sb-notify-"];
  for (int i = 0; i < 16; ++i) [name appendFormat:@"%02x", bytes[i]];
  return name;
}

// The URL is public. Accept commands only over a connection to the installed parent executable,
// checked from the kernel's audit token so a reused process ID cannot identify the wrong process.
int connectParent(NSString *token, NSURL *parentExecutable) {
  char directory[PATH_MAX];
  size_t size = confstr(_CS_DARWIN_USER_TEMP_DIR, directory, sizeof(directory));
  if (!size || size > sizeof(directory)) return -1;
  NSString *path = [[NSString stringWithUTF8String:directory] stringByAppendingPathComponent:socketLeaf(token)];
  struct sockaddr_un addr = {.sun_family = AF_UNIX};
  if (strlcpy(addr.sun_path, path.fileSystemRepresentation, sizeof(addr.sun_path)) >= sizeof(addr.sun_path)) return -1;
  addr.sun_len = SUN_LEN(&addr);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  struct timeval timeout = {.tv_sec = 2};
  int noSigPipe = 1;
  audit_token_t peer;
  socklen_t n = sizeof(peer);
  char executable[PROC_PIDPATHINFO_MAXSIZE];
  if (setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, sizeof(noSigPipe)) == 0 &&
      setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) == 0 &&
      setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) == 0 &&
      connect(fd, (struct sockaddr *)&addr, addr.sun_len) == 0 &&
      getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &peer, &n) == 0 && n == sizeof(peer) &&
      proc_pidpath_audittoken(&peer, executable, sizeof(executable)) > 0) {
    NSString *peerPath = [[NSFileManager.defaultManager stringWithFileSystemRepresentation:executable
      length:strlen(executable)] stringByResolvingSymlinksInPath];
    if ([peerPath isEqualToString:parentExecutable.URLByResolvingSymlinksInPath.path]) return fd;
  }
  close(fd);
  return -1;
}

BOOL writeData(int fd, NSData *data) {
  const unsigned char *bytes = data.bytes;
  size_t remaining = data.length;
  while (remaining) {
    ssize_t sent = send(fd, bytes, remaining, 0);
    if (sent < 0 && errno == EINTR) continue;
    if (sent <= 0) return NO;
    remaining -= sent;
    bytes += sent;
  }
  return YES;
}

NSDictionary *readRequest(int fd, NSString *token) {
  if (!writeData(fd, [[token stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding])) return nil;
  uint8_t buffer[4096];
  NSMutableData *data = [NSMutableData data];
  while (data.length < 32768) {
    ssize_t length = recv(fd, buffer, sizeof(buffer), 0);
    if (length < 0 && errno == EINTR) continue;
    if (length <= 0 || data.length + length > 32768) return nil;
    [data appendBytes:buffer length:(NSUInteger)length];
    if (buffer[length - 1] == '\n') {
      id value = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
      return [value isKindOfClass:NSDictionary.class] ? value : nil;
    }
  }
  return nil;
}
